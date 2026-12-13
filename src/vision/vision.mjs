// Local Vision module (two-pass Tesseract.js OCR with optional single-mode override).
// Enforces max 1024px image dimension, dialect cleaning with English-term protection, and zero Ollama vision usage by default.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { cleanDialect } from "../dialect/cleaner.mjs";
import { normalizePreprocessMode, preprocessImageBuffer } from "./preprocess.mjs";

const execFileAsync = promisify(execFile);
const __dir = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dir, "..", "..");

export const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
export const DEFAULT_VISION_MODEL = process.env.VISION_MODEL ?? "qwen3.5:2b";
export const DEFAULT_VISION_ENGINE = process.env.VISION_ENGINE ?? "tesseract";
export const DEFAULT_VISION_PREPROCESS =
  process.env.PREPROCESS_VISION ?? process.env.VISION_PREPROCESS ?? "none";
export const DEFAULT_VISION_CONF_THRESHOLD = 75;
export const MAX_IMAGE_DIM = 1024;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export const TESSERACT_CACHE_DIR =
  process.env.TESSERACT_CACHE_DIR ?? join(ROOT_DIR, "data", "models", "tesseract");
const VISION_SYSTEM_PROMPT = `You are an accurate bilingual Arabic + English academic OCR and slide-understanding assistant.
Read all text in the image (printed or handwritten Arabic, English technical terms, code, and math formulas).
Never translate or alter English technical terms, symbols, or equations.
Reply in this exact plain format with no extra commentary:
TOPIC: <one concise Arabic sentence stating the academic topic of the image, keeping English technical terms in English>
TEXT:
<all extracted Arabic and English text preserving line structure and technical terms verbatim>`;

const VISION_USER_PROMPT =
  "استخرج كل النصوص العربية والإنجليزية والمعادلات من الصورة بدقة، وحدد موضوع الصورة في سطر واحد بعد TOPIC:.";

/**
 * Unload Ollama models from memory. When `keepModel` is provided, only unloads other models.
 * @param {string} [ollamaUrl]
 * @param {string|null} [keepModel]
 */
