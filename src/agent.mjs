// Standalone local AI Agent (Ollama + tool calling). No npm packages, no external APIs.
// Usage:
//   node agent.mjs                      -> interactive chat (English input recommended in PowerShell)
//   node agent.mjs --file questions.txt -> batch mode, writes agent-output.md (supports Arabic)
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { cleanDialect } from "./dialect/cleaner.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
export const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
export const MODEL = process.env.OLLAMA_MODEL ?? "qwen3.5:2b";
const MAX_STEPS = 5;
export const EMBED_MODEL = process.env.EMBED_MODEL ?? "bge-m3";
const MIN_SIM = Number(process.env.MIN_SIM ?? 0.45); // minimum cosine similarity to treat a passage as relevant (tune it, see console log)
const MIN_CITATION_SIM = Number(process.env.MIN_CITATION_SIM ?? 0.55); // minimum similarity to display a college book source citation
const TOP_K = 3;

// ---------- college books search (index built by ingest.mjs) ----------
const STOP = new Set("a an the and or of to in on for with is are was were be been it its this that these those as at by from how what why when which who whom do does did can could should would about into than then so if not no yes you your we our they their there here also such more most any some all".split(" "));
const stem = (w) => w.replace(/(ing|ed|es|s)$/, (m) => (w.length - m.length >= 3 ? "" : m));
const tokenize = (t) => (String(t).toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 1 && !STOP.has(w)).map(stem);

let collegeIdx = null;
function loadCollege() {
  if (collegeIdx) return collegeIdx;
  const chunks = JSON.parse(readFileSync(join(__dir, "..", "data", "college", "index.json"), "utf8"));
  const df = new Map();
  let totalLen = 0;
  for (const c of chunks) {
    c.tokens = tokenize(c.text);
    c.tf = new Map();
    for (const t of c.tokens) c.tf.set(t, (c.tf.get(t) ?? 0) + 1);
    for (const t of c.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    totalLen += c.tokens.length;
  }
  collegeIdx = { chunks, df, avgLen: totalLen / Math.max(chunks.length, 1) };
  return collegeIdx;
}

function searchCollege(query, k = 3) {
  const { chunks, df, avgLen } = loadCollege();
  const q = [...new Set(tokenize(query))];
  if (!q.length) return [];
  const N = chunks.length;
  const scored = chunks.map((c) => {
    let score = 0;
    for (const t of q) {
      const f = c.tf.get(t);
      if (!f) continue;
      const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
      score += idf * ((f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (c.tokens.length / avgLen))));
    }
    return { c, score };
  });
  return scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, k);
}


// ---------- semantic search (embeddings built by ingest.mjs, model bge-m3) ----------
let embIdx = null; // { vecs: Float32Array, dim } | false
function loadEmbeddings() {
  if (embIdx !== null) return embIdx;
  try {
    const meta = JSON.parse(readFileSync(join(__dir, "..", "data", "college", "embeddings.json"), "utf8"));
    const raw = readFileSync(join(__dir, "..", "data", "college", "embeddings.f32"));
    const vecs = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    const n = loadCollege().chunks.length;
    if (meta.count !== n || vecs.length !== n * meta.dim) throw new Error("embeddings out of date");
    embIdx = { vecs, dim: meta.dim };
  } catch (e) {
    console.log(`[college] no usable embeddings (${e.message}) -> keyword search only. Run: node ingest.mjs --embed-only`);
    embIdx = false;
  }
  return embIdx;
}

async function embedQuery(text) {
  const res = await fetch(`${OLLAMA_URL}/api/embed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: EMBED_MODEL, input: text, keep_alive: "30m" }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`embed error ${res.status}: ${await res.text()}`);
  const v = Float32Array.from((await res.json()).embeddings[0]);
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

// Returns { mode, best, hits:[{book,page,text,score}] }. Never throws.
async function retrieve(query, topK = TOP_K) {
  const { chunks } = loadCollege();
  const emb = loadEmbeddings();
  if (emb) {
    try {
      const q = await embedQuery(query);
      const { vecs, dim } = emb;
      const scored = new Array(chunks.length);
      for (let i = 0; i < chunks.length; i++) {
        let dot = 0;
        const o = i * dim;
        for (let d = 0; d < dim; d++) dot += vecs[o + d] * q[d];
        scored[i] = { c: chunks[i], score: dot };
      }
      scored.sort((a, b) => b.score - a.score);
      const best = scored[0]?.score ?? 0;
      const hits = [];
      const perPage = new Map();
      for (const { c, score } of scored.slice(0, Math.max(12, topK * 3))) {
        if (score < MIN_SIM) break;
        const key = `${c.book}#${c.page}`;
        if ((perPage.get(key) ?? 0) >= 2) continue; // avoid 3 overlapping chunks from one page
        perPage.set(key, (perPage.get(key) ?? 0) + 1);
        hits.push({ book: c.book, page: c.page, text: c.text.slice(0, 800), score });
        if (hits.length >= topK) break;
      }
      return { mode: "semantic", best, hits };
    } catch (e) {
      console.log(`[college] embedding failed (${e.message}) -> keyword fallback`);
    }
  }
  const kw = searchCollege(query, topK).map(({ c, score }) => ({ book: c.book, page: c.page, text: c.text.slice(0, 800), score }));
  return { mode: "keyword", best: kw[0]?.score ?? 0, hits: kw };
}

