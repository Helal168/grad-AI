// End-to-end 8GB-RAM / CPU-safe local PDF ingestion orchestrator:
// 1. Extract native text + inspect visual ops per page (pdfjs-dist)
// 2. Unload Ollama -> run 1 reusable two-pass Tesseract worker sequentially on scanned/hybrid pages -> merge per page -> terminate worker
// 3. Chunk merged per-page text while preserving page numbers
// 4. Embed chunks in small CPU-friendly batches via Ollama bge-m3 and persist under data/uploads/<docId>/

import { basename, extname } from "node:path";
import {
  EMBED_MODEL,
  OLLAMA_URL,
  chunkText,
  embedChunks,
  getDefaultEmbedKeepAlive,
  isLowRamHost,
} from "../rag/chunker.mjs";
import {
  createVisionOcrWorker,
  runTwoPassTesseractOcr,
  unloadOllama,
} from "../vision/vision.mjs";
import {
  MAX_OCR_PAGES,
  MAX_PDF_BYTES,
  MAX_PDF_PAGES,
  PDF_OCR_MAX_DIM,
  SPARSE_TEXT_THRESHOLD,
  extractNativePageText,
  inspectPageVisuals,
  mergePageText,
  openPdfDocument,
  renderPdfPageToPng,
} from "./extract.mjs";
import { generateDocId, savePdfDocument } from "./store.mjs";

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw Object.assign(new Error("تم إلغاء معالجة ملف الـ PDF."), { name: "AbortError" });
  }
}

function deriveDocTitle(filename) {
  const base = basename(String(filename || "document.pdf"), extname(String(filename || "")));
  return base.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim() || "Uploaded PDF";
}

/**
 * Ingest an uploaded PDF buffer locally:
 * native extraction -> selective two-pass Tesseract OCR -> per-page merge -> chunk -> bge-m3 embed -> persist.
 * @param {Buffer} pdfBuffer
 * @param {{
 *   filename?: string,
 *   title?: string,
 *   maxPages?: number,
 *   maxOcrPages?: number,
 *   ocrMaxDim?: number,
 *   embedBatchSize?: number,
 *   ollamaUrl?: string,
 *   embedModel?: string,
 *   signal?: AbortSignal,
 *   onProgress?: (ev: { stage: string, current: number, total: number, page?: number, detail?: string }) => void,
 *   onWarning?: (message: string) => void,
 * }} [opts]
 */
