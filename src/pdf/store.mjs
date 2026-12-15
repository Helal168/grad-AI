// Persistent local store for uploaded PDFs under data/uploads/<docId>/.
// Keeps raw PDFs on disk (zero RAM bloat) and caches lightweight chunk + Float32Array embeddings (LRU).

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dir = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dir, "..", "..");
export const UPLOADS_DIR = process.env.PDF_UPLOADS_DIR
  ? resolve(process.env.PDF_UPLOADS_DIR)
  : join(ROOT_DIR, "data", "uploads");

const DOC_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const MAX_CACHED_DOCS = 5;

const STOP = new Set(
  "a an the and or of to in on for with is are was were be been it its this that these those as at by from how what why when which who whom do does did can could should would about into than then so if not no yes you your we our they their there here also such more most any some all في من على إلى الى عن مع هذا هذه ذلك تلك التي الذي أن ان لا ما هو هي هم فيهم كان تكون يكون قد ثم أو او بل حتى بين كل بعد قبل كما".split(
    " "
  )
);
const stemEn = (w) => w.replace(/(ing|ed|es|s)$/, (m) => (w.length - m.length >= 3 ? "" : m));

export function tokenizeBilingual(text) {
  const norm = String(text ?? "")
    .normalize("NFKC")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .toLowerCase();
  const matches = norm.match(/[\p{Script=Arabic}a-z0-9]+/gu) ?? [];
  return matches
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map((w) => (/^[a-z0-9]+$/.test(w) ? stemEn(w) : w));
}

// LRU map: insertion order = oldest first; touched entries re-inserted at end.
const ragCache = new Map();

function touchCache(docId, entry) {
  if (ragCache.has(docId)) ragCache.delete(docId);
  ragCache.set(docId, entry);
  while (ragCache.size > MAX_CACHED_DOCS) {
    const oldestKey = ragCache.keys().next().value;
    ragCache.delete(oldestKey);
  }
}

export function validateDocId(docId) {
  const id = String(docId ?? "").trim();
  if (!DOC_ID_RE.test(id)) {
    throw Object.assign(new Error("Invalid PDF document ID"), { status: 400 });
  }
  return id;
}

export function generateDocId() {
  const ts = Date.now().toString(36);
  const rand = randomBytes(4).toString("hex");
  return `pdf-${ts}-${rand}`;
}

function getDocDir(docId) {
  const safeId = validateDocId(docId);
  const dir = resolve(UPLOADS_DIR, safeId);
  if (!dir.startsWith(UPLOADS_DIR)) {
    throw Object.assign(new Error("Invalid PDF path"), { status: 400 });
  }
  return dir;
}

function buildKeywordStats(chunks) {
  const df = new Map();
  let totalLen = 0;
  for (const c of chunks) {
    const tokens = tokenizeBilingual(c.text);
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    c._tokens = tokens;
    c._tf = tf;
    totalLen += tokens.length;
  }
  return { df, avgLen: totalLen / Math.max(chunks.length, 1) };
}

function serializeChunks(chunks) {
  return chunks.map(({ docId, book, page, source, text }) => ({
    docId,
    book,
    page,
    source,
    text,
  }));
}

/**
 * Atomically persist an uploaded PDF, its metadata, chunk index, and float32 embeddings.
 * @param {{
 *   docId: string,
 *   pdfBuffer: Buffer,
 *   meta: object,
 *   chunks: Array<{ docId: string, book: string, page: number, source: string, text: string }>,
 *   embeddings: { vecs: Float32Array, dim: number, count: number, model: string }
 * }} params
 */
