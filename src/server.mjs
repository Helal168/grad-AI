// Local web UI server for the agent. No packages needed.
//   node server.mjs   ->  open http://localhost:3000
import http from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, extname, join, resolve } from "node:path";
import { runAgent, MODEL, OLLAMA_URL, geminiEnabled } from "./agent.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dir, "..");
const DIST_DIR = join(ROOT_DIR, "dist");
const PUBLIC_INDEX = join(ROOT_DIR, "public", "index.html");
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "127.0.0.1"; // localhost only by default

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

  const target =
    existsSync(candidate) && statSync(candidate).isFile()
      ? candidate
      : !extname(rel)
        ? join(DIST_DIR, "index.html")
        : null;

  if (!target || !existsSync(target)) return false;
  const mime = MIME_TYPES[extname(target).toLowerCase()] ?? "application/octet-stream";
  res.writeHead(200, { "Content-Type": mime });
  res.end(readFileSync(target));
  return true;
}

function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (req.method === "GET" && url.pathname === "/api/status") return status(res);
    if (req.method === "POST" && url.pathname === "/api/chat") return chat(req, res);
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
  console.log(geminiEnabled ? "Gemini fallback: ON (questions outside the college books go online)" : "Gemini fallback: OFF (set GEMINI_API_KEY to enable)");
});