// ---------- tools (college books only) ----------
const toolImpl = {
  search_college({ query }) {
    let hits;
    try { hits = searchCollege(query); }
    catch { return { error: "College index not found. Run: node ingest.mjs" }; }
    if (!hits.length) return { error: `Nothing found for: ${query}. Try different English keywords.` };
    return { results: hits.map(({ c }) => ({ book: c.book, page: c.page, text: c.text.slice(0, 700) })) };
  },
};

const tools = [
  {
    type: "function",
    function: {
      name: "search_college",
      description: "Search the college textbooks (Problem Solving, Data Science, Internet of Things, Selected Topics in AI). The books are in English, so the query MUST be 2-5 English keywords, even if the student asked in Arabic.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "English keywords, e.g. linear regression overfitting" } },
        required: ["query"],
      },
    },
  },
];

function buildSystemPrompt(mode = "fast") {
  const styleRule = mode === "deep"
    ? "اكتب إجابة دقيقة ومفصلة ومنظمة في نقاط مع أمثلة ومقارنات واضحة مستندة إلى المقاطع."
    : "اكتب إجابة قصيرة ومباشرة ومركزة.";
  return `أنت مساعد دراسي ذكي متخصص في شرح مواد الكلية من الكتب المقررة فقط (Problem Solving، Data Science، Internet of Things، CS433).
قواعد:
1. ${styleRule}
2. مقاطع الكتب ذات الصلة تُضاف تلقائياً في رسالة المستخدم تحت عنوان "مقاطع من كتب الكلية". لا تؤلف معلومات من خارجها ولا تستدعِ أي أدوات.
3. إذا ظهرت المقاطع فأجب منها فقط، ولا تكتب اسم الكتاب أو رقم الصفحة لأن النظام يضيفها تلقائياً. وإذا لم تجب المقاطع عن السؤال قل: "غير موجودة في مواد الكلية المتاحة عندي".
4. أجب بنفس لغة السؤال (عربي أو إنجليزي)، وأبقِ المصطلحات التقنية بالإنجليزية.
5. إذا لم تظهر مقاطع وكان السؤال علمياً أو عاماً فقل: "غير موجودة في مواد الكلية المتاحة عندي". أما التحية والكلام العادي فرد عليه بشكل طبيعي وودود.`;
}

// ---------- Ollama calls ----------
async function chatOnce(messages, model = MODEL, signal, toolList = [], options = {}) {
  const payload = { model, messages, stream: false, think: false };
  if (toolList.length) payload.tools = toolList;
  if (Object.keys(options).length) payload.options = options;
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) throw new Error(`Ollama error ${res.status}: ${await res.text()}`);
  return res.json();
}

