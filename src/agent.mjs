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
// Optional online fallback for questions OUTSIDE the college books. Off unless GEMINI_API_KEY is set.
const GEMINI_API_KEY = process.env.GEMINI_API_KEY ?? "";
const GEMINI_MODEL = process.env.GEMINI_MODEL ?? "gemini-3.5-flash";
const GEMINI_URL = process.env.GEMINI_URL ?? "https://generativelanguage.googleapis.com/v1beta";
export const geminiEnabled = Boolean(GEMINI_API_KEY);
const GEMINI_MARK = "🌐 المصدر: Gemini";
const GEMINI_FOOTER = `\n\n${GEMINI_MARK} (خارج مواد الكلية)`;

// ---------- data used by the tools ----------
const students = JSON.parse(readFileSync(join(__dir, "..", "data", "data.json"), "utf8")).students ?? [];
const rawLecture = readFileSync(join(__dir, "..", "data", "lecture.txt"), "utf8").trim();
const lectureSections = rawLecture
  ? rawLecture
      .split(/^## /m)
      .filter(Boolean)
      .map((s) => {
        const [title, ...body] = s.split("\n");
        return { title: title.trim(), text: body.join("\n").trim() };
      })
  : [];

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
async function retrieve(query) {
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
      for (const { c, score } of scored.slice(0, 12)) {
        if (score < MIN_SIM) break;
        const key = `${c.book}#${c.page}`;
        if ((perPage.get(key) ?? 0) >= 2) continue; // avoid 3 overlapping chunks from one page
        perPage.set(key, (perPage.get(key) ?? 0) + 1);
        hits.push({ book: c.book, page: c.page, text: c.text.slice(0, 800), score });
        if (hits.length >= TOP_K) break;
      }
      return { mode: "semantic", best, hits };
    } catch (e) {
      console.log(`[college] embedding failed (${e.message}) -> keyword fallback`);
    }
  }
  const kw = searchCollege(query, TOP_K).map(({ c, score }) => ({ book: c.book, page: c.page, text: c.text.slice(0, 800), score }));
  return { mode: "keyword", best: kw[0]?.score ?? 0, hits: kw };
}

function findStudent(name = "") {
  const n = String(name).trim();
  if (!n || !students.length) return null;
  return students.find((s) => s.name === n || s.name.includes(n) || n.includes(s.name));
}

