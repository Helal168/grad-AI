// Shared chunking and Ollama bge-m3 dense embedding utilities.
// Used by both CLI textbook ingestion (src/ingest.mjs) and uploaded PDF ingestion (src/pdf/ingest.mjs).

import os from "node:os";

export const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
export const EMBED_MODEL = process.env.EMBED_MODEL ?? "bge-m3";
export const DEFAULT_CHUNK_SIZE = 800;
export const DEFAULT_CHUNK_OVERLAP = 120;
export const DEFAULT_MIN_CHUNK_LEN = 60;

/**
 * True on <=9 GB RAM hosts (e.g. 8 GB laptops) unless explicitly overridden via LOW_RAM_MODE.
 */
export function isLowRamHost() {
  const env = process.env.LOW_RAM_MODE;
  if (env === "1" || env === "true") return true;
  if (env === "0" || env === "false") return false;
  return os.totalmem() <= 9 * 1024 * 1024 * 1024;
}

export function getDefaultEmbedKeepAlive() {
  if (process.env.EMBED_KEEP_ALIVE) return process.env.EMBED_KEEP_ALIVE;
  return isLowRamHost() ? "2m" : "15m";
}

/**
 * Split a page's text into overlapping sentence/line-aligned chunks.
 * @param {string} text
 * @param {{ chunkSize?: number, overlap?: number, minLen?: number }} [opts]
 * @returns {string[]}
 */
export function chunkText(text, opts = {}) {
  const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const overlap = Math.min(opts.overlap ?? DEFAULT_CHUNK_OVERLAP, Math.floor(chunkSize / 2));
  const minLen = opts.minLen ?? DEFAULT_MIN_CHUNK_LEN;
  const clean = String(text ?? "").trim();
  if (!clean) return [];
  if (clean.length <= chunkSize) {
    return clean.length >= minLen ? [clean] : [];
  }

  const out = [];
  let i = 0;
  while (i < clean.length) {
    let end = Math.min(i + chunkSize, clean.length);
    if (end < clean.length) {
      const cut = Math.max(
        clean.lastIndexOf(". ", end),
        clean.lastIndexOf("؟ ", end),
        clean.lastIndexOf("۔ ", end),
        clean.lastIndexOf("\n", end)
      );
      if (cut > i + chunkSize * 0.5) end = cut + 1;
    }
    const piece = clean.slice(i, end).trim();
    if (piece.length >= minLen) out.push(piece);
    if (end >= clean.length) break;
    i = Math.max(end - overlap, i + 1);
  }
  return out;
}

/**
 * L2-normalize a numeric vector into a Float32Array.
 * @param {ArrayLike<number>} vec
 * @returns {Float32Array}
 */
export function l2Normalize(vec) {
  const out = new Float32Array(vec.length);
  let norm = 0;
  for (let i = 0; i < vec.length; i++) {
    const x = vec[i];
    norm += x * x;
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i] / norm;
  }
  return out;
}

function combineSignals(signal, timeoutMs) {
  const timeoutSignal = timeoutMs ? AbortSignal.timeout(timeoutMs) : null;
  if (signal && timeoutSignal) return AbortSignal.any([signal, timeoutSignal]);
  return signal ?? timeoutSignal ?? undefined;
}

/**
 * Embed a batch of strings via local Ollama /api/embed.
 * @param {string[]} texts
 * @param {{ ollamaUrl?: string, model?: string, keepAlive?: string|number, signal?: AbortSignal, timeoutMs?: number }} [opts]
 * @returns {Promise<number[][]>}
 */
export async function embedBatch(texts, opts = {}) {
  if (!Array.isArray(texts) || !texts.length) return [];
  const ollamaUrl = opts.ollamaUrl ?? OLLAMA_URL;
  const model = opts.model ?? EMBED_MODEL;
  const keepAlive = opts.keepAlive ?? getDefaultEmbedKeepAlive();
  const signal = combineSignals(opts.signal, opts.timeoutMs ?? 180_000);

  const res = await fetch(`${ollamaUrl}/api/embed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, input: texts, keep_alive: keepAlive }),
    signal,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      res.status === 404
        ? `Model "${model}" is not installed. Run: ollama pull ${model}`
        : `Ollama embed error ${res.status}: ${body}`
    );
  }
  const data = await res.json();
  if (!Array.isArray(data?.embeddings) || data.embeddings.length !== texts.length) {
    throw new Error(`Unexpected embeddings count from Ollama (${data?.embeddings?.length ?? 0} != ${texts.length})`);
  }
  return data.embeddings;
}

/**
 * Embed a single query string and return its L2-normalized Float32Array.
 * @param {string} text
 * @param {{ ollamaUrl?: string, model?: string, keepAlive?: string|number, signal?: AbortSignal, timeoutMs?: number }} [opts]
 * @returns {Promise<Float32Array>}
 */
export async function embedSingle(text, opts = {}) {
  const [vec] = await embedBatch([text], { timeoutMs: 120_000, ...opts });
  return l2Normalize(vec);
}

/**
 * Embed an array of chunks sequentially in CPU-friendly batches, L2-normalizing into one Float32Array.
 * @template T
 * @param {T[]} chunks
 * @param {{
 *   ollamaUrl?: string,
 *   model?: string,
 *   batchSize?: number,
 *   keepAlive?: string|number,
 *   formatInput?: (chunk: T) => string,
 *   signal?: AbortSignal,
 *   onProgress?: (info: { done: number, total: number, batchIndex: number }) => void,
 * }} [opts]
 * @returns {Promise<{ vecs: Float32Array, dim: number, count: number, model: string }>}
 */
export async function embedChunks(chunks, opts = {}) {
  const model = opts.model ?? EMBED_MODEL;
  const batchSize = Math.max(1, opts.batchSize ?? (isLowRamHost() ? 4 : 8));
  const formatInput = opts.formatInput ?? ((c) => `${c.book}\n${c.text}`);

  if (!chunks.length) {
    return { vecs: new Float32Array(0), dim: 0, count: 0, model };
  }

  let dim = 0;
  let all = null;
  let batchIndex = 0;

  for (let i = 0; i < chunks.length; i += batchSize) {
    if (opts.signal?.aborted) {
      throw Object.assign(new Error("Embedding aborted"), { name: "AbortError" });
    }
    const batch = chunks.slice(i, i + batchSize);
    const vecs = await embedBatch(batch.map(formatInput), {
      ollamaUrl: opts.ollamaUrl,
      model,
      keepAlive: opts.keepAlive,
      signal: opts.signal,
    });
    if (!all) {
      dim = vecs[0].length;
      all = new Float32Array(chunks.length * dim);
    }
    for (let j = 0; j < vecs.length; j++) {
      const normalized = l2Normalize(vecs[j]);
      all.set(normalized, (i + j) * dim);
    }
    const done = Math.min(i + batchSize, chunks.length);
    opts.onProgress?.({ done, total: chunks.length, batchIndex });
    batchIndex++;
  }

  return { vecs: all, dim, count: chunks.length, model };
}
