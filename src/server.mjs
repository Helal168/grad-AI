// Local web UI server for the agent. No packages needed.
//   node server.mjs   ->  open http://localhost:3000
import http from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, extname, join, resolve } from "node:path";
import { runAgent, MODEL, OLLAMA_URL } from "./agent.mjs";
import { cleanDialect } from "./dialect/cleaner.mjs";
import { MAX_IMAGE_BYTES, runTwoPassTesseractOcr, unloadOllama } from "./vision/vision.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dir, "..");
const DIST_DIR = join(ROOT_DIR, "dist");
const PUBLIC_INDEX = join(ROOT_DIR, "public", "index.html");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function serveStatic(pathname, res) {
  const hasDist = existsSync(join(DIST_DIR, "index.html"));
  if (!hasDist) {
    if (pathname === "/" || pathname === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(readFileSync(PUBLIC_INDEX));
      return true;
    }
    return false;
  }

  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const candidate = resolve(DIST_DIR, rel);
  if (!candidate.startsWith(DIST_DIR)) return false;

  const target = existsSync(candidate) && statSync(candidate).isFile()
    ? candidate
    : !extname(rel) ? join(DIST_DIR, "index.html") : null;

  if (!target || !existsSync(target)) return false;
  const mime = MIME_TYPES[extname(target).toLowerCase()] ?? "application/octet-stream";
  res.writeHead(200, { "Content-Type": mime });
  res.end(readFileSync(target));
  return true;
}
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "127.0.0.1"; // localhost only by default
const WHISPER_BIN = process.env.WHISPER_BIN || "E:\\gradAI\\whisper\\Release\\whisper-cli.exe";
const WHISPER_MODEL = process.env.WHISPER_MODEL || "E:\\gradAI\\whisper\\Release\\ggml-medium-q5_0.bin";
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_VISION_BODY_BYTES = 15 * 1024 * 1024;
const execFileAsync = promisify(execFile);
let transcribing = false;
let activeTranscribeAbort = null;
let activeTranscribeDone = null;
let visionBusy = false;

function json(res, code, obj, headers = {}) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = 200_000) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > limit) { reject(new Error("Body too large")); req.destroy(); } });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function readRawBody(req, limit = MAX_AUDIO_BYTES, tooLargeMsg = "Audio too large (max 25MB)") {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };
    req.on("data", (c) => {
      if (settled) return;
      total += c.length;
      if (total > limit) {
        req.pause();
        return fail(Object.assign(new Error(tooLargeMsg), { status: 413 }));
      }
      chunks.push(c);
    });
    req.on("end", () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks)); } });
    req.on("error", fail);
    req.on("close", () => { if (!settled && !req.complete) fail(new Error("Request aborted")); });
  });
}

function friendly(e) {
  const msg = String(e?.cause?.code ?? e?.message ?? e);
  if (/ECONNREFUSED|fetch failed/i.test(msg)) return "Ollama مش شغال. افتح تطبيق Ollama وجرّب تاني.";
  if (/not found/i.test(msg)) return "المودل ده مش منزّل. نزّله بالأمر: ollama pull <اسم المودل>";
  return msg;
}

async function status(res) {
  try {
    const r = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(3000) });
    const data = await r.json();
    json(res, 200, { ollama: true, models: (data.models ?? []).map((m) => m.name).filter((n) => !/bge|embed|nomic|minilm/i.test(n)), defaultModel: MODEL }); // hide embedding models: they cannot chat
  } catch {
    json(res, 200, { ollama: false, models: [], defaultModel: MODEL });
  }
}

