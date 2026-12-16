// Local PDF per-page text extraction, visual/diagram detection, canvas rendering, and native+OCR merging.
// Uses pdfjs-dist + @napi-rs/canvas (zero external system binaries like Poppler or Ghostscript).

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dir = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dir, "..", "..");
const PDFJS_DIR = resolve(ROOT_DIR, "node_modules", "pdfjs-dist");

export const MAX_PDF_BYTES = Number(process.env.MAX_PDF_BYTES ?? 25 * 1024 * 1024);
export const MAX_PDF_PAGES = Number(process.env.MAX_PDF_PAGES ?? 50);
export const MAX_OCR_PAGES = Number(process.env.MAX_OCR_PAGES ?? 20);
export const PDF_OCR_MAX_DIM = Number(process.env.PDF_OCR_MAX_DIM ?? 1280);
export const PDF_DIAGRAM_MAX_DIM = Number(process.env.PDF_DIAGRAM_MAX_DIM ?? 768);
export const PDF_PREVIEW_MAX_DIM = Number(process.env.PDF_PREVIEW_MAX_DIM ?? 480);

export const SPARSE_TEXT_THRESHOLD = 80;
export const VECTOR_DIAGRAM_OPS_THRESHOLD = 35;
const SIGNIFICANT_IMAGE_MIN_PTS = 95;
const SIGNIFICANT_IMAGE_AREA_RATIO = 0.05;

let pdfjsPromise = null;
let canvasPromise = null;

async function getPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import("pdfjs-dist/legacy/build/pdf.mjs");
  }
  return pdfjsPromise;
}

async function getCanvas() {
  if (!canvasPromise) {
    canvasPromise = import("@napi-rs/canvas");
  }
  return canvasPromise;
}

export function assertPdfMagic(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) {
    throw Object.assign(new Error("ملف PDF فارغ أو غير صالح."), { status: 400 });
  }
  const head = buffer.subarray(0, Math.min(1024, buffer.length)).toString("latin1");
  if (!head.includes("%PDF-")) {
    throw Object.assign(new Error("الملف المرفوع ليس ملف PDF صالح."), { status: 400 });
  }
}

/**
 * Open a PDF document from a Buffer with standard fonts and CMap support for Arabic/Unicode PDFs.
 * Always call `handle.cleanup()` in a `finally` block.
 * @param {Buffer} pdfBuffer
 */
export async function openPdfDocument(pdfBuffer) {
  assertPdfMagic(pdfBuffer);
  const pdfjs = await getPdfJs();
  const standardFontDataUrl = `${pathToFileURL(resolve(PDFJS_DIR, "standard_fonts")).href}/`;
  const cMapUrl = `${pathToFileURL(resolve(PDFJS_DIR, "cmaps")).href}/`;

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdfBuffer),
    verbosity: 0,
    standardFontDataUrl,
    cMapUrl,
    cMapPacked: true,
    useSystemFonts: false,
    isEvalSupported: false,
  });

  try {
    const doc = await loadingTask.promise;
    return {
      doc,
      pdfjs,
      loadingTask,
      cleanup: async () => {
        try {
          await loadingTask.destroy();
        } catch {
          // ignore cleanup errors
        }
      },
    };
  } catch (err) {
    await loadingTask.destroy().catch(() => {});
    const name = String(err?.name ?? "");
    const msg = String(err?.message ?? err);
    if (name === "PasswordException" || /password/i.test(msg)) {
      throw Object.assign(new Error("ملف الـ PDF محمي بكلمة مرور ولا يمكن قراءته."), { status: 400 });
    }
    throw Object.assign(new Error(`تعذّر قراءة ملف الـ PDF: ${msg}`), { status: 400 });
  }
}

/**
 * Clean native PDF text extracted via pdfjs-dist, fixing Arabic presentation forms via NFKC.
 * @param {string} raw
 * @returns {string}
 */
