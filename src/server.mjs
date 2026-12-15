// Local web UI server for the agent. No packages needed.
//   node server.mjs   ->  open http://localhost:3000
import http from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runAgent, MODEL, OLLAMA_URL, geminiEnabled } from "./agent.mjs";
import { MAX_AUDIO_BYTES, transcribeAudioBuffer } from "./voice/transcribe.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "127.0.0.1"; // localhost only by default

let transcribing = false;
let activeTranscribeAbort = null;
let activeTranscribeDone = null;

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
    json(res, 200, { ollama: true, models: (data.models ?? []).map((m) => m.name).filter((n) => !/bge|embed|nomic|minilm/i.test(n)), defaultModel: MODEL, gemini: geminiEnabled }); // hide embedding models: they cannot chat
  } catch {
    json(res, 200, { ollama: false, models: [], defaultModel: MODEL, gemini: geminiEnabled });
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

  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
  const ac = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ac.abort(); }); // user pressed stop / closed the tab
  const send = (ev) => { if (!res.writableEnded) res.write(JSON.stringify(ev) + "\n"); };
  try {
    const r = await runAgent(message, history, { model, stream: true, signal: ac.signal, onEvent: send });
    send({ type: "done", answer: r.answer, seconds: r.seconds, tokensPerSec: r.tokensPerSec, toolsCalled: r.toolsCalled });
  } catch (e) {
    if (!ac.signal.aborted) send({ type: "error", message: friendly(e) });
  }
  res.end();
}

async function transcribe(req, res) {
  if (transcribing && activeTranscribeAbort?.signal.aborted && activeTranscribeDone) {
    await Promise.race([activeTranscribeDone, new Promise((r) => setTimeout(r, 1500))]);
  }
  if (transcribing) {
    return json(res, 429, { error: "Transcription already in progress" }, { Connection: "close" });
  }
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

  try {
    const abortRead = () => { if (!req.complete) req.destroy(); };
    ac.signal.addEventListener("abort", abortRead, { once: true });
    let audio;
    try {
      audio = await readRawBody(req);
    } catch (e) {
      if (ac.signal.aborted || res.writableEnded) return;
      return json(res, e.status ?? 400, { error: e.message }, { Connection: "close" });
    } finally {
      ac.signal.removeEventListener("abort", abortRead);
    }
    if (ac.signal.aborted) return;

    const { raw, text } = await transcribeAudioBuffer(audio, { signal: ac.signal });
    if (!ac.signal.aborted && !res.writableEnded) {
      json(res, 200, { raw, text });
    }
  } catch (e) {
    if (ac.signal.aborted || e?.name === "AbortError" || res.writableEnded) return;
    json(res, e?.status ?? 500, { error: String(e?.message ?? e) });
  } finally {
    res.off("close", onClientClose);
    if (activeTranscribeAbort === ac) activeTranscribeAbort = null;
    if (activeTranscribeDone === donePromise) activeTranscribeDone = null;
    transcribing = false;
    resolveDone?.();
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(readFileSync(join(__dir, "..", "public", "index.html")));
    }
    if (req.method === "GET" && url.pathname === "/api/status") return status(res);
    if (req.method === "POST" && url.pathname === "/api/chat") return chat(req, res);
    if (req.method === "POST" && url.pathname === "/api/transcribe") return transcribe(req, res);
    if (req.method === "POST" && url.pathname === "/api/transcribe/cancel") {
      const cancelled = Boolean(activeTranscribeAbort);
      activeTranscribeAbort?.abort();
      return json(res, 200, { ok: true, cancelled });
    }
    json(res, 404, { error: "Not found" });
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: String(e?.message ?? e) });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Agent UI running: http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`);
  console.log(`Ollama: ${OLLAMA_URL} | default model: ${MODEL}`);
  console.log(geminiEnabled ? "Gemini fallback: ON (questions outside the college books go online)" : "Gemini fallback: OFF (set GEMINI_API_KEY to enable)");
});