async function chat(req, res) {
  let body;
  try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: "Invalid JSON" }); }
  const message = String(body.message ?? "").trim().slice(0, 2000);
  if (!message) return json(res, 400, { error: "Empty message" });
  const history = (Array.isArray(body.history) ? body.history : [])
    .slice(-10)
    .filter((h) => h && ["user", "assistant"].includes(h.role) && typeof h.content === "string")
    .map((h) => ({ role: h.role, content: h.content.slice(0, 4000) }));
  const model = typeof body.model === "string" && body.model ? body.model : MODEL;
  const mode = body.mode === "deep" ? "deep" : "fast";

  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
  const ac = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ac.abort(); }); // user pressed stop / closed the tab
  const send = (ev) => { if (!res.writableEnded) res.write(JSON.stringify(ev) + "\n"); };
  try {
    const r = await runAgent(message, history, { model, mode, stream: true, signal: ac.signal, onEvent: send });
    send({ type: "done", answer: r.answer, seconds: r.seconds, tokensPerSec: r.tokensPerSec, toolsCalled: r.toolsCalled });
  } catch (e) {
    if (!ac.signal.aborted) send({ type: "error", message: friendly(e) });
  }
  res.end();
}

function execError(label, e) {
  if (e?.code === "ENOENT") return { status: 500, message: `${label} executable not found` };
  if (e?.killed || e?.signal === "SIGTERM" || e?.code === "ETIMEDOUT") return { status: 504, message: `${label} timed out` };
  const detail = String(e?.stderr || e?.message || e).trim().split(/\r?\n/).slice(-3).join(" | ");
  return { status: 500, message: detail ? `${label} failed: ${detail}` : `${label} failed` };
}

function parseMultipartImage(bodyBuf, contentType) {
  const m = String(contentType).match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!m) throw Object.assign(new Error("Missing multipart boundary"), { status: 400 });
  const sep = Buffer.from(`--${m[1] || m[2]}`, "latin1");
  const headerSep = Buffer.from("\r\n\r\n", "latin1");

  let image = null;
  const fields = {};
  let pos = bodyBuf.indexOf(sep);
  while (pos !== -1) {
    pos += sep.length;
    if (bodyBuf[pos] === 45 && bodyBuf[pos + 1] === 45) break; // "--" closing boundary
    if (bodyBuf[pos] === 13 && bodyBuf[pos + 1] === 10) pos += 2;

    const headerEnd = bodyBuf.indexOf(headerSep, pos);
    if (headerEnd === -1) break;
    const headers = bodyBuf.subarray(pos, headerEnd).toString("utf8");
    const dataStart = headerEnd + 4;
    const nextSep = bodyBuf.indexOf(sep, dataStart);
    if (nextSep === -1) break;

    let dataEnd = nextSep;
    if (bodyBuf[dataEnd - 2] === 13 && bodyBuf[dataEnd - 1] === 10) dataEnd -= 2;
    const partData = bodyBuf.subarray(dataStart, dataEnd);

    const nameMatch = headers.match(/name="([^"]+)"/i);
    const fileMatch = headers.match(/filename="([^"]*)"/i);
    const typeMatch = headers.match(/Content-Type:\s*([^\r\n]+)/i);
    const fieldName = nameMatch?.[1] ?? "";

    if (fileMatch || fieldName === "image" || fieldName === "file") {
      image = {
        buffer: partData,
        filename: fileMatch?.[1] || "upload.png",
        mimeType: typeMatch?.[1]?.trim() || "application/octet-stream",
      };
    } else if (fieldName) {
      fields[fieldName] = partData.toString("utf8").trim();
    }
    pos = nextSep;
  }
  return { image, fields };
}

function parseJsonImage(rawBuf) {
  let body;
  try { body = JSON.parse(rawBuf.toString("utf8")); }
  catch { throw Object.assign(new Error("Invalid JSON"), { status: 400 }); }

  const rawImg = String(body?.image ?? body?.dataUrl ?? "").trim();
  if (!rawImg) throw Object.assign(new Error("Missing image payload"), { status: 400 });

  const dataUrl = rawImg.match(/^data:([^;]+);base64,(.+)$/s);
  const mimeType = dataUrl ? dataUrl[1].trim() : String(body?.mimeType ?? "image/png").trim();
  const b64 = (dataUrl ? dataUrl[2] : rawImg).replace(/\s+/g, "");
  const buffer = Buffer.from(b64, "base64");

  return {
    image: {
      buffer,
      filename: String(body?.filename ?? "upload.png"),
      mimeType,
    },
    fields: {
      engine: body?.engine ? String(body.engine) : "",
      model: body?.model ? String(body.model) : "",
    },
  };
}

