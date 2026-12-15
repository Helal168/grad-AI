// One-time script: reads every PDF in data/college and builds data/college/index.json
// Run:  node src/ingest.mjs
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CHUNK_OVERLAP,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_MIN_CHUNK_LEN,
  EMBED_MODEL,
  OLLAMA_URL,
  chunkText,
  embedChunks,
} from "./rag/chunker.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
const DIR = join(__dir, "..", "data", "college");
const EMBED_ONLY = process.argv.includes("--embed-only"); // reuse existing index.json, only (re)build embeddings
const BATCH = 8;

let chunks = [];
if (EMBED_ONLY && existsSync(join(DIR, "index.json"))) {
  chunks = JSON.parse(readFileSync(join(DIR, "index.json"), "utf8"));
  console.log(`--embed-only: reusing ${chunks.length} chunks from data/college/index.json`);
} else {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs"); // only needed when reading PDFs
  const files = readdirSync(DIR).filter((f) => f.toLowerCase().endsWith(".pdf"));
  if (!files.length) { console.log("No PDF files found in", DIR); process.exit(1); }

  for (const f of files) {
    const book = basename(f, ".pdf").replace(/_+$/g, "").replace(/_/g, " ").trim();
    const doc = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(join(DIR, f))), verbosity: 0 }).promise;
    let pagesWithText = 0, count = 0;
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const text = tc.items.map((it) => it.str + (it.hasEOL ? "\n" : " ")).join("").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
      page.cleanup();
      if (text.length < 80) continue;
      pagesWithText++;
      for (const c of chunkText(text, { chunkSize: DEFAULT_CHUNK_SIZE, overlap: DEFAULT_CHUNK_OVERLAP, minLen: DEFAULT_MIN_CHUNK_LEN })) {
        chunks.push({ book, page: p, text: c });
        count++;
      }
    }
    console.log(`${book}: ${doc.numPages} pages, ${pagesWithText} with text, ${count} chunks` + (pagesWithText < doc.numPages * 0.3 ? "  <-- WARNING: probably a scanned PDF (needs OCR)" : ""));
  }
  writeFileSync(join(DIR, "index.json"), JSON.stringify(chunks), "utf8");
  console.log(`Done: ${chunks.length} chunks saved to data/college/index.json`);
}

// ---------- embeddings (bge-m3 via Ollama) ----------
console.log(`Embedding ${chunks.length} chunks with ${EMBED_MODEL} (one-time, a few minutes on CPU)...`);
const t0 = Date.now();
let embedded;
try {
  embedded = await embedChunks(chunks, {
    ollamaUrl: OLLAMA_URL,
    model: EMBED_MODEL,
    batchSize: BATCH,
    keepAlive: "30m",
    onProgress: ({ done, total, batchIndex }) => {
      if (batchIndex % 10 === 0 || done === total) {
        const el = (Date.now() - t0) / 1000;
        console.log(`  ${done}/${total}  (${el.toFixed(0)}s elapsed, ~${((el / done) * (total - done)).toFixed(0)}s left)`);
      }
    },
  });
} catch (e) {
  console.log("\nEmbedding failed:", e.message);
  console.log("index.json is saved, so after fixing the problem you can run:  node src/ingest.mjs --embed-only");
  process.exit(1);
}
writeFileSync(join(DIR, "embeddings.f32"), Buffer.from(embedded.vecs.buffer));
writeFileSync(join(DIR, "embeddings.json"), JSON.stringify({ model: embedded.model, dim: embedded.dim, count: embedded.count }), "utf8");
console.log(`Done: embeddings saved (${embedded.count} x ${embedded.dim}). Restart server.mjs.`);
