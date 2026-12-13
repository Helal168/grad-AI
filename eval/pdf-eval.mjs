// Local end-to-end verification & benchmark script for the PDF upload, OCR merge, bge-m3 RAG,
// and optional on-demand local vision diagram explanation pipeline.
// Usage:
//   node eval/pdf-eval.mjs                 (runs unit + digital PDF + scanned/hybrid OCR+RAG + HTTP smoke)
//   node eval/pdf-eval.mjs --with-diagram  (also runs on-demand qwen3.5:2b diagram explanation benchmark)

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { chunkText } from "../src/rag/chunker.mjs";
import { mergePageText, renderPdfFilePageToPng } from "../src/pdf/extract.mjs";
import { ingestUploadedPdf } from "../src/pdf/ingest.mjs";
import { explainPdfDiagram } from "../src/pdf/diagram.mjs";
import { deletePdfDocument, getPdfSourcePath } from "../src/pdf/store.mjs";
import { retrieve } from "../src/agent.mjs";
import { getMemorySnapshot } from "../src/vision/vision.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dir, "..");
const WITH_DIAGRAM = process.argv.includes("--with-diagram");

/**
 * Build a minimal valid PDF 1.4 buffer containing one or more pages with optional native text
 * and/or an embedded JPEG image XObject (for deterministic scanned & hybrid PDF testing).
 * @param {Array<{ nativeText?: string, jpeg?: Buffer, imgW?: number, imgH?: number }>} pages
 * @returns {Buffer}
 */
function buildTestPdf(pages) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = addObj(null); // 1
  const pagesId = addObj(null); // 2
  const fontId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"); // 3
  const pageIds = [];

  for (const p of pages) {
    let imgId = null;
    if (p.jpeg) {
      const header = `<< /Type /XObject /Subtype /Image /Width ${p.imgW} /Height ${p.imgH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>\nstream\n`;
      imgId = addObj(Buffer.concat([Buffer.from(header, "latin1"), p.jpeg, Buffer.from("\nendstream", "latin1")]));
    }

    const cmds = [];
    if (p.nativeText) {
      const safe = p.nativeText.replace(/[()\\]/g, "\\$&");
      const lines = safe.split(/\r?\n/);
      cmds.push("BT /F1 14 Tf 50 740 Td 18 TL");
      lines.forEach((line, idx) => {
        cmds.push(idx === 0 ? `(${line}) Tj` : `T* (${line}) Tj`);
      });
      cmds.push("ET");
    }
    if (imgId) {
      // Draw image cleanly in lower half (hybrid) or full page (scanned)
      const drawW = 460;
      const drawH = Math.round((drawW * p.imgH) / p.imgW);
      const y = p.nativeText ? 90 : Math.max(40, Math.round((792 - drawH) / 2));
      cmds.push(`q ${drawW} 0 0 ${drawH} 76 ${y} cm /Im0 Do Q`);
    }

    const streamStr = cmds.join("\n");
    const contentId = addObj(
      `<< /Length ${Buffer.byteLength(streamStr, "latin1")} >>\nstream\n${streamStr}\nendstream`
    );
    const xobjPart = imgId ? `/XObject << /Im0 ${imgId} 0 R >>` : "";
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> ${xobjPart} >> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  const chunks = [Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1")];
  const offsets = [0];
  let offset = chunks[0].length;

  for (let i = 0; i < objects.length; i++) {
    offsets.push(offset);
    const head = Buffer.from(`${i + 1} 0 obj\n`, "latin1");
    const body = Buffer.isBuffer(objects[i]) ? objects[i] : Buffer.from(objects[i], "latin1");
    const tail = Buffer.from("\nendobj\n", "latin1");
    chunks.push(head, body, tail);
    offset += head.length + body.length + tail.length;
  }

  const xrefOffset = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, "latin1"));
  return Buffer.concat(chunks);
}

async function pngFileToJpeg(path) {
  const img = await loadImage(readFileSync(path));
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, img.width, img.height);
  ctx.drawImage(img, 0, 0);
  return {
    jpeg: canvas.toBuffer("image/jpeg", 90),
    imgW: img.width,
    imgH: img.height,
  };
}