function extFromMeta(filename, mimeType) {
  const fromName = extname(filename || "").toLowerCase();
  if (/^\.(png|jpe?g|webp|bmp|gif)$/.test(fromName)) return fromName;
  if (/jpeg|jpg/i.test(mimeType)) return ".jpg";
  if (/webp/i.test(mimeType)) return ".webp";
  if (/bmp/i.test(mimeType)) return ".bmp";
  return ".png";
}

async function vision(req, res) {
  if (visionBusy) return json(res, 429, { error: "Vision analysis already in progress" }, { Connection: "close" });
  const len = Number(req.headers["content-length"]);
  if (Number.isFinite(len) && len > MAX_VISION_BODY_BYTES) {
    return json(res, 413, { error: "Image too large (max 10MB)" }, { Connection: "close" });
  }

  visionBusy = true;
  const ac = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ac.abort(); });

  try {
    const ct = String(req.headers["content-type"] ?? "");
    const rawBuf = await readRawBody(req, MAX_VISION_BODY_BYTES, "Image too large (max 10MB)");
    if (!rawBuf.length) return json(res, 400, { error: "Empty request body" });

    const { image, fields } = ct.includes("multipart/form-data")
      ? parseMultipartImage(rawBuf, ct)
      : ct.includes("application/json")
        ? parseJsonImage(rawBuf)
        : { image: { buffer: rawBuf, filename: "upload.png", mimeType: ct || "image/png" }, fields: {} };

    if (!image?.buffer?.length) return json(res, 400, { error: "No image uploaded" });
    if (image.buffer.length > MAX_IMAGE_BYTES) {
      return json(res, 413, { error: "Image too large (max 10MB)" });
    }
    if (image.mimeType && !/^image\/|^application\/octet-stream$/i.test(image.mimeType)) {
      return json(res, 400, { error: `Unsupported file type: ${image.mimeType}` });
    }

    const result = await runTwoPassTesseractOcr(image.buffer, {
      ext: extFromMeta(image.filename, image.mimeType),
      signal: ac.signal,
    });

    json(res, 200, {
      engine: result.engine,
      model: result.model,
      preprocess: result.preprocess,
      preprocessOverride: result.preprocessOverride,
      threshold: result.threshold,
      passUsed: result.passUsed,
      confidence: result.confidence,
      passes: result.passes,
      topic: result.topic,
      rawTopic: result.rawTopic,
      raw: result.rawText,
      cleaned: result.cleanedText,
      text: result.text,
      formatted: result.formatted,
      dimensions: result.dimensions,
      resizeMs: result.resizeMs,
      preprocessMs: result.preprocessMs,
      inferMs: result.inferMs,
      latencyMs: result.latencyMs,
      ram: result.ram,
    });
  } catch (e) {
    if (ac.signal.aborted || e?.name === "AbortError") return;
    const statusCode = e?.status ?? 500;
    json(res, statusCode, { error: String(e?.message ?? e) });
  } finally {
    visionBusy = false;
  }
}