// Streaming version: calls onToken for every piece of text as it is generated.
async function chatStream(messages, model, onToken, signal, toolList = [], options = {}) {
  const payload = { model, messages, stream: true, think: false };
  if (toolList.length) payload.tools = toolList;
  if (Object.keys(options).length) payload.options = options;
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) throw new Error(`Ollama error ${res.status}: ${await res.text()}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let content = "";
  const toolCalls = [];
  let last = {};
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const j = JSON.parse(line);
      if (j.message?.content) { content += j.message.content; onToken?.(j.message.content); }
      if (j.message?.tool_calls) toolCalls.push(...j.message.tool_calls);
      if (j.done) last = j;
    }
  }
  return {
    message: { role: "assistant", content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
    eval_count: last.eval_count,
    eval_duration: last.eval_duration,
  };
}


// Small talk / greetings stay local even when nothing matched in the books.
const GREET = /^\s*(hi|hello|hey|thanks|thank you|ok|اهلا|أهلا|مرحبا|هاي|السلام عليكم|صباح|مساء|شكرا|شكراً|تمام|اوكي)/i;
function isGreeting(text) {
  return text.length <= 25 && GREET.test(text);
}

// ---------- the agent loop ----------
// opts: { model, mode ("fast"|"deep"), stream, signal, onEvent }  (all optional)
// events: {type:"token",text} {type:"reset"} {type:"tool",name,args,result,ok}
export async function runAgent(userText, history = [], opts = {}) {
  // never chat with an embedding model (it shows up in the model list once pulled)
  const model = opts.model && !/bge|embed|nomic|minilm/i.test(opts.model) ? opts.model : MODEL;
  const mode = opts.mode === "deep" ? "deep" : "fast";
  const topK = mode === "deep" ? 5 : TOP_K;
  const emit = opts.onEvent ?? (() => {});
  const cleanedText = cleanDialect(userText);
  const userMsg = { role: "user", content: cleanedText };
  const messages = [{ role: "system", content: buildSystemPrompt(mode) }, ...history, userMsg];
  const cleanHistory = () => { userMsg.content = userText; }; // keep the original message (and drop passages) in chat history
  const toolsCalled = [];
  const started = Date.now();

  // Forced retrieval: the code searches the college books BEFORE the model answers (small models skip tools).
  // The question is searched on its own. Only when it finds nothing AND looks like a short follow-up
  // ("explain more", "وضح اكتر") do we retry with the previous question added.
  const prevUser = [...history].reverse().find((m) => m.role === "user")?.content ?? "";
  const FOLLOW = /(اكتر|أكثر|وضح|اشرح|فسر|كمل|كمّل|مثال|بسط|بسّط|تاني|more|explain|example|elaborate|again|simpler|continue)/i;
  let searchQ = userText;
  let hits = [];
  let bestSim = 0;
  try {
    let r = await retrieve(userText, topK);
    if (!r.hits.length && prevUser && userText.length < 40 && FOLLOW.test(userText)) {
      const r2 = await retrieve(`${prevUser} ${userText}`, topK);
      if (r2.hits.length) { r = r2; searchQ = `${prevUser} ${userText}`; }
    }
    hits = r.hits;
    bestSim = r.best ?? 0;
    console.log(`[college] search=${r.mode} mode=${mode} best=${bestSim.toFixed(3)} hits=${hits.length}` + (hits[0] ? ` top="${hits[0].book} p.${hits[0].page}"` : ""));
  } catch (e) { console.log(`[college] search failed: ${e.message}`); }
  if (hits.length && !isGreeting(userText)) {
    const block = hits.map((h, i) => `[${i + 1}] (${h.book}, page ${h.page})\n${h.text}`).join("\n\n");
    const modeInstruction = mode === "deep"
      ? "أجب من المقاطع بتفصيل دقيق ومنظم مع الأمثلة المتاحة فقط، ولا تكتب اسم الكتاب أو الصفحة (يضيفها النظام)."
      : "أجب من المقاطع فقط بإيجاز ووضوح بلغة السؤال، ولا تكتب اسم الكتاب أو الصفحة (يضيفها النظام).";
    userMsg.content = `${cleanedText}\n\n--- مقاطع من كتب الكلية ---\n${block}\n--- نهاية المقاطع ---\n${modeInstruction}`;
    const result = { results: hits.map((h) => ({ book: h.book, page: h.page, text: h.text })) };
    toolsCalled.push({ name: "search_college", args: { query: searchQ, mode }, ok: true });
    emit({ type: "tool", name: "search_college", args: { query: searchQ }, result, ok: true });
  }
  // Forced retrieval already handles college books; do not expose extra tools so small models never hallucinate tool calls.
  const activeTools = [];
  const ollamaOpts = mode === "fast" ? { temperature: 0.2, num_predict: 380 } : { temperature: 0.3, num_predict: 900 };
  let evalCount = 0;
  let evalNs = 0;

  for (let step = 0; step < MAX_STEPS; step++) {
    const data = opts.stream
      ? await chatStream(messages, model, (t) => emit({ type: "token", text: t }), opts.signal, activeTools, ollamaOpts)
      : await chatOnce(messages, model, opts.signal, activeTools, ollamaOpts);
    evalCount += data.eval_count ?? 0;
    evalNs += data.eval_duration ?? 0;
    const msg = data.message;
    messages.push(msg);

    if (!msg.tool_calls?.length) {
      cleanHistory();
      let answer = msg.content ?? "";
      const collegeToolCalled = toolsCalled.some((t) => t.name === "search_college");
      if (collegeToolCalled && bestSim >= MIN_CITATION_SIM && hits.length && answer.trim() && !/غير موجودة|not (available|found)/i.test(answer)) {
        const uniq = [...new Map(hits.map((h) => [`${h.book}|${h.page}`, h])).values()];
        const footer = `\n\n📚 المصدر: ${uniq.map((h) => `${h.book} — صفحة ${h.page}`).join(" ، ")}`;
        answer += footer;
        emit({ type: "token", text: footer });
      }
      return {
        answer,
        toolsCalled,
        seconds: (Date.now() - started) / 1000,
        tokensPerSec: evalNs ? evalCount / (evalNs / 1e9) : 0,
        messages: messages.slice(1),
      };
    }
    if (opts.stream && msg.content) emit({ type: "reset" });
    for (const call of msg.tool_calls) {
      const name = call.function.name;
      let args = call.function.arguments ?? {};
      if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = {}; } }
      const fn = toolImpl[name];
      const result = fn ? fn(args) : { error: `Unknown tool: ${name}` };
      const ok = !!fn && !result.error;
      toolsCalled.push({ name, args, ok });
      emit({ type: "tool", name, args, result, ok });
      messages.push({ role: "tool", tool_name: name, content: JSON.stringify(result) });
    }
  }
  cleanHistory();
  return { answer: "(stopped: too many tool steps)", toolsCalled, seconds: (Date.now() - started) / 1000, tokensPerSec: 0, messages: messages.slice(1) };
}

// ---------- batch mode: questions file ("question | expected_tool") ----------
async function batch(file) {
  const lines = readFileSync(file, "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const out = join(__dir, "..", "eval", "outputs", `agent-output-${MODEL.replace(/[:\/]/g, "-")}.md`);
  writeFileSync(out, `# Agent run - model: ${MODEL}\n\n`, "utf8");
  let correct = 0;
  for (const [i, line] of lines.entries()) {
    const [question, expectedRaw] = line.split("|").map((s) => s.trim());
    const expected = expectedRaw || "none";
    console.log(`Question ${i + 1}/${lines.length} ...`);
    let r;
    try { r = await runAgent(question); }
    catch (e) { appendFileSync(out, `## ${i + 1}. ${question}\n\nERROR: ${e.message}\n\n---\n\n`, "utf8"); continue; }
    const used = r.toolsCalled.map((t) => t.name);
    const pass = expected === "none" ? used.length === 0 : used.includes(expected);
    if (pass) correct++;
    appendFileSync(
      out,
      `## ${i + 1}. ${question}\n\n` +
        `- expected tool: ${expected}\n- tools called: ${used.join(", ") || "none"} ${JSON.stringify(r.toolsCalled.map((t) => t.args))}\n` +
        `- tool choice correct: ${pass ? "YES" : "NO"}\n- time: ${r.seconds.toFixed(1)}s | speed: ${r.tokensPerSec.toFixed(2)} tokens/s\n\n` +
        `${r.answer}\n\n---\n\n`,
      "utf8"
    );
  }
  appendFileSync(out, `## Summary\n\nTool choice correct: ${correct}/${lines.length}\n`, "utf8");
  console.log(`Done. Tool choice correct: ${correct}/${lines.length}. Open agent-output.md`);
}

// ---------- interactive mode ----------
async function interactive() {
  console.log(`Local agent (model: ${MODEL}). Type /bye to exit.`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let history = [];
  while (true) {
    const q = (await rl.question("\nYou> ")).trim();
    if (!q) continue;
    if (q === "/bye") break;
    try {
      const r = await runAgent(q, history);
      if (r.toolsCalled.length) console.log(`[tools: ${r.toolsCalled.map((t) => t.name).join(", ")}]`);
      console.log(`\nAgent> ${r.answer}\n(${r.seconds.toFixed(1)}s, ${r.tokensPerSec.toFixed(2)} tokens/s)`);
      history = r.messages.filter((m) => m.role !== "system").slice(-10);
    } catch (e) { console.log("Error:", e.message); }
  }
  rl.close();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--file");
  if (i !== -1) await batch(process.argv[i + 1] ?? join(__dir, "..", "eval", "questions", "questions.txt"));
  else await interactive();
}