// ---------- tools (functions the agent can call) ----------
const toolImpl = {
  get_student_results({ student_name }) {
    if (!students.length) return { error: "لم يتم إضافة بيانات للطلاب بعد (لا توجد بيانات متاحة حالياً)" };
    const s = findStudent(student_name);
    if (!s) return { error: `Student not found: ${student_name}`, available: students.map((x) => x.name) };
    return { student: s.name, results: s.results };
  },
  find_weak_topics({ student_name, threshold = 60 }) {
    if (!students.length) return { error: "لم يتم إضافة بيانات للطلاب بعد (لا توجد بيانات متاحة حالياً)" };
    const s = findStudent(student_name);
    if (!s) return { error: `Student not found: ${student_name}`, available: students.map((x) => x.name) };
    const weak = s.results.filter((r) => r.score < threshold).map((r) => ({ topic: r.topic, score: r.score }));
    return { student: s.name, threshold, weak_topics: weak };
  },
  search_college({ query }) {
    let hits;
    try { hits = searchCollege(query); }
    catch { return { error: "College index not found. Run: node ingest.mjs" }; }
    if (!hits.length) return { error: `Nothing found for: ${query}. Try different English keywords.` };
    return { results: hits.map(({ c }) => ({ book: c.book, page: c.page, text: c.text.slice(0, 700) })) };
  },
  get_lecture_text({ topic }) {
    if (!lectureSections.length) return { error: "لم يتم إضافة نص المحاضرة بعد (لا توجد محاضرات متاحة حالياً)" };
    const t = String(topic ?? "");
    const sec = lectureSections.find((x) => x.title.includes(t) || t.includes(x.title));
    if (!sec) return { error: `Topic not found: ${t}`, available: lectureSections.map((x) => x.title) };
    return { topic: sec.title, text: sec.text };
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
  {
    type: "function",
    function: {
      name: "get_student_results",
      description: "Get all exam results (topic and score out of 100) for one student.",
      parameters: {
        type: "object",
        properties: { student_name: { type: "string", description: "Student first name" } },
        required: ["student_name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find_weak_topics",
      description: "Find the topics where a student scored below the threshold (default 60).",
      parameters: {
        type: "object",
        properties: {
          student_name: { type: "string", description: "Student first name" },
          threshold: { type: "number", description: "Score below which a topic is weak" },
        },
        required: ["student_name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_lecture_text",
      description: "Get the lecture text for a topic. Use it to explain a lesson or to write quiz questions from the lecture.",
      parameters: {
        type: "object",
        properties: { topic: { type: "string", description: "Topic title, e.g. photosynthesis" } },
        required: ["topic"],
      },
    },
  },
];

const SYSTEM_PROMPT = `أنت مساعد تعليمي ودود للطلاب. اكتب بعربية فصحى مبسطة وبإجابات قصيرة ومركزة.
قواعد:
1. إذا ذُكر اسم طالب فاستخدم أداة نتائج الطالب أو أداة نقاط الضعف فوراً بالاسم الأول فقط، ولا تطلب اسماً كاملاً.
2. لأي طلب شرح أو أسئلة اختبار من المحاضرة، استدعِ أداة get_lecture_text أولاً، ثم اكتب الشرح أو الأسئلة من نصها فقط.
3. إذا طُلب سؤال عن طالب أو محاضرة فاستخدم الأداة المناسبة للتأكد من وجود البيانات، وإذا رجّعت الأداة عدم وجود بيانات فأخبر المستخدم بذلك بوضوح.
4. لو الأداة رجّعت خطأ، قل ذلك بصراحة، ولا تؤلف معلومات.
5. كتب الكلية (Problem Solving، Data Science، Internet of Things، CS433) تُضاف تلقائياً في آخر رسالة الطالب تحت عنوان "مقاطع من كتب الكلية" عندما يكون السؤال متعلقاً بها. لا تستدعِ أداة بحث بنفسك.
6. إذا ظهرت المقاطع فأجب منها فقط، ولا تضف معلومات من خارجها، ولا تكتب اسم الكتاب أو رقم الصفحة لأن النظام يضيفها تلقائياً. وإذا لم تجب المقاطع عن السؤال قل: "غير موجودة في مواد الكلية المتاحة عندي".
7. أجب بنفس لغة ولهجة سؤال الطالب: لو السؤال بالعامية المصرية رد بالعامية المصرية، لو بالفصحى رد بالفصحى، لو بالإنجليزي رد بالإنجليزي، وأبقِ المصطلحات التقنية بالإنجليزية دائماً.
8. إذا لم تظهر مقاطع، وكان السؤال علمياً أو عاماً وليس عن طالب أو المحاضرة، فقل: "غير موجودة في مواد الكلية المتاحة عندي". أما التحية والكلام العادي فرد عليه بشكل طبيعي.`;

// ---------- Ollama calls ----------
async function chatOnce(messages, model = MODEL, signal, toolList = tools) {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, tools: toolList, stream: false, think: false }),
    signal,
  });
  if (!res.ok) throw new Error(`Ollama error ${res.status}: ${await res.text()}`);
  return res.json();
}

// Streaming version: calls onToken for every piece of text as it is generated.
async function chatStream(messages, model, onToken, signal, toolList = tools) {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, tools: toolList, stream: true, think: false }),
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