async function transcribe(req, res) {
  if (transcribing && activeTranscribeAbort?.signal.aborted && activeTranscribeDone) {
    await Promise.race([activeTranscribeDone, new Promise((r) => setTimeout(r, 1500))]);
  }
  if (transcribing) return json(res, 429, { error: "Transcription already in progress" }, { Connection: "close" });
  const len = Number(req.headers["content-length"]);
  if (Number.isFinite(len) && len > MAX_AUDIO_BYTES) {
    return json(res, 413, { error: "Audio too large (max 25MB)" }, { Connection: "close" });
  }

  transcribing = true;
  const ac = new AbortController();
  activeTranscribeAbort = ac;
  let resolveDone;
  const donePromise = new Promise((r) => { resolveDone = r; });
  activeTranscribeDone = donePromise;
  const onClientClose = () => {
    if (!res.writableEnded) ac.abort();
  };
  res.on("close", onClientClose);

  let dir;
  try {
    const abortRead = () => { if (!req.complete) req.destroy(); };
    ac.signal.addEventListener("abort", abortRead, { once: true });
    let audio;
    try { audio = await readRawBody(req); }
    catch (e) {
      if (ac.signal.aborted || res.writableEnded) return;
      return json(res, e.status ?? 400, { error: e.message }, { Connection: "close" });
    } finally {
      ac.signal.removeEventListener("abort", abortRead);
    }
    if (ac.signal.aborted) return;
    if (!audio.length) return json(res, 400, { error: "Empty audio body" });

    dir = await mkdtemp(join(tmpdir(), "transcribe-"));
    const inputPath = join(dir, "input");
    const wavPath = join(dir, "audio.wav");
    const outBase = join(dir, "out");
    await writeFile(inputPath, audio);
    if (ac.signal.aborted) return;

    try {
      await execFileAsync(
        "ffmpeg",
        ["-y", "-hide_banner", "-loglevel", "error", "-i", inputPath, "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath],
        { timeout: 60_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, signal: ac.signal }
      );
    } catch (e) {
      if (ac.signal.aborted) return;
      const err = execError("ffmpeg", e);
      return json(res, e?.code === "ENOENT" || err.status === 504 ? err.status : 400, { error: err.message });
    }

    if (ac.signal.aborted) return;
    await unloadOllama();
    if (ac.signal.aborted) return;

    try {
      await execFileAsync(
        WHISPER_BIN,
        ["-m", WHISPER_MODEL, "-f", wavPath, "-l", "ar", "-nt", "-otxt", "-of", outBase],
        { timeout: 180_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true, signal: ac.signal }
      );
    } catch (e) {
      if (ac.signal.aborted) return;
      const err = execError("whisper-cli", e);
      return json(res, err.status, { error: err.message });
    }

    if (ac.signal.aborted || res.writableEnded) return;
    const raw = (await readFile(`${outBase}.txt`, "utf8")).trim();
    const cleaned = cleanDialect(raw).trim();
    if (!ac.signal.aborted && !res.writableEnded) {
      json(res, 200, { raw, cleaned });
    }
  } catch (e) {
    if (ac.signal.aborted || res.writableEnded) return;
    throw e;
  } finally {
    res.off("close", onClientClose);
    if (activeTranscribeAbort === ac) activeTranscribeAbort = null;
    if (activeTranscribeDone === donePromise) activeTranscribeDone = null;
    transcribing = false;
    resolveDone?.();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (req.method === "GET" && url.pathname === "/api/status") return status(res);
    if (req.method === "POST" && url.pathname === "/api/chat") return chat(req, res);
    if (req.method === "POST" && url.pathname === "/api/transcribe") return transcribe(req, res);
    if (req.method === "POST" && url.pathname === "/api/transcribe/cancel") {
      const cancelled = Boolean(activeTranscribeAbort);
      activeTranscribeAbort?.abort();
      return json(res, 200, { ok: true, cancelled });
    }
    if (req.method === "POST" && url.pathname === "/api/vision") return vision(req, res);
    if (req.method === "GET" && serveStatic(url.pathname, res)) return;
    json(res, 404, { error: "Not found" });
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: String(e?.message ?? e) });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Agent UI running: http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`);
  console.log(`Ollama: ${OLLAMA_URL} | default model: ${MODEL}`);
});