export function cleanNativePdfText(raw) {
  return String(raw ?? "")
    .normalize("NFKC")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Detect broken ToUnicode font maps / garbled glyphs where Tesseract OCR rescues the page.
 * @param {string} text
 * @returns {boolean}
 */
export function isGarbledText(text) {
  if (!text || text.length < 20) return false;
  const nonWs = text.replace(/\s+/g, "");
  if (!nonWs.length) return true;
  const replacementCount = (nonWs.match(/\uFFFD/g) ?? []).length;
  if (replacementCount / nonWs.length > 0.05) return true;
  const puaCount = (nonWs.match(/[\uE000-\uF8FF]/g) ?? []).length;
  if (puaCount / nonWs.length > 0.15) return true;
  const readable = (nonWs.match(/[\p{Script=Arabic}A-Za-z0-9]/gu) ?? []).length;
  if (nonWs.length >= 30 && readable / nonWs.length < 0.25) return true;
  return false;
}

/**
 * Extract clean native text from one pdfjs page.
 * @param {any} page
 */
export async function extractNativePageText(page) {
  const tc = await page.getTextContent();
  const joined = (tc?.items ?? [])
    .map((it) => {
      if (typeof it?.str !== "string") return "";
      return it.str + (it.hasEOL ? "\n" : " ");
    })
    .join("");
  const text = cleanNativePdfText(joined);
  const garbled = isGarbledText(text);
  return { text, garbled };
}

function multiplyMatrix(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

/**
 * Inspect PDF drawing operators on a page to distinguish real embedded figures/diagrams
 * from tiny decorative icons/logos (using the PDF Current Transformation Matrix stack).
 * @param {any} page
 * @param {any} pdfjs
 */
export async function inspectPageVisuals(page, pdfjs) {
  const OPS = pdfjs.OPS ?? {};
  const vp = page.getViewport({ scale: 1 });
  const pageArea = Math.max(1, vp.width * vp.height);

  let ops;
  try {
    ops = await page.getOperatorList();
  } catch {
    return {
      imageCount: 0,
      significantImageCount: 0,
      maxImageAreaRatio: 0,
      vectorOps: 0,
      hasVisuals: false,
    };
  }

  const imageOps = new Set(
    [
      OPS.paintImageXObject,
      OPS.paintInlineImageXObject,
      OPS.paintImageMaskXObject,
      OPS.paintImageXObjectRepeat,
      OPS.paintInlineImageXObjectGroup,
    ].filter((v) => typeof v === "number")
  );

  const vectorOpSet = new Set(
    [
      OPS.constructPath,
      OPS.stroke,
      OPS.closeStroke,
      OPS.fill,
      OPS.eoFill,
      OPS.fillStroke,
      OPS.eoFillStroke,
      OPS.closeFillStroke,
      OPS.closeEOFillStroke,
    ].filter((v) => typeof v === "number")
  );

  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  let imageCount = 0;
  let significantImageCount = 0;
  let maxImageAreaRatio = 0;
  let vectorOps = 0;

  const fnArray = ops?.fnArray ?? [];
  const argsArray = ops?.argsArray ?? [];

  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    if (fn === OPS.save) {
      stack.push(ctm.slice());
    } else if (fn === OPS.restore) {
      if (stack.length) ctm = stack.pop();
    } else if (fn === OPS.transform) {
      const m = argsArray[i];
      if (Array.isArray(m) && m.length === 6) {
        ctm = multiplyMatrix(ctm, m);
      }
    } else if (imageOps.has(fn)) {
      imageCount++;
      const w = Math.hypot(ctm[0], ctm[1]);
      const h = Math.hypot(ctm[2], ctm[3]);
      const areaRatio = Math.min(1, (w * h) / pageArea);
      if (areaRatio > maxImageAreaRatio) maxImageAreaRatio = areaRatio;
      if (
        (w >= SIGNIFICANT_IMAGE_MIN_PTS && h >= SIGNIFICANT_IMAGE_MIN_PTS) ||
        areaRatio >= SIGNIFICANT_IMAGE_AREA_RATIO
      ) {
        significantImageCount++;
      }
    } else if (vectorOpSet.has(fn)) {
      vectorOps++;
    }
  }

  const hasVisuals =
    significantImageCount > 0 || vectorOps >= VECTOR_DIAGRAM_OPS_THRESHOLD;

  return {
    imageCount,
    significantImageCount,
    maxImageAreaRatio: Number(maxImageAreaRatio.toFixed(3)),
    vectorOps,
    hasVisuals,
  };
}

/**
 * Render one page from an open pdfjs document to a lossless PNG Buffer with white background.
 * Immediately cleans up the page to keep RAM flat on 8 GB hosts.
 * @param {any} doc
 * @param {number} pageNum 1-based page number
 * @param {{ maxDim?: number }} [opts]
 * @returns {Promise<{ buffer: Buffer, width: number, height: number }>}
 */
export async function renderPdfPageToPng(doc, pageNum, opts = {}) {
  const maxDim = opts.maxDim ?? PDF_OCR_MAX_DIM;
  const { createCanvas } = await getCanvas();
  const page = await doc.getPage(pageNum);
  try {
    const baseVp = page.getViewport({ scale: 1 });
    const longest = Math.max(baseVp.width, baseVp.height, 1);
    const scale = Math.min(maxDim / longest, 2.5);
    const vp = page.getViewport({ scale });
    const width = Math.max(1, Math.ceil(vp.width));
    const height = Math.max(1, Math.ceil(vp.height));

    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext("2d");
    // Fill opaque white so transparent PDFs render crisply for OCR & vision models.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);

    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const buffer = canvas.toBuffer("image/png");
    return { buffer, width, height };
  } finally {
    page.cleanup();
  }
}

/**
 * Convenience helper: open a PDF file on disk, render only a single page, and destroy the PDF task.
 * @param {string} pdfPath
 * @param {number} pageNum
 * @param {{ maxDim?: number }} [opts]
 */
export async function renderPdfFilePageToPng(pdfPath, pageNum, opts = {}) {
  const pdfBuffer = await readFile(pdfPath);
  const handle = await openPdfDocument(pdfBuffer);
  try {
    if (pageNum < 1 || pageNum > handle.doc.numPages) {
      throw Object.assign(
        new Error(`رقم الصفحة ${pageNum} خارج نطاق الملف (1 - ${handle.doc.numPages}).`),
        { status: 400 }
      );
    }
    return await renderPdfPageToPng(handle.doc, pageNum, opts);
  } finally {
    await handle.cleanup();
  }
}

function normalizeForDedup(str) {
  return String(str ?? "")
    .normalize("NFKC")
    .replace(/[\u064B-\u065F\u0670\u0640\u200E\u200F\u202A-\u202E]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .toLowerCase()
    .replace(/[^\p{Script=Arabic}a-z0-9\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function dedupTokens(normStr) {
  if (!normStr) return [];
  return normStr.split(" ").filter((w) => w.length >= 2);
}

function overlapRatio(lineTokens, referenceTokenSet) {
  if (!lineTokens.length) return 1;
  let hits = 0;
  for (const t of lineTokens) {
    if (referenceTokenSet.has(t)) hits++;
  }
  return hits / lineTokens.length;
}

/**
 * Merge native PDF text and Tesseract OCR text for a single page without duplicating
 * native lines that Tesseract also read during full-page rendering.
 * @param {string} nativeText
 * @param {string} ocrText
 * @param {{ isGarbled?: boolean }} [opts]
 * @returns {{ text: string, source: "text" | "ocr" | "merged" | "empty", addedOcrLines: number }}
 */
export function mergePageText(nativeText, ocrText, opts = {}) {
  const cleanNative = cleanNativePdfText(nativeText);
  const cleanOcr = String(ocrText ?? "")
    .replace(/[\u200E\u200F\u202A-\u202E]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!cleanOcr) {
    if (!cleanNative || opts.isGarbled) {
      return { text: "", source: "empty", addedOcrLines: 0 };
    }
    return { text: cleanNative, source: "text", addedOcrLines: 0 };
  }

  if (!cleanNative || opts.isGarbled) {
    return { text: cleanOcr, source: "ocr", addedOcrLines: cleanOcr.split("\n").length };
  }

  // Case A: Sparse native text (e.g. only header/slide number) + rich scanned body from OCR.
  if (cleanNative.length < SPARSE_TEXT_THRESHOLD) {
    const ocrNorm = normalizeForDedup(cleanOcr);
    const ocrTokenSet = new Set(dedupTokens(ocrNorm));
    const uniqueNativeLines = cleanNative
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((line) => {
        const norm = normalizeForDedup(line);
        if (norm.length < 3) return false;
        if (ocrNorm.includes(norm)) return false;
        return overlapRatio(dedupTokens(norm), ocrTokenSet) < 0.65;
      });

    if (!uniqueNativeLines.length) {
      return { text: cleanOcr, source: "ocr", addedOcrLines: cleanOcr.split("\n").length };
    }
    return {
      text: `${uniqueNativeLines.join("\n")}\n\n${cleanOcr}`.trim(),
      source: "merged",
      addedOcrLines: cleanOcr.split("\n").length,
    };
  }

  // Case B: Hybrid page (rich native text + embedded image/diagram). Native text takes priority;
  // append only genuinely new OCR lines (labels/text inside figures).
  const nativeNorm = normalizeForDedup(cleanNative);
  const nativeTokenSet = new Set(dedupTokens(nativeNorm));

  const newOcrLines = [];
  const seenOcrNorms = new Set();

  for (const rawLine of cleanOcr.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const norm = normalizeForDedup(line);
    if (norm.length < 4) continue;
    if (seenOcrNorms.has(norm)) continue;
    if (nativeNorm.includes(norm)) continue;

    const toks = dedupTokens(norm);
    if (!toks.length) continue;
    if (overlapRatio(toks, nativeTokenSet) >= 0.65) continue;

    seenOcrNorms.add(norm);
    newOcrLines.push(line);
  }

  if (!newOcrLines.length) {
    return { text: cleanNative, source: "text", addedOcrLines: 0 };
  }

  return {
    text: `${cleanNative}\n\n${newOcrLines.join("\n")}`.trim(),
    source: "merged",
    addedOcrLines: newOcrLines.length,
  };
}