const createdDocIds = [];

async function run() {
  console.log("=== 1. Unit checks: chunkText & mergePageText ===");
  const shortSlide = chunkText("Gradient Descent minimizes the loss function.", { minLen: 30 });
  assert.equal(shortSlide.length, 1, "Short slide text should produce 1 chunk");

  const mergedHybrid = mergePageText(
    "Lecture 5: Neural Network Architecture\nA feedforward network passes inputs through hidden layers to compute output predictions.",
    "Lecture 5: Neural Network Architecture\nA feedforward network passes inputs through hidden layers\nDiagram label: Backpropagation updates weights via chain rule"
  );
  assert.equal(mergedHybrid.source, "merged");
  assert.ok(mergedHybrid.text.includes("Backpropagation updates weights"), "Net-new OCR label should be appended");
  assert.equal(
    (mergedHybrid.text.match(/Neural Network Architecture/g) ?? []).length,
    1,
    "Native title must not be duplicated"
  );
  console.log("  [OK] chunkText & mergePageText dedup passed");

  console.log("\n=== 2. Real digital PDF test (native text -> chunk -> bge-m3 -> retrieve) ===");
  const surveyPdfPath = join(
    ROOT_DIR,
    "data",
    "college",
    "Survey (Updated) Choosing a Local AI Agent Stack — Grad AI Project.pdf"
  );
  if (existsSync(surveyPdfPath)) {
    const t0 = Date.now();
    const { doc } = await ingestUploadedPdf(readFileSync(surveyPdfPath), {
      filename: "Survey-Local-AI-Stack.pdf",
    });
    createdDocIds.push(doc.id);
    console.log(
      `  [OK] Digital PDF ingested in ${((Date.now() - t0) / 1000).toFixed(1)}s: pages=${doc.pageCount}, text=${doc.stats.textPages}, ocr=${doc.stats.ocrPages}, merged=${doc.stats.mergedPages}, chunks=${doc.stats.chunkCount}`
    );
    assert.ok(doc.stats.chunkCount > 0, "Digital PDF must produce chunks");

    const r1 = await retrieve("local AI agent stack Ollama", 3, { docIds: [doc.id], scope: "uploaded" });
    assert.ok(r1.hits.length > 0, "Semantic search on uploaded digital PDF must return hits");
    assert.equal(r1.hits[0].docId, doc.id);
    assert.ok(r1.hits[0].page >= 1, "Hit must keep page number");
    console.log(`  [OK] Semantic hit: mode=${r1.mode} top="${r1.hits[0].book}" p.${r1.hits[0].page} sim=${r1.best.toFixed(3)}`);

    const rPage = await retrieve("لخص صفحة 1", 3, { docIds: [doc.id], scope: "uploaded" });
    assert.equal(rPage.mode, "page", "Explicit page query should hit direct page lookup");
    assert.equal(rPage.hits[0].page, 1);
    console.log("  [OK] Direct page-number lookup (صفحة 1) passed");

    const preview = await renderPdfFilePageToPng(getPdfSourcePath(doc.id), 1, { maxDim: 480 });
    assert.ok(preview.buffer.length > 1000, "Page preview PNG should render cleanly");
    console.log(`  [OK] Page preview rendered: ${preview.width}x${preview.height} (${preview.buffer.length} bytes)`);
  } else {
    console.log("  [SKIP] Survey PDF not found");
  }

  console.log("\n=== 3. Scanned + Hybrid PDF test (Tesseract two-pass OCR + per-page merge + bge-m3) ===");
  const img1 = await pngFileToJpeg(join(__dir, "vision-testset", "img01_slide.png"));
  const img2 = await pngFileToJpeg(join(__dir, "vision-testset", "img02_notes.png"));
  const mixedPdf = buildTestPdf([
    // Page 1: Pure scanned image (no native text)
    { ...img1 },
    // Page 2: Hybrid page (native English text + embedded image with Arabic/SQL notes)
    {
      nativeText:
        "Database Systems Review Sheet - Chapter 4\nRelational schema design requires understanding keys, entity integrity, and table joins across schemas.",
      ...img2,
    },
  ]);

  const t1 = Date.now();
  const stages = [];
  const { doc: scannedDoc } = await ingestUploadedPdf(mixedPdf, {
    filename: "Scanned_And_Hybrid_Lecture.pdf",
    onProgress: (ev) => {
      if (!stages.includes(ev.stage)) stages.push(ev.stage);
    },
  });
  createdDocIds.push(scannedDoc.id);
  const ramAfterOcrEmbed = await getMemorySnapshot();
  console.log(
    `  [OK] Mixed PDF ingested in ${((Date.now() - t1) / 1000).toFixed(1)}s | stages=${stages.join("->")} | stats=${JSON.stringify(scannedDoc.stats)}`
  );
  console.log(
    `  [RAM] nodeRss=${ramAfterOcrEmbed.nodeRssMB}MB | ollama=${ramAfterOcrEmbed.ollamaProcessMB}MB | sysUsed=${ramAfterOcrEmbed.sysUsedMB}/${ramAfterOcrEmbed.sysTotalMB}MB`
  );

  assert.equal(scannedDoc.pageCount, 2);
  assert.equal(scannedDoc.pages[0].source, "ocr", "Page 1 must be OCR'd");
  assert.equal(scannedDoc.pages[1].source, "merged", "Page 2 must merge native text + OCR");
  assert.equal(scannedDoc.pages[0].hasVisuals, true);
  assert.equal(scannedDoc.pages[1].hasVisuals, true);

  const hitP1 = await retrieve("Stack LIFO Queue FIFO push dequeue", 3, {
    docIds: [scannedDoc.id],
    scope: "uploaded",
  });
  assert.ok(hitP1.hits.some((h) => h.page === 1), "Query for scanned slide should retrieve Page 1");
  console.log(`  [OK] Scanned Page 1 retrieved (sim=${hitP1.best.toFixed(3)})`);

  const hitP2 = await retrieve("Primary Key Foreign Key Normalization SELECT SQL", 3, {
    docIds: [scannedDoc.id],
    scope: "uploaded",
  });
  assert.ok(hitP2.hits.some((h) => h.page === 2), "Query for hybrid page should retrieve Page 2");
  console.log(`  [OK] Hybrid Page 2 retrieved (sim=${hitP2.best.toFixed(3)})`);

  if (WITH_DIAGRAM) {
    console.log("\n=== 4. On-demand Local Vision Diagram Explanation (qwen3.5:2b) ===");
    const td = Date.now();
    const diag1 = await explainPdfDiagram({
      docId: scannedDoc.id,
      page: 1,
      indexInRag: true,
    });
    const ramAfterVision = await getMemorySnapshot();
    assert.equal(diag1.cached, false);
    assert.ok(diag1.explanation.text.length > 20, "Vision model should return explanation");
    console.log(
      `  [OK] Diagram explained in ${((Date.now() - td) / 1000).toFixed(1)}s | model=${diag1.explanation.model} | indexedInRag=${diag1.indexedInRag} | sysUsed=${ramAfterVision.sysUsedMB}/${ramAfterVision.sysTotalMB}MB`
    );
    console.log(`  Preview: ${diag1.explanation.text.slice(0, 180).replace(/\n/g, " ")}...`);

    const tc = Date.now();
    const diagCached = await explainPdfDiagram({ docId: scannedDoc.id, page: 1 });
    assert.equal(diagCached.cached, true, "Second call should hit cache");
    console.log(`  [OK] Cached repeat call returned in ${Date.now() - tc}ms`);
  }

  console.log("\n=== 5. Abort & Cleanup check ===");
  const ac = new AbortController();
  ac.abort();
  let aborted = false;
  try {
    await ingestUploadedPdf(mixedPdf, { filename: "Aborted.pdf", signal: ac.signal });
  } catch (e) {
    aborted = e?.name === "AbortError";
  }
  assert.equal(aborted, true, "Pre-aborted upload must throw AbortError cleanly");
  console.log("  [OK] Abort handling verified");
  console.log("\nALL PDF VERIFICATION CHECKS PASSED!");
}

try {
  await run();
} finally {
  for (const id of createdDocIds) {
    await deletePdfDocument(id).catch(() => {});
  }
}