export async function unloadOllama(ollamaUrl = OLLAMA_URL, keepModel = null) {
  try {
    const r = await fetch(`${ollamaUrl}/api/ps`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return [];
    const data = await r.json();
    const models = (data.models ?? []).map((m) => m?.model || m?.name).filter(Boolean);
    const toUnload = keepModel ? models.filter((m) => m !== keepModel) : models;
    await Promise.allSettled(
      toUnload.map((model) =>
        fetch(`${ollamaUrl}/api/generate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, keep_alive: 0 }),
          signal: AbortSignal.timeout(8000),
        }).then((resp) => resp.body?.cancel?.())
      )
    );
    return toUnload;
  } catch {
    return [];
  }
}

/**
 * Capture Node, Ollama, and OS memory metrics in MB.
 * @param {string} [ollamaUrl]
 */
export async function getMemorySnapshot(ollamaUrl = OLLAMA_URL) {
  const mem = process.memoryUsage();
  const sysTotalMB = Math.round(os.totalmem() / (1024 * 1024));
  const sysFreeMB = Math.round(os.freemem() / (1024 * 1024));
  const sysUsedMB = sysTotalMB - sysFreeMB;

  let ollamaModels = [];
  try {
    const r = await fetch(`${ollamaUrl}/api/ps`, { signal: AbortSignal.timeout(2000) });
    if (r.ok) {
      const data = await r.json();
      ollamaModels = (data.models ?? []).map((m) => ({
        name: m?.model || m?.name || "unknown",
        sizeMB: Math.round((m?.size ?? 0) / (1024 * 1024)),
        vramMB: Math.round((m?.size_vram ?? 0) / (1024 * 1024)),
      }));
    }
  } catch {
    // Ollama may be offline during OCR-only checks
  }

  let ollamaProcessMB = null;
  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync("tasklist", ["/FO", "CSV", "/NH"], {
        timeout: 4000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      });
      let kb = 0;
      for (const line of stdout.split(/\r?\n/)) {
        const cols = line.match(/"([^"]*)"/g);
        if (!cols || cols.length < 5) continue;
        const procName = cols[0].replaceAll('"', "");
        if (!/(ollama|llama)/i.test(procName)) continue;
        const num = Number(cols[4].replace(/[^0-9]/g, ""));
        if (Number.isFinite(num)) kb += num;
      }
      ollamaProcessMB = Math.round(kb / 1024);
    } catch {
      ollamaProcessMB = null;
    }
  }

  return {
    nodeRssMB: Math.round(mem.rss / (1024 * 1024)),
    nodeHeapMB: Math.round(mem.heapUsed / (1024 * 1024)),
    sysTotalMB,
    sysUsedMB,
    sysFreeMB,
    ollamaProcessMB,
    ollamaModels,
  };
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw Object.assign(new Error("Vision analysis aborted"), { name: "AbortError" });
  }
}

function getLiteMemorySnapshot() {
  const mem = process.memoryUsage();
  const sysTotalMB = Math.round(os.totalmem() / (1024 * 1024));
  const sysFreeMB = Math.round(os.freemem() / (1024 * 1024));
  return {
    nodeRssMB: Math.round(mem.rss / (1024 * 1024)),
    nodeHeapMB: Math.round(mem.heapUsed / (1024 * 1024)),
    sysTotalMB,
    sysUsedMB: sysTotalMB - sysFreeMB,
    sysFreeMB,
    ollamaProcessMB: null,
    ollamaModels: [],
  };
}

/**
 * Parse the Pass 1 confidence threshold from `VISION_CONF_THRESHOLD` (default 75).
 * @param {number|string} [override]
 * @returns {number}
 */
export function getVisionConfThreshold(override) {
  const raw = override ?? process.env.VISION_CONF_THRESHOLD;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DEFAULT_VISION_CONF_THRESHOLD;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : DEFAULT_VISION_CONF_THRESHOLD;
}

/**
 * Return a normalized single-pass override mode from explicit option, `PREPROCESS_VISION`, or `VISION_PREPROCESS`,
 * or `null` when two-pass OCR should run.
 * @param {string} [explicitMode]
 * @returns {string|null}
 */
export function getPreprocessOverride(explicitMode) {
  const raw = explicitMode ?? process.env.PREPROCESS_VISION ?? process.env.VISION_PREPROCESS;
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  return normalizePreprocessMode(trimmed);
}

function readPngDimensions(buf) {
  if (buf.length >= 24 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  return { width: null, height: null };
}

async function probeDimensions(filePath, signal) {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", filePath],
      { timeout: 10_000, maxBuffer: 512 * 1024, windowsHide: true, signal }
    );
    const stream = JSON.parse(stdout)?.streams?.[0];
    if (stream?.width && stream?.height) {
      return { width: Number(stream.width), height: Number(stream.height) };
    }
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    // ignore if ffprobe is unavailable or stream metadata missing
  }
  return { width: null, height: null };
}

/**
 * Downscale an image buffer so its longest edge is at most `maxDim` pixels while honoring EXIF orientation.
 * Outputs lossless PNG so Arabic diacritics and small handwriting strokes remain crisp.
 * @param {Buffer} inputBuffer
 * @param {{ maxDim?: number, ext?: string, signal?: AbortSignal }} [opts]
 */
export async function downscaleImage(inputBuffer, opts = {}) {
  throwIfAborted(opts.signal);
  const maxDim = opts.maxDim ?? MAX_IMAGE_DIM;
  const ext = opts.ext && /^\.[a-z0-9]+$/i.test(opts.ext) ? opts.ext : ".img";
  if (!Buffer.isBuffer(inputBuffer) || !inputBuffer.length) {
    throw Object.assign(new Error("Empty image buffer"), { status: 400 });
  }

  const started = performance.now();
  const dir = await mkdtemp(join(tmpdir(), "vision-img-"));
  const inPath = join(dir, `input${ext}`);
  const outPath = join(dir, "scaled.png");

  try {
    await writeFile(inPath, inputBuffer);
    const original = await probeDimensions(inPath, opts.signal);
    const vf = `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`;
    await execFileAsync(
      "ffmpeg",
      ["-y", "-hide_banner", "-loglevel", "error", "-i", inPath, "-frames:v", "1", "-vf", vf, outPath],
      { timeout: 30_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, signal: opts.signal }
    );

    const outBuf = await readFile(outPath);
    const scaled = readPngDimensions(outBuf);
    return {
      buffer: outBuf,
      base64: outBuf.toString("base64"),
      mimeType: "image/png",
      originalWidth: original.width,
      originalHeight: original.height,
      width: scaled.width,
      height: scaled.height,
      bytes: outBuf.length,
      resizeMs: Math.round(performance.now() - started),
    };
  } catch (e) {
    if (e?.name === "AbortError" || opts.signal?.aborted) {
      throw Object.assign(new Error("Vision analysis aborted"), { name: "AbortError" });
    }
    if (e?.code === "ENOENT") {
      throw Object.assign(new Error("ffmpeg executable not found for image scaling"), { status: 500 });
    }
    throw Object.assign(new Error(`Invalid or unsupported image: ${e?.message ?? e}`), { status: 400 });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Clean Egyptian Arabic text line-by-line via `cleanDialect` while keeping English technical terms intact.
 * @param {string} text
 * @returns {string}
 */
export function cleanArabicPreserveEnglish(text) {
  if (typeof text !== "string" || !text.trim()) return "";
  return text
    .split(/\r?\n/)
    .map((line) => (line.trim() ? cleanDialect(line).trim() : ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseVisionOutput(rawOutput) {
  let clean = String(rawOutput ?? "").trim();
  clean = clean.replace(/^```(?:text|markdown|txt)?\s*/i, "").replace(/\s*```$/i, "").trim();
  if (!clean) return { topic: "", text: "" };

  const topicMatch = clean.match(/^(?:TOPIC|الموضوع)\s*[:：-]\s*(.+)$/im);
  const textMatch = clean.match(/(?:^|\n)(?:TEXT|النص(?:\s+المستخرج)?)\s*[:：-]\s*([\s\S]*)$/i);

  let topic = topicMatch ? topicMatch[1].trim() : "";
  let text = textMatch ? textMatch[1].trim() : clean;

  if (!textMatch && topicMatch) {
    text = clean.replace(topicMatch[0], "").trim();
  }
  return { topic, text };
}

/**
 * Format extracted topic & cleaned text into a concise editable draft for the chat input box (<=1600 chars).
 * @param {{ topic?: string, text?: string }} parsed
 * @returns {string}
 */
export function formatVisionDraft({ topic, text }) {
  const parts = [];
  if (topic) parts.push(`الموضوع: ${topic}`);
  if (text) parts.push(topic ? `النص المستخرج:\n${text}` : text);
  const combined = parts.join("\n\n").trim();
  return combined.length > 1600 ? `${combined.slice(0, 1597)}...` : combined;
}

/**
 * Compute mean word confidence (0-100) from tesseract.js recognition output.
 * @param {any} data
 * @returns {number|null}
 */
function computeMeanWordConfidence(data) {
  const blockWords = (data?.blocks ?? [])
    .flatMap((b) => b?.paragraphs ?? [])
    .flatMap((p) => p?.lines ?? [])
    .flatMap((l) => l?.words ?? []);
  const words = blockWords.length ? blockWords : Array.isArray(data?.words) ? data.words : [];
  const confs = words
    .map((w) => w?.confidence)
    .filter((c) => typeof c === "number" && Number.isFinite(c));
  if (confs.length) {
    const mean = confs.reduce((sum, c) => sum + c, 0) / confs.length;
    return Number(mean.toFixed(2));
  }
  return typeof data?.confidence === "number" && Number.isFinite(data.confidence)
    ? Number(data.confidence.toFixed(2))
    : null;
}

export async function createVisionOcrWorker() {
  let createWorker;
  try {
    ({ createWorker } = await import("tesseract.js"));
  } catch {
    throw Object.assign(new Error("tesseract.js is not installed"), { status: 500 });
  }
  await mkdir(TESSERACT_CACHE_DIR, { recursive: true });
  return createWorker(["ara", "eng"], 1, {
    cachePath: TESSERACT_CACHE_DIR,
    logger: () => {},
  });
}

async function runOcrPass(scaledBuffer, mode, getWorker, signal) {
  const passStart = performance.now();
  const preStart = performance.now();
  const ocrBuffer = mode === "none" ? scaledBuffer : await preprocessImageBuffer(scaledBuffer, mode, { signal });
  const preprocessMs = Math.round(performance.now() - preStart);
  throwIfAborted(signal);

  const inferStart = performance.now();
  const worker = await getWorker();
  throwIfAborted(signal);
  const res = await worker.recognize(ocrBuffer, {}, { text: true, blocks: true });
  throwIfAborted(signal);
  const inferMs = Math.round(performance.now() - inferStart);

  return {
    mode,
    rawText: String(res?.data?.text ?? "").trim(),
    confidence: computeMeanWordConfidence(res?.data),
    preprocessMs,
    inferMs,
    latencyMs: Math.round(performance.now() - passStart),
  };
}

function pickHigherConfidencePass(pass1, pass2) {
  if (!pass2) return { chosen: pass1, passUsed: 1 };
  const c1 = pass1.confidence;
  const c2 = pass2.confidence;
  if (c2 !== null && (c1 === null || c2 > c1)) {
    return { chosen: pass2, passUsed: 2 };
  }
  return { chosen: pass1, passUsed: 1 };
}

function formatPassMetrics(pass, fallbackMode) {
  if (!pass) {
    return {
      mode: fallbackMode,
      confidence: null,
      latencyMs: null,
      preprocessMs: null,
      inferMs: null,
      skipped: true,
    };
  }
  return {
    mode: pass.mode,
    confidence: pass.confidence,
    latencyMs: pass.latencyMs,
    preprocessMs: pass.preprocessMs,
    inferMs: pass.inferMs,
    skipped: false,
  };
}

/**
 * Run two-pass Tesseract OCR (`ara+eng`):
 * - Pass 1 runs preprocess mode `"none"` and checks mean word confidence.
 * - If confidence >= `VISION_CONF_THRESHOLD` (default 75), returns Pass 1 immediately.
 * - Otherwise runs Pass 2 with `"gray-contrast"` and returns whichever pass has higher confidence.
 * - If `PREPROCESS_VISION` (or `VISION_PREPROCESS` / `opts.preprocess`) is set, skips two-pass and runs that mode only.
 * @param {Buffer} imageBuffer
 * @param {{ ext?: string, preprocess?: string, threshold?: number|string, maxDim?: number, includeRam?: boolean, signal?: AbortSignal, worker?: any, skipDownscale?: boolean }} [opts]
 */
export async function runTwoPassTesseractOcr(imageBuffer, opts = {}) {
  const started = performance.now();
  throwIfAborted(opts.signal);

  const overrideMode = getPreprocessOverride(opts.preprocess);
  const threshold = getVisionConfThreshold(opts.threshold);
  let scaled;
  if (opts.skipDownscale) {
    const dims = readPngDimensions(imageBuffer);
    scaled = {
      buffer: imageBuffer,
      originalWidth: dims.width,
      originalHeight: dims.height,
      width: dims.width,
      height: dims.height,
      bytes: imageBuffer.length,
      resizeMs: 0,
    };
  } else {
    scaled = await downscaleImage(imageBuffer, {
      maxDim: opts.maxDim ?? MAX_IMAGE_DIM,
      ext: opts.ext,
      signal: opts.signal,
    });
  }

  const externalWorker = opts.worker ?? null;
  let ownedWorker = null;
  const getWorker = async () => {
    if (externalWorker) return externalWorker;
    if (!ownedWorker) ownedWorker = await createVisionOcrWorker();
    return ownedWorker;
  };

  let pass1;
  let pass2 = null;
  try {
    const pass1Mode = overrideMode ?? "none";
    pass1 = await runOcrPass(scaled.buffer, pass1Mode, getWorker, opts.signal);

    if (!overrideMode && (pass1.confidence === null || pass1.confidence < threshold)) {
      pass2 = await runOcrPass(scaled.buffer, "gray-contrast", getWorker, opts.signal);
    }
  } finally {
    if (ownedWorker) {
      await ownedWorker.terminate().catch(() => {});
    }
  }

  const { chosen, passUsed } = pickHigherConfidencePass(pass1, pass2);
  const cleanedText = cleanArabicPreserveEnglish(chosen.rawText);
  const formatted = formatVisionDraft({ topic: "", text: cleanedText });
  const ram = opts.includeRam ? await getMemorySnapshot() : getLiteMemorySnapshot();

  return {
    engine: "tesseract",
    model: "tesseract.js (ara+eng)",
    preprocess: chosen.mode,
    preprocessOverride: overrideMode,
    threshold: overrideMode ? null : threshold,
    passUsed,
    topic: "",
    rawTopic: "",
    rawText: chosen.rawText,
    cleanedText,
    text: cleanedText,
    formatted,
    confidence: chosen.confidence,
    passes: {
      pass1: formatPassMetrics(pass1, overrideMode ?? "none"),
      pass2: formatPassMetrics(pass2, "gray-contrast"),
    },
    pass1Confidence: pass1.confidence,
    pass1LatencyMs: pass1.latencyMs,
    pass2Confidence: pass2 ? pass2.confidence : null,
    pass2LatencyMs: pass2 ? pass2.latencyMs : null,
    dimensions: {
      originalWidth: scaled.originalWidth,
      originalHeight: scaled.originalHeight,
      width: scaled.width,
      height: scaled.height,
      scaledBytes: scaled.bytes,
    },
    resizeMs: scaled.resizeMs,
    preprocessMs: pass1.preprocessMs + (pass2?.preprocessMs ?? 0),
    inferMs: pass1.inferMs + (pass2?.inferMs ?? 0),
    latencyMs: Math.round(performance.now() - started),
    ram,
  };
}

/**
 * Run single-pass OCR-only extraction using tesseract.js (`ara+eng`).
 * @param {Buffer} imageBuffer
 * @param {{ ext?: string, unloadBefore?: boolean, preprocess?: string, maxDim?: number, includeRam?: boolean, signal?: AbortSignal }} [opts]
 */
export async function runTesseractOcr(imageBuffer, opts = {}) {
  if (opts.unloadBefore === true) {
    await unloadOllama();
  }
  const singleMode = getPreprocessOverride(opts.preprocess) ?? "none";
  return runTwoPassTesseractOcr(imageBuffer, { ...opts, preprocess: singleMode });
}

/**
 * Run multimodal extraction + topic understanding via a local Ollama vision model.
 * Unloads any other Ollama model before inference so only one model stays in memory.
 * @param {Buffer} imageBuffer
 * @param {{ model?: string, ollamaUrl?: string, keepAlive?: string|number, unloadAfter?: boolean, ext?: string, signal?: AbortSignal }} [opts]
 */
export async function runOllamaVision(imageBuffer, opts = {}) {
  const started = performance.now();
  const ollamaUrl = opts.ollamaUrl ?? OLLAMA_URL;
  const model = opts.model || DEFAULT_VISION_MODEL;
  const keepAlive = opts.keepAlive ?? "10m";

  await unloadOllama(ollamaUrl, model);
  const scaled = await downscaleImage(imageBuffer, { maxDim: opts.maxDim ?? MAX_IMAGE_DIM, ext: opts.ext });

  const inferStart = performance.now();
  const res = await fetch(`${ollamaUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      think: false,
      keep_alive: keepAlive,
      options: { temperature: 0.1, num_predict: 700 },
      messages: [
        { role: "system", content: VISION_SYSTEM_PROMPT },
        { role: "user", content: VISION_USER_PROMPT, images: [scaled.base64] },
      ],
    }),
    signal: opts.signal ?? AbortSignal.timeout(180_000),
  });

  if (!res.ok) {
    throw new Error(`Ollama vision error ${res.status}: ${await res.text()}`);
  }

  const data = await res.json();
  const inferMs = Math.round(performance.now() - inferStart);
  const ram = await getMemorySnapshot(ollamaUrl);

  if (opts.unloadAfter) {
    await unloadOllama(ollamaUrl);
  }

  const rawOutput = String(data?.message?.content ?? "").trim();
  const parsed = parseVisionOutput(rawOutput);
  const cleanedTopic = cleanArabicPreserveEnglish(parsed.topic);
  const cleanedText = cleanArabicPreserveEnglish(parsed.text);
  const formatted = formatVisionDraft({ topic: cleanedTopic, text: cleanedText });

  return {
    engine: "ollama",
    model,
    rawOutput,
    rawTopic: parsed.topic,
    topic: cleanedTopic,
    rawText: parsed.text,
    cleanedText,
    formatted,
    evalCount: data?.eval_count ?? null,
    dimensions: {
      originalWidth: scaled.originalWidth,
      originalHeight: scaled.originalHeight,
      width: scaled.width,
      height: scaled.height,
      scaledBytes: scaled.bytes,
    },
    resizeMs: scaled.resizeMs,
    inferMs,
    latencyMs: Math.round(performance.now() - started),
    ram,
  };
}

/**
 * Unified vision extraction entrypoint used by `eval/vision-eval.mjs`.
 * Defaults to two-pass Tesseract OCR (or single-mode override when `PREPROCESS_VISION`/`opts.preprocess` is set).
 * @param {Buffer} imageBuffer
 * @param {{ engine?: string, model?: string, ext?: string, preprocess?: string, unloadAfter?: boolean, signal?: AbortSignal }} [opts]
 */
export async function extractVision(imageBuffer, opts = {}) {
  const engine = (opts.engine || DEFAULT_VISION_ENGINE).toLowerCase();
  if (engine === "ollama" || engine === "qwen") {
    return runOllamaVision(imageBuffer, opts);
  }
  return runTwoPassTesseractOcr(imageBuffer, opts);
}