export async function savePdfDocument({ docId, pdfBuffer, meta, chunks, embeddings }) {
  const safeId = validateDocId(docId);
  await mkdir(UPLOADS_DIR, { recursive: true });
  const finalDir = getDocDir(safeId);
  const stageDir = resolve(UPLOADS_DIR, `.tmp-${safeId}-${randomBytes(3).toString("hex")}`);

  await mkdir(stageDir, { recursive: true });
  try {
    const cleanChunks = serializeChunks(chunks);
    const vecs = embeddings?.vecs ?? new Float32Array(0);
    const dim = embeddings?.dim ?? 0;
    const count = embeddings?.count ?? cleanChunks.length;
    const model = embeddings?.model ?? "bge-m3";

    await writeFile(join(stageDir, "source.pdf"), pdfBuffer);
    await writeFile(join(stageDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
    await writeFile(join(stageDir, "index.json"), JSON.stringify(cleanChunks), "utf8");
    await writeFile(
      join(stageDir, "embeddings.f32"),
      Buffer.from(vecs.buffer, vecs.byteOffset, vecs.byteLength)
    );
    await writeFile(
      join(stageDir, "embeddings.json"),
      JSON.stringify({ model, dim, count }),
      "utf8"
    );

    if (existsSync(finalDir)) {
      await rm(finalDir, { recursive: true, force: true });
    }
    await rename(stageDir, finalDir);

    // Prime lightweight RAG cache for immediate querying.
    const cachedChunks = cleanChunks.map((c) => ({ ...c }));
    const kw = buildKeywordStats(cachedChunks);
    touchCache(safeId, {
      meta,
      chunks: cachedChunks,
      vecs: dim > 0 && vecs.length === cachedChunks.length * dim ? new Float32Array(vecs) : null,
      dim,
      df: kw.df,
      avgLen: kw.avgLen,
    });
    return meta;
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

/**
 * List all stored PDFs (newest first).
 */
export async function listPdfDocuments() {
  if (!existsSync(UPLOADS_DIR)) return [];
  const entries = await readdir(UPLOADS_DIR, { withFileTypes: true });
  const docs = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith(".tmp-") || !DOC_ID_RE.test(ent.name)) continue;
    const metaPath = join(UPLOADS_DIR, ent.name, "meta.json");
    if (!existsSync(metaPath)) continue;
    try {
      const meta = JSON.parse(await readFile(metaPath, "utf8"));
      docs.push(meta);
    } catch {
      // skip corrupt metadata
    }
  }
  docs.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
  return docs;
}

/**
 * Get full metadata for one uploaded PDF.
 * @param {string} docId
 */
export async function getPdfDocument(docId) {
  const dir = getDocDir(docId);
  const metaPath = join(dir, "meta.json");
  if (!existsSync(metaPath)) return null;
  try {
    return JSON.parse(await readFile(metaPath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Return the local path to `source.pdf` for on-demand single-page rendering.
 * @param {string} docId
 */
export function getPdfSourcePath(docId) {
  const dir = getDocDir(docId);
  const pdfPath = join(dir, "source.pdf");
  if (!existsSync(pdfPath)) {
    throw Object.assign(new Error("الملف غير موجود أو تم حذفه."), { status: 404 });
  }
  return pdfPath;
}

/**
 * Load (or fetch from LRU cache) the RAG chunks + Float32Array embeddings + meta for one PDF.
 * @param {string} docId
 */
export async function loadPdfRagData(docId) {
  const safeId = validateDocId(docId);
  if (ragCache.has(safeId)) {
    const hit = ragCache.get(safeId);
    touchCache(safeId, hit);
    return hit;
  }

  const dir = getDocDir(safeId);
  const metaPath = join(dir, "meta.json");
  const indexPath = join(dir, "index.json");
  if (!existsSync(metaPath) || !existsSync(indexPath)) return null;

  const meta = JSON.parse(await readFile(metaPath, "utf8"));
  const chunks = JSON.parse(await readFile(indexPath, "utf8"));
  const kw = buildKeywordStats(chunks);

  let vecs = null;
  let dim = 0;
  try {
    const embMeta = JSON.parse(await readFile(join(dir, "embeddings.json"), "utf8"));
    const raw = await readFile(join(dir, "embeddings.f32"));
    const f32 = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    if (embMeta.dim > 0 && embMeta.count === chunks.length && f32.length === chunks.length * embMeta.dim) {
      vecs = f32;
      dim = embMeta.dim;
    }
  } catch {
    vecs = null;
    dim = 0;
  }

  const entry = { meta, chunks, vecs, dim, df: kw.df, avgLen: kw.avgLen };
  touchCache(safeId, entry);
  return entry;
}

/**
 * Persist an on-demand diagram explanation on page `pageNum` in `meta.json`,
 * and optionally add/replace a `"diagram"` chunk + its bge-m3 vector in the PDF's RAG index.
 * @param {string} docId
 * @param {number} pageNum
 * @param {object} explanationObj
 * @param {{ chunk: { docId: string, book: string, page: number, source: string, text: string }, vector: Float32Array, model: string } | null} [ragAddition]
 */
export async function saveDiagramExplanation(docId, pageNum, explanationObj, ragAddition = null) {
  const safeId = validateDocId(docId);
  const dir = getDocDir(safeId);
  const metaPath = join(dir, "meta.json");
  if (!existsSync(metaPath)) {
    throw Object.assign(new Error("الملف غير موجود."), { status: 404 });
  }

  const meta = JSON.parse(await readFile(metaPath, "utf8"));
  const pageEntry = (meta.pages ?? []).find((p) => p.page === pageNum);
  if (!pageEntry) {
    throw Object.assign(new Error(`الصفحة ${pageNum} غير موجودة في هذا الملف.`), { status: 400 });
  }
  pageEntry.diagramExplanation = explanationObj;

  if (ragAddition?.chunk && ragAddition?.vector?.length) {
    const indexPath = join(dir, "index.json");
    const embMetaPath = join(dir, "embeddings.json");
    const embBinPath = join(dir, "embeddings.f32");

    const rawChunks = existsSync(indexPath) ? JSON.parse(await readFile(indexPath, "utf8")) : [];
    const vec = ragAddition.vector;
    const dim = vec.length;

    let oldVecs = null;
    let oldDim = 0;
    try {
      const embMeta = JSON.parse(await readFile(embMetaPath, "utf8"));
      const rawBin = await readFile(embBinPath);
      const parsed = new Float32Array(
        rawBin.buffer.slice(rawBin.byteOffset, rawBin.byteOffset + rawBin.byteLength)
      );
      if (embMeta.dim === dim && parsed.length === rawChunks.length * dim) {
        oldVecs = parsed;
        oldDim = dim;
      }
    } catch {
      oldVecs = null;
    }

    const existingIdx = rawChunks.findIndex(
      (c) => c.page === pageNum && c.source === "diagram"
    );

    if (existingIdx >= 0) {
      rawChunks[existingIdx] = ragAddition.chunk;
      if (oldVecs && oldDim === dim) {
        oldVecs.set(vec, existingIdx * dim);
        await writeFile(
          embBinPath,
          Buffer.from(oldVecs.buffer, oldVecs.byteOffset, oldVecs.byteLength)
        );
      }
    } else {
      rawChunks.push(ragAddition.chunk);
      if (oldVecs && oldDim === dim) {
        const nextVecs = new Float32Array(rawChunks.length * dim);
        nextVecs.set(oldVecs, 0);
        nextVecs.set(vec, (rawChunks.length - 1) * dim);
        await writeFile(
          embBinPath,
          Buffer.from(nextVecs.buffer, nextVecs.byteOffset, nextVecs.byteLength)
        );
        await writeFile(
          embMetaPath,
          JSON.stringify({ model: ragAddition.model ?? "bge-m3", dim, count: rawChunks.length }),
          "utf8"
        );
      } else if (rawChunks.length === 1) {
        await writeFile(embBinPath, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength));
        await writeFile(
          embMetaPath,
          JSON.stringify({ model: ragAddition.model ?? "bge-m3", dim, count: 1 }),
          "utf8"
        );
      }
    }

    await writeFile(indexPath, JSON.stringify(serializeChunks(rawChunks)), "utf8");
    if (meta.stats) {
      meta.stats.chunkCount = rawChunks.length;
    }
  }

  await writeFile(metaPath, JSON.stringify(meta, null, 2), "utf8");
  // Invalidate cache so next retrieval sees updated chunk/meta cleanly.
  ragCache.delete(safeId);
  return meta;
}

/**
 * Delete a stored PDF document from disk and memory cache.
 * @param {string} docId
 */
export async function deletePdfDocument(docId) {
  const safeId = validateDocId(docId);
  const dir = getDocDir(safeId);
  ragCache.delete(safeId);
  if (!existsSync(dir)) return false;
  await rm(dir, { recursive: true, force: true });
  return true;
}