// ---------- Gemini fallback (only for questions outside the college books) ----------
// Sends ONLY the current question (plus the previous question/answer if that answer also came from Gemini).
// Student data, lecture text and book passages are never sent.
async function askGemini(contents, signal) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 60000);
  signal?.addEventListener("abort", () => ctl.abort());
  try {
    const res = await fetch(`${GEMINI_URL}/models/${GEMINI_MODEL}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: "You are a helpful assistant for university students. Answer in the same language as the question (Arabic or English), clearly and in under 150 words. Keep technical terms in English." }] },
        contents,
        generationConfig: { maxOutputTokens: 800 },
      }),
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error(`Gemini error ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    const text = (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("").trim();
    if (!text) throw new Error("Gemini returned an empty answer");
    return text;
  } finally { clearTimeout(timer); }
}

// Questions about students, lectures, or small talk stay local even when nothing matched in the books.
const GREET = /^\s*(hi|hello|hey|thanks|thank you|ok|اهلا|أهلا|مرحبا|هاي|السلام عليكم|صباح|مساء|شكرا|شكراً|تمام|اوكي)/i;
const LOCAL_WORDS = /(نتيج|نتايج|درجات|ضعف|اضعف|أضعف|اختبار|امتحان|محاضر|result|score|weak|lecture|quiz|mcq)/i;
function isLocalIntent(text) {
  if (students.some((s) => text.includes(s.name))) return true;
  if (lectureSections.some((l) => text.includes(l.title))) return true;
  if (LOCAL_WORDS.test(text)) return true;
  return text.length <= 25 && GREET.test(text);
}

// ---------- reply language / example detection (run on the ORIGINAL text, not the MSA-cleaned one) ----------
const EGY_MARKERS = /(?<![\p{Script=Arabic}])(?:[وف]?(?:ايه|إيه|ازاي|إزاي|ازاى|إزاى|عايز|عايزة|عايزه|عايزك|عاوز|عاوزة|ده|دي|دول|كده|كدا|ليه|فين|امتى|إمتى|بتاع|بتاعة|بتوع|مش|مفيش|محدش|يعني|اوي|أوي|خالص|برضه|برضو|بقى|بقالي|طب|ماشي|علشان|عشان|اديني|إديني|ادّيني|تديني|هاتلي|اشرحلي|تشرحلي|وضحلي|فهمني|لخصلي|قولي|قولّي|بسطلي|تقترحلي|حاجة|حاجات|ياريت|اللي|احنا|إحنا|إنت|إنتي|بيعمل|بيشتغل|هيجي|هتيجي|ينفع|لسه|لسة|دلوقتي|دلوقت|كام|انهي|أنهي|ليك|ليكي|لأ|اتلخبطت|التانية|التاني|تاني|شوية|كويس|باشا)|م[اأ]?\p{Script=Arabic}{2,}(?:تش|يش))(?![\p{Script=Arabic}])|^\s*هو\s/u;
export function detectReplyLang(text) {
  const s = String(text ?? "");
  const ar = (s.match(/\p{Script=Arabic}/gu) ?? []).length;
  const lat = (s.match(/[A-Za-z]/g) ?? []).length;
  if (!ar || ar < lat * 0.3) return "en";
  return EGY_MARKERS.test(s) ? "egy" : "ar";
}
const EXAMPLE_RE = /(مثال|امثلة|أمثلة|أمثله|امثله|مثل\s?ايه|زي\s?ايه|example|examples|e\.g\.|for instance|show me how)/i;
export function wantsExample(text) {
  return EXAMPLE_RE.test(String(text ?? ""));
}
function langInstruction(lang) {
  if (lang === "egy")
    return "ردّ باللهجة المصرية العامية زي ما الطالب بيتكلم (استخدم كلمات زي: ده، دي، يعني، عشان، إزاي، كده، بيعمل، مش). متكتبش بالفصحى ومتردش بالإنجليزي. سيب المصطلحات التقنية بالإنجليزي زي ما هي (مثلاً overfitting، training data، model).";
  if (lang === "ar")
    return "أجب باللغة العربية الفصحى، وأبقِ المصطلحات التقنية بالإنجليزية.";
  return "Answer in English.";
}
function exampleInstruction(lang) {
  if (lang === "en")
    return "The student asked for an example: you MUST include a section titled **Example:** with one concrete example (use the passages' example if there is one, otherwise a short, simple example of the same idea).";
  if (lang === "egy")
    return "الطالب طالب مثال: لازم تكتب جزء عنوانه **مثال:** فيه مثال واحد واضح (لو المقاطع فيها مثال استخدمه، لو مفيش اعمل مثال بسيط يوضح نفس الفكرة).";
  return "طلب الطالب مثالاً: يجب أن تكتب فقرة بعنوان **مثال:** فيها مثال واحد واضح (من المقاطع إن وجد، وإلا مثال بسيط يوضح الفكرة نفسها).";
}

// ---------- the agent loop ----------
// opts: { model, stream, signal, onEvent }  (all optional)
// events: {type:"token",text} {type:"reset"} {type:"tool",name,args,result,ok}
export async function runAgent(userText, history = [], opts = {}) {
  // never chat with an embedding model (it shows up in the model list once pulled)
  const model = opts.model && !/bge|embed|nomic|minilm/i.test(opts.model) ? opts.model : MODEL;
  const emit = opts.onEvent ?? (() => {});
  const lang = detectReplyLang(userText);
  const askExample = wantsExample(userText);
  const cleanedText = cleanDialect(userText);
  const userMsg = { role: "user", content: cleanedText };
  const messages = [{ role: "system", content: SYSTEM_PROMPT }, ...history, userMsg];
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
    let r = await retrieve(userText);
    if (!r.hits.length && prevUser && userText.length < 40 && FOLLOW.test(userText)) {
      const r2 = await retrieve(`${prevUser} ${userText}`);
      if (r2.hits.length) { r = r2; searchQ = `${prevUser} ${userText}`; }
    }
    hits = r.hits;
    bestSim = r.best ?? 0;
    console.log(`[college] mode=${r.mode} best=${bestSim.toFixed(3)} hits=${hits.length}` + (hits[0] ? ` top="${hits[0].book} p.${hits[0].page}"` : ""));
  } catch (e) { console.log(`[college] search failed: ${e.message}`); }
  // Outside the college books? (nothing matched, not about students/lectures, not a follow-up to a local answer)
  const prevAssistant = [...history].reverse().find((m) => m.role === "assistant")?.content ?? "";
  const prevWasGemini = prevAssistant.includes(GEMINI_MARK);
  const looksFollowUp = userText.length < 40 && FOLLOW.test(userText);
  if (!hits.length && geminiEnabled && (!looksFollowUp || prevWasGemini) && !isLocalIntent(userText)) {
    const contents = [];
    if (prevWasGemini && prevUser) {
      contents.push({ role: "user", parts: [{ text: prevUser }] });
      contents.push({ role: "model", parts: [{ text: prevAssistant.split("\n\n" + GEMINI_MARK)[0] }] });
    }
    contents.push({ role: "user", parts: [{ text: userText }] });
    try {
      const text = await askGemini(contents, opts.signal);
      const answer = text + GEMINI_FOOTER;
      toolsCalled.push({ name: "gemini_fallback", args: { question: userText }, ok: true });
      emit({ type: "tool", name: "gemini_fallback", args: { question: userText }, result: { model: GEMINI_MODEL, reason: "no matching passages in the college books" }, ok: true });
      emit({ type: "token", text: answer });
      messages.push({ role: "assistant", content: answer });
      return { answer, toolsCalled, seconds: (Date.now() - started) / 1000, tokensPerSec: 0, messages: messages.slice(1) };
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      console.log(`[gemini] failed: ${e.message} -> answering locally`);
      emit({ type: "tool", name: "gemini_fallback", args: { question: userText }, result: { error: e.message }, ok: false });
    }
  }
  const tailRules = [langInstruction(lang), ...(askExample ? [exampleInstruction(lang)] : [])].join("\n");
  const isLocal = isLocalIntent(userText);
  if (hits.length && !isLocal) {
    const block = hits.map((h, i) => `[${i + 1}] (${h.book}, page ${h.page})\n${h.text}`).join("\n\n");
    userMsg.content = `${cleanedText}\n\n--- مقاطع من كتب الكلية ---\n${block}\n--- نهاية المقاطع ---\nأجب من المقاطع فقط، ولا تكتب اسم الكتاب أو الصفحة (يضيفها النظام).\n${tailRules}`;
    const result = { results: hits.map((h) => ({ book: h.book, page: h.page, text: h.text })) };
    toolsCalled.push({ name: "search_college", args: { query: searchQ }, ok: true });
    emit({ type: "tool", name: "search_college", args: { query: searchQ }, result, ok: true });
  } else if (lang !== "en") {
    userMsg.content = `${cleanedText}\n\n(${langInstruction(lang)})`;
  }
  const activeTools = tools.filter((t) => t.function.name !== "search_college");
  const cleanHistory = () => { userMsg.content = userText; }; // keep the big passages out of the chat history
  let evalCount = 0;
  let evalNs = 0;

  for (let step = 0; step < MAX_STEPS; step++) {
    const data = opts.stream
      ? await chatStream(messages, model, (t) => emit({ type: "token", text: t }), opts.signal, activeTools)
      : await chatOnce(messages, model, opts.signal, activeTools);
    evalCount += data.eval_count ?? 0;
    evalNs += data.eval_duration ?? 0;
    const msg = data.message;
    messages.push(msg);

    if (!msg.tool_calls?.length) {
      cleanHistory();
      let answer = msg.content ?? "";
      const collegeToolCalled = toolsCalled.some((t) => t.name === "search_college");
      const localDataToolCalled = toolsCalled.some((t) => ["get_student_results", "find_weak_topics", "get_lecture_text"].includes(t.name));
      if (collegeToolCalled && !localDataToolCalled && bestSim >= MIN_CITATION_SIM && hits.length && answer.trim() && !/غير موجودة|not (available|found)/i.test(answer)) {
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