export async function ingestUploadedPdf(pdfBuffer, opts = {}) {
  const started = Date.now();
  throwIfAborted(opts.signal);

  if (!Buffer.isBuffer(pdfBuffer) || !pdfBuffer.length) {
    throw Object.assign(new Error("ملف PDF فارغ."), { status: 400 });
  }
  if (pdfBuffer.length > MAX_PDF_BYTES) {
    const mb = Math.round(MAX_PDF_BYTES / (1024 * 1024));
    throw Object.assign(new Error(`حجم ملف الـ PDF أكبر من الحد المسموح (${mb}MB).`), { status: 413 });
  }

  const filename = String(opts.filename || "document.pdf").trim() || "document.pdf";
  const title = String(opts.title || "").trim() || deriveDocTitle(filename);
  const maxPages = opts.maxPages ?? MAX_PDF_PAGES;
  const maxOcrPages = opts.maxOcrPages ?? MAX_OCR_PAGES;
  const ocrMaxDim = opts.ocrMaxDim ?? PDF_OCR_MAX_DIM;
  const warnings = [];

  const emitProgress = (ev) => opts.onProgress?.(ev);
  const emitWarning = (message) => {
    warnings.push(message);
    opts.onWarning?.(message);
  };

  const docId = generateDocId();
  const handle = await openPdfDocument(pdfBuffer);
  const pageRecords = [];
  let ocrCapped = false;

  try {
    const numPages = handle.doc.numPages;
    if (numPages < 1) {
      throw Object.assign(new Error("ملف الـ PDF لا يحتوي على صفحات."), { status: 400 });
    }
    if (numPages > maxPages) {
      throw Object.assign(
        new Error(
          `عدد صفحات الملف (${numPages}) يتجاوز الحد الأقصى المسموح على الجهاز (${maxPages} صفحة). قسّم الملف لجزء أصغر وجرّب تاني.`
        ),
        { status: 400 }
      );
    }

    // ---------- Stage 1: Native per-page text extraction + visual/diagram inspection ----------
    for (let p = 1; p <= numPages; p++) {
      throwIfAborted(opts.signal);
      const page = await handle.doc.getPage(p);
      let nativeRes;
      let visuals;
      try {
        nativeRes = await extractNativePageText(page);
        visuals = await inspectPageVisuals(page, handle.pdfjs);
      } finally {
        page.cleanup();
      }

      const isScannedOrSparse =
        nativeRes.garbled || nativeRes.text.length < SPARSE_TEXT_THRESHOLD;
      // Hybrid page: has clean native text AND at least one substantial raster image (excluding tiny logos)
      const isHybridWithImage = !isScannedOrSparse && visuals.significantImageCount > 0;
      const needsOcr = isScannedOrSparse || isHybridWithImage;

      pageRecords.push({
        page: p,
        nativeText: nativeRes.text,
        garbled: nativeRes.garbled,
        ocrText: "",
        ocrConfidence: null,
        mergedText: nativeRes.garbled ? "" : nativeRes.text,
        source: nativeRes.garbled || !nativeRes.text ? "empty" : "text",
        isScannedOrSparse,
        needsOcr,
        imageCount: visuals.imageCount,
        significantImageCount: visuals.significantImageCount,
        maxImageAreaRatio: visuals.maxImageAreaRatio,
        vectorOps: visuals.vectorOps,
        // Scanned pages may contain diagrams/charts even if vectorOps is 0
        hasVisuals: visuals.hasVisuals || isScannedOrSparse,
      });

      emitProgress({
        stage: "extract",
        current: p,
        total: numPages,
        page: p,
      });
    }

    // ---------- Stage 2: Sequential two-pass Tesseract OCR on pages that need it ----------
    // Prioritize scanned/empty pages over hybrid pages if the OCR cap is reached.
    const ocrCandidates = pageRecords
      .filter((r) => r.needsOcr)
      .sort((a, b) => Number(b.isScannedOrSparse) - Number(a.isScannedOrSparse) || a.page - b.page);

    let ocrQueue = ocrCandidates;
    if (ocrCandidates.length > maxOcrPages) {
      ocrCapped = true;
      ocrQueue = ocrCandidates.slice(0, maxOcrPages).sort((a, b) => a.page - b.page);
      emitWarning(
        `الملف يحتوي على ${ocrCandidates.length} صفحة تحتاج OCR؛ تم تشغيل Tesseract على أول ${maxOcrPages} صفحة فقط لحماية الذاكرة والمعالج (CPU).`
      );
    }

    if (ocrQueue.length > 0) {
      throwIfAborted(opts.signal);
      emitProgress({
        stage: "ocr",
        current: 0,
        total: ocrQueue.length,
        detail: "تفريغ ذاكرة Ollama قبل بدء الـ OCR...",
      });

      // Free Ollama RAM (1.2-2.6 GB) before spinning up Tesseract WASM + canvas rendering.
      await unloadOllama(opts.ollamaUrl ?? OLLAMA_URL);
      throwIfAborted(opts.signal);

      const worker = await createVisionOcrWorker();
      try {
        for (let i = 0; i < ocrQueue.length; i++) {
          throwIfAborted(opts.signal);
          const rec = ocrQueue[i];
          emitProgress({
            stage: "ocr",
            current: i,
            total: ocrQueue.length,
            page: rec.page,
            detail: `قراءة صفحة ${rec.page} بالـ OCR...`,
          });

          const rendered = await renderPdfPageToPng(handle.doc, rec.page, { maxDim: ocrMaxDim });
          throwIfAborted(opts.signal);

          const ocrRes = await runTwoPassTesseractOcr(rendered.buffer, {
            worker,
            skipDownscale: true,
            signal: opts.signal,
          });

          rec.ocrText = ocrRes.cleanedText || ocrRes.rawText || "";
          rec.ocrConfidence = ocrRes.confidence;

          const merged = mergePageText(rec.nativeText, rec.ocrText, { isGarbled: rec.garbled });
          rec.mergedText = merged.text;
          rec.source = merged.source;

          emitProgress({
            stage: "ocr",
            current: i + 1,
            total: ocrQueue.length,
            page: rec.page,
            detail: `انتهت صفحة ${rec.page} (دقة ${ocrRes.confidence ?? "—"}%)`,
          });
        }
      } finally {
        await worker.terminate().catch(() => {});
      }
    }
  } finally {
    // Release PDF.js buffers & worker memory BEFORE loading bge-m3 into Ollama.
    await handle.cleanup();
  }

  throwIfAborted(opts.signal);

  // ---------- Stage 3: Per-page chunking (preserving exact page numbers) ----------
  const chunks = [];
  for (const rec of pageRecords) {
    if (!rec.mergedText) continue;
    const pieces = chunkText(rec.mergedText, { minLen: 30 });
    for (const piece of pieces) {
      chunks.push({
        docId,
        book: title,
        page: rec.page,
        source: rec.source,
        text: piece,
      });
    }
  }

  emitProgress({
    stage: "chunk",
    current: chunks.length,
    total: chunks.length,
    detail: `تم تجهيز ${chunks.length} مقطع من ${pageRecords.length} صفحة`,
  });

  if (!chunks.length) {
    throw Object.assign(
      new Error("لم يتم استخراج نص قابل للفهرسة من ملف الـ PDF. جرّب ملفاً أوضح."),
      { status: 400 }
    );
  }

  // ---------- Stage 4: Local dense embedding with Ollama bge-m3 ----------
  const embedBatchSize = opts.embedBatchSize ?? (isLowRamHost() ? 4 : 8);
  emitProgress({
    stage: "embed",
    current: 0,
    total: chunks.length,
    detail: `جاري بناء الـ Embeddings عبر ${opts.embedModel ?? EMBED_MODEL}...`,
  });

  const embedded = await embedChunks(chunks, {
    ollamaUrl: opts.ollamaUrl ?? OLLAMA_URL,
    model: opts.embedModel ?? EMBED_MODEL,
    batchSize: embedBatchSize,
    keepAlive: getDefaultEmbedKeepAlive(),
    signal: opts.signal,
    formatInput: (c) => `${c.book}\n${c.text}`,
    onProgress: ({ done, total }) => {
      emitProgress({
        stage: "embed",
        current: done,
        total,
        detail: `فهرسة المقاطع (${done}/${total})...`,
      });
    },
  });

  throwIfAborted(opts.signal);

  // ---------- Stage 5: Persist to data/uploads/<docId>/ ----------
  const textPages = pageRecords.filter((r) => r.source === "text").length;
  const ocrPages = pageRecords.filter((r) => r.source === "ocr").length;
  const mergedPages = pageRecords.filter((r) => r.source === "merged").length;
  const emptyPages = pageRecords.filter((r) => r.source === "empty").length;
  const visualPages = pageRecords.filter((r) => r.hasVisuals).length;

  const meta = {
    id: docId,
    filename,
    title,
    bytes: pdfBuffer.length,
    pageCount: pageRecords.length,
    createdAt: new Date().toISOString(),
    stats: {
      textPages,
      ocrPages,
      mergedPages,
      emptyPages,
      visualPages,
      chunkCount: chunks.length,
      ocrCapped,
      elapsedMs: Date.now() - started,
    },
    pages: pageRecords.map((r) => ({
      page: r.page,
      source: r.source,
      charCount: r.mergedText.length,
      excerpt: r.mergedText.slice(0, 260),
      ocrConfidence: r.ocrConfidence,
      hasVisuals: r.hasVisuals,
      imageCount: r.imageCount,
      significantImageCount: r.significantImageCount,
      vectorOps: r.vectorOps,
      diagramExplanation: null,
    })),
  };

  await savePdfDocument({
    docId,
    pdfBuffer,
    meta,
    chunks,
    embeddings: embedded,
  });

  return { doc: meta, warnings };
}
