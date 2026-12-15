// Standalone local AI Agent (Ollama + tool calling). No npm packages, no external APIs.
// Usage:
//   node agent.mjs                      -> interactive chat (English input recommended in PowerShell)
//   node agent.mjs --file questions.txt -> batch mode, writes agent-output.md (supports Arabic)
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { cleanDialect } from "./dialect/cleaner.mjs";
import { embedSingle, getDefaultEmbedKeepAlive } from "./rag/chunker.mjs";
import { loadPdfRagData, tokenizeBilingual } from "./pdf/store.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
export const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
export const MODEL = process.env.OLLAMA_MODEL ?? "qwen3.5:2b";
const MAX_STEPS = 5;
export const EMBED_MODEL = process.env.EMBED_MODEL ?? "bge-m3";
const MIN_SIM = Number(process.env.MIN_SIM ?? 0.45); // minimum cosine similarity to treat a passage as relevant (tune it, see console log)
const MIN_CITATION_SIM = Number(process.env.MIN_CITATION_SIM ?? 0.55); // minimum similarity to display a college book source citation
const TOP_K = 3;
// Speed knobs (fast mode). Defaults = values validated by eval/speed-bench.mjs.
const CHAT_KEEP_ALIVE = process.env.CHAT_KEEP_ALIVE ?? ""; // e.g. "30m"; "" = Ollama default (5m)
const FAST_TOP_K = Number(process.env.FAST_TOP_K ?? TOP_K);
const FAST_PASSAGE_CHARS = Number(process.env.FAST_PASSAGE_CHARS ?? 800);
const FAST_NUM_PREDICT = Number(process.env.FAST_NUM_PREDICT ?? 380);
const CHAT_SEED = process.env.CHAT_SEED ? Number(process.env.CHAT_SEED) : undefined; // for reproducible benchmarks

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
  return embedSingle(text, {
    ollamaUrl: OLLAMA_URL,
    model: EMBED_MODEL,
    keepAlive: getDefaultEmbedKeepAlive(),
    timeoutMs: 120000,
  });
}

function toAsciiDigits(str) {
  return String(str ?? "").replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
}

function extractRequestedPages(query) {
  const s = toAsciiDigits(query);
  const pages = new Set();
  const re = /(?:صفح(?:ة|ه)|ص\.?|سلايد|شريح(?:ة|ه)|page|pages|pg\.?|p\.?|slide)\s*#?\s*(\d{1,3})/giu;
  let m;
  while ((m = re.exec(s)) !== null) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 1) pages.add(n);
  }
  return [...pages];
}

const SUMMARY_INTENT_RE =
  /(لخص|تلخيص|ملخص|بيتكلم عن|عن إيه|عن ايه|محتوى الملف|محتوي الملف|اهم النقاط|أهم النقاط|summarize|summary|overview|main points|what is this (?:pdf|file|document|lecture) about)/i;

function searchPdfKeywords(docs, query, k = 3, passageChars = 800) {
  const q = [...new Set(tokenizeBilingual(query))];
  if (!q.length) return [];
  const scored = [];
  for (const doc of docs) {
    const { chunks, df, avgLen, meta } = doc;
    const N = chunks.length;
    const pageVisualMap = new Map((meta?.pages ?? []).map((p) => [p.page, Boolean(p.hasVisuals)]));
    for (const c of chunks) {
      let score = 0;
      for (const t of q) {
        const f = c._tf?.get(t);
        if (!f) continue;
        const idf = Math.log(1 + (N - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));
        score += idf * ((f * 2.2) / (f + 1.2 * (0.25 + 0.75 * ((c._tokens?.length ?? 1) / Math.max(avgLen, 1)))));
      }
      if (score > 0) {
        scored.push({
          book: c.book,
          page: c.page,
          text: c.text.slice(0, passageChars),
          score,
          docId: c.docId ?? meta?.id ?? null,
          source: c.source ?? "text",
          hasVisuals: pageVisualMap.get(c.page) ?? false,
        });
      }
    }
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, k);
}

// Returns { mode, best, hits:[{book,page,text,score,docId?,source?,hasVisuals?}], uploadedTitles, scope }. Never throws.
export async function retrieve(query, topK = TOP_K, optsOrChars = {}) {
  const opts = typeof optsOrChars === "number" ? { passageChars: optsOrChars } : (optsOrChars ?? {});
  const passageChars = Number.isFinite(opts.passageChars) ? opts.passageChars : 800;
  const rawDocIds = Array.isArray(opts.docIds) ? opts.docIds.filter((id) => typeof id === "string" && id.trim()) : [];
  const loadedPdfs = [];
  for (const id of rawDocIds.slice(0, 5)) {
    try {
      const data = await loadPdfRagData(id);
      if (data?.chunks?.length) loadedPdfs.push(data);
    } catch {
      // ignore missing or deleted docId
    }
  }

  const hasUploaded = loadedPdfs.length > 0;
  const scope =
    opts.scope === "both" || opts.scope === "uploaded" || opts.scope === "college"
      ? opts.scope
      : hasUploaded
        ? "uploaded"
        : "college";
  const includeUploaded = hasUploaded && (scope === "uploaded" || scope === "both");
  const includeCollege = scope === "college" || scope === "both" || !includeUploaded;
  const uploadedTitles = includeUploaded ? loadedPdfs.map((d) => d.meta?.title || d.meta?.filename || "PDF") : [];

  // 1. Direct page-number lookup when the user asks explicitly about a page/slide of an uploaded PDF.
  if (includeUploaded) {
    const reqPages = extractRequestedPages(query);
    if (reqPages.length) {
      const pageHits = [];
      for (const doc of loadedPdfs) {
        const pageMap = new Map((doc.meta?.pages ?? []).map((p) => [p.page, p]));
        for (const pNum of reqPages) {
          const matching = doc.chunks.filter((c) => c.page === pNum);
          const pageInfo = pageMap.get(pNum);
          for (const c of matching.slice(0, 3)) {
            pageHits.push({
              book: c.book,
              page: c.page,
              text: c.text.slice(0, passageChars),
              score: 0.99,
              docId: c.docId ?? doc.meta?.id ?? null,
              source: c.source ?? "text",
              hasVisuals: Boolean(pageInfo?.hasVisuals),
            });
          }
          // If the page has a cached diagram explanation that wasn't indexed as a chunk, include it too.
          if (
            pageInfo?.diagramExplanation?.text &&
            !matching.some((c) => c.source === "diagram")
          ) {
            pageHits.push({
              book: doc.meta?.title || "PDF",
              page: pNum,
              text: `[شرح الرسمة — صفحة ${pNum}]\n${pageInfo.diagramExplanation.text}`.slice(0, passageChars),
              score: 0.98,
              docId: doc.meta?.id ?? null,
              source: "diagram",
              hasVisuals: true,
            });
          }
        }
      }
      if (pageHits.length) {
        return {
          mode: "page",
          best: 0.99,
          hits: pageHits.slice(0, Math.max(topK, 4)),
          uploadedTitles,
          scope,
        };
      }
    }
  }

  let collegeChunks = [];
  let collegeEmb = false;
  if (includeCollege) {
    try {
      collegeChunks = loadCollege().chunks;
      collegeEmb = loadEmbeddings();
    } catch {
      collegeChunks = [];
      collegeEmb = false;
    }
  }

  const anyVectors =
    (includeCollege && Boolean(collegeEmb)) ||
    (includeUploaded && loadedPdfs.some((d) => Boolean(d.vecs)));

  const minSim = scope === "uploaded" ? Math.min(MIN_SIM, 0.38) : MIN_SIM;

  if (anyVectors) {
    try {
      const q = await embedQuery(query);
      const scored = [];

      if (includeUploaded) {
        for (const doc of loadedPdfs) {
          if (!doc.vecs || !doc.dim || doc.dim !== q.length) continue;
          const { chunks, vecs, dim, meta } = doc;
          const pageMap = new Map((meta?.pages ?? []).map((p) => [p.page, p]));
          for (let i = 0; i < chunks.length; i++) {
            let dot = 0;
            const o = i * dim;
            for (let d = 0; d < dim; d++) dot += vecs[o + d] * q[d];
            const c = chunks[i];
            const pInfo = pageMap.get(c.page);
            scored.push({
              book: c.book,
              page: c.page,
              text: c.text.slice(0, passageChars),
              score: dot,
              docId: c.docId ?? meta?.id ?? null,
              source: c.source ?? "text",
              hasVisuals: Boolean(pInfo?.hasVisuals),
            });
          }
        }
      }

      if (includeCollege && collegeEmb && collegeEmb.dim === q.length) {
        const { vecs, dim } = collegeEmb;
        for (let i = 0; i < collegeChunks.length; i++) {
          let dot = 0;
          const o = i * dim;
          for (let d = 0; d < dim; d++) dot += vecs[o + d] * q[d];
          const c = collegeChunks[i];
          scored.push({
            book: c.book,
            page: c.page,
            text: c.text.slice(0, passageChars),
            score: dot,
            docId: null,
            source: "college",
            hasVisuals: false,
          });
        }
      }

      scored.sort((a, b) => b.score - a.score);
      const best = scored[0]?.score ?? 0;
      const hits = [];
      const perPage = new Map();
      for (const item of scored.slice(0, Math.max(15, topK * 4))) {
        if (item.score < minSim) break;
        const key = `${item.docId ?? "college"}|${item.book}#${item.page}`;
        if ((perPage.get(key) ?? 0) >= 2) continue;
        perPage.set(key, (perPage.get(key) ?? 0) + 1);
        hits.push(item);
        if (hits.length >= topK) break;
      }

      // Overview/summary fallback when user explicitly scoped to uploaded PDF(s).
      if (!hits.length && scope === "uploaded" && SUMMARY_INTENT_RE.test(query)) {
        const fallback = [];
        for (const doc of loadedPdfs) {
          const pageMap = new Map((doc.meta?.pages ?? []).map((p) => [p.page, p]));
          const seenPages = new Set();
          for (const c of doc.chunks) {
            if (seenPages.has(c.page)) continue;
            seenPages.add(c.page);
            fallback.push({
              book: c.book,
              page: c.page,
              text: c.text.slice(0, passageChars),
              score: Math.max(best, 0.55),
              docId: c.docId ?? doc.meta?.id ?? null,
              source: c.source ?? "text",
              hasVisuals: Boolean(pageMap.get(c.page)?.hasVisuals),
            });
            if (fallback.length >= topK) break;
          }
          if (fallback.length >= topK) break;
        }
        if (fallback.length) {
          return { mode: "overview", best: fallback[0].score, hits: fallback, uploadedTitles, scope };
        }
      }

      return { mode: "semantic", best, hits, uploadedTitles, scope };
    } catch (e) {
      console.log(`[rag] embedding failed (${e.message}) -> keyword fallback`);
    }
  }

  const kwHits = [];
  if (includeUploaded) {
    kwHits.push(...searchPdfKeywords(loadedPdfs, query, topK, passageChars));
  }
  if (includeCollege) {
    try {
      kwHits.push(
        ...searchCollege(query, topK).map(({ c, score }) => ({
          book: c.book,
          page: c.page,
          text: c.text.slice(0, passageChars),
          score,
          docId: null,
          source: "college",
          hasVisuals: false,
        }))
      );
    } catch {
      // college index missing
    }
  }
  kwHits.sort((a, b) => b.score - a.score);
  const sliced = kwHits.slice(0, topK);
  return { mode: "keyword", best: sliced[0]?.score ?? 0, hits: sliced, uploadedTitles, scope };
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

function buildSystemPrompt(mode = "fast", ctx = {}) {
  const styleRule = mode === "deep"
    ? "اكتب إجابة دقيقة ومفصلة ومنظمة في نقاط مع أمثلة ومقارنات واضحة مستندة إلى المقاطع."
    : "اكتب إجابة قصيرة ومباشرة ومركزة.";
  if (ctx.uploadedTitles?.length) {
    const scopeLabel = ctx.scope === "both"
      ? `الملفات المرفوعة (${ctx.uploadedTitles.join("، ")}) وكتب الكلية المقررة`
      : `ملفات الطالب المرفوعة (${ctx.uploadedTitles.join("، ")})`;
    return `أنت مساعد دراسي ذكي متخصص في شرح المحاضرات والملفات الدراسية من ${scopeLabel} فقط.
قواعد:
1. ${styleRule}
2. المقاطع ذات الصلة تُضاف تلقائياً في رسالة المستخدم تحت عنوان "مقاطع من المراجع المتاحة". لا تؤلف معلومات من خارجها ولا تستدعِ أي أدوات.
3. إذا ظهرت المقاطع فأجب منها فقط، ولا تكتب اسم الملف أو رقم الصفحة ولا تنسخ قائمة المقاطع لأن النظام يضيف المصدر تلقائياً. وإذا لم تجب المقاطع عن السؤال قل: "غير موجودة في الملفات والمواد المتاحة عندي".
4. أجب بنفس لغة ولهجة السؤال: لو السؤال بالعامية المصرية رد بالعامية المصرية، لو بالفصحى رد بالفصحى، لو بالإنجليزي رد بالإنجليزي. وأبقِ المصطلحات التقنية بالإنجليزية دائماً. لو الطالب طلب مثال لازم تديله مثال.
5. إذا لم تظهر مقاطع وكان السؤال علمياً أو عاماً فقل: "غير موجودة في الملفات والمواد المتاحة عندي". أما التحية والكلام العادي فرد عليه بشكل طبيعي وودود.`;
  }
  return `أنت مساعد دراسي ذكي متخصص في شرح مواد الكلية من الكتب المقررة فقط (Problem Solving، Data Science، Internet of Things، CS433).
قواعد:
1. ${styleRule}
2. مقاطع الكتب ذات الصلة تُضاف تلقائياً في رسالة المستخدم تحت عنوان "مقاطع من كتب الكلية". لا تؤلف معلومات من خارجها ولا تستدعِ أي أدوات.
3. إذا ظهرت المقاطع فأجب منها فقط، ولا تكتب اسم الكتاب أو رقم الصفحة ولا تنسخ قائمة المقاطع لأن النظام يضيف المصدر تلقائياً. وإذا لم تجب المقاطع عن السؤال قل: "غير موجودة في مواد الكلية المتاحة عندي".
4. أجب بنفس لغة ولهجة السؤال: لو السؤال بالعامية المصرية رد بالعامية المصرية، لو بالفصحى رد بالفصحى، لو بالإنجليزي رد بالإنجليزي. وأبقِ المصطلحات التقنية بالإنجليزية دائماً. لو الطالب طلب مثال لازم تديله مثال.
5. إذا لم تظهر مقاطع وكان السؤال علمياً أو عاماً فقل: "غير موجودة في مواد الكلية المتاحة عندي". أما التحية والكلام العادي فرد عليه بشكل طبيعي وودود.`;
}

// ---------- Ollama calls ----------
async function chatOnce(messages, model = MODEL, signal, toolList = [], options = {}) {
  const payload = { model, messages, stream: false, think: false };
  if (CHAT_KEEP_ALIVE) payload.keep_alive = CHAT_KEEP_ALIVE;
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
  if (CHAT_KEEP_ALIVE) payload.keep_alive = CHAT_KEEP_ALIVE;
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
    stats: last,
  };
}


// Small talk / greetings stay local even when nothing matched in the books.
const GREET = /^\s*(hi|hello|hey|thanks|thank you|ok|اهلا|أهلا|مرحبا|هاي|السلام عليكم|صباح|مساء|شكرا|شكراً|تمام|اوكي)/i;
function isGreeting(text) {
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

// "📚 المصدر: Book — صفحات 33، 34" : every book appears once, with its pages sorted.
function formatSources(hits) {
  const byBook = new Map();
  for (const h of hits) {
    if (!byBook.has(h.book)) byBook.set(h.book, new Set());
    byBook.get(h.book).add(h.page);
  }
  const parts = [...byBook].map(([book, pages]) => {
    const list = [...pages].sort((a, b) => Number(a) - Number(b));
    return `${book} — ${list.length > 1 ? "صفحات" : "صفحة"} ${list.join("، ")}`;
  });
  return `📚 المصدر: ${parts.join(" · ")}`;
}
const stripSources = (text) => String(text ?? "").replace(/\n*📚\s*المصدر:[^\n]*\s*$/u, "").trimEnd();

// ---------- the agent loop ----------
// opts: { model, mode ("fast"|"deep"), stream, signal, onEvent }  (all optional)
// events: {type:"token",text} {type:"reset"} {type:"tool",name,args,result,ok}
export async function runAgent(userText, history = [], opts = {}) {
  // never chat with an embedding model (it shows up in the model list once pulled)
  const model = opts.model && !/bge|embed|nomic|minilm/i.test(opts.model) ? opts.model : MODEL;
  const mode = opts.mode === "deep" ? "deep" : "fast";
  const topK = mode === "deep" ? 5 : FAST_TOP_K;
  const passageChars = mode === "deep" ? 800 : FAST_PASSAGE_CHARS;
  const emit = opts.onEvent ?? (() => {});
  const lang = detectReplyLang(userText);
  const askExample = wantsExample(userText);
  const cleanedText = cleanDialect(userText);
  const userMsg = { role: "user", content: cleanedText };
  // drop old source footers from history: they waste prompt tokens and the model starts copying them
  history = history.map((m) => (m.role === "assistant" ? { ...m, content: stripSources(m.content) } : m));
  const messages = [{ role: "system", content: buildSystemPrompt(mode) }, ...history, userMsg];
  const cleanHistory = () => { userMsg.content = userText; }; // keep the original message (and drop passages) in chat history
  const toolsCalled = [];
  const started = Date.now();

  // Forced retrieval: search uploaded PDFs and/or college books BEFORE the model answers (small models skip tools).
  // The question is searched on its own. Only when it finds nothing AND looks like a short follow-up
  // ("explain more", "وضح اكتر") do we retry with the previous question added.
  const prevUser = [...history].reverse().find((m) => m.role === "user")?.content ?? "";
  const FOLLOW = /(اكتر|أكثر|وضح|اشرح|فسر|كمل|كمّل|مثال|بسط|بسّط|تاني|more|explain|example|elaborate|again|simpler|continue)/i;
  const retrieveOpts = { passageChars, docIds: opts.docIds, scope: opts.scope };
  let searchQ = userText;
  let hits = [];
  let bestSim = 0;
  let retrieveMode = "semantic";
  let uploadedTitles = [];
  let activeScope = "college";
  try {
    let r = await retrieve(userText, topK, retrieveOpts);
    if (!r.hits.length && prevUser && userText.length < 40 && FOLLOW.test(userText)) {
      const r2 = await retrieve(`${prevUser} ${userText}`, topK, retrieveOpts);
      if (r2.hits.length) { r = r2; searchQ = `${prevUser} ${userText}`; }
    }
    hits = r.hits;
    bestSim = r.best ?? 0;
    retrieveMode = r.mode ?? "semantic";
    uploadedTitles = r.uploadedTitles ?? [];
    activeScope = r.scope ?? "college";
    console.log(`[rag] scope=${activeScope} search=${retrieveMode} mode=${mode} lang=${lang} example=${askExample} best=${bestSim.toFixed(3)} hits=${hits.length}` + (hits[0] ? ` top="${hits[0].book} p.${hits[0].page}"` : ""));
  } catch (e) { console.log(`[rag] search failed: ${e.message}`); }

  if (uploadedTitles.length) {
    messages[0].content = buildSystemPrompt(mode, { uploadedTitles, scope: activeScope });
  }

  // The language/example instructions go LAST in the user message: small models follow the final instruction best.
  // The model sees the MSA-cleaned question, so the dialect must be stated explicitly.
  const tailRules = [langInstruction(lang), ...(askExample ? [exampleInstruction(lang)] : [])].join("\n");
  const hasUploadedHits = hits.some((h) => Boolean(h.docId));
  const hasCollegeHits = hits.some((h) => !h.docId);
  const ragToolName = hasUploadedHits && hasCollegeHits
    ? "search_docs"
    : hasUploadedHits
      ? "search_pdf"
      : "search_college";

  if (hits.length && !isGreeting(userText)) {
    const block = hits.map((h, i) => `[${i + 1}] (${h.book}, page ${h.page})\n${h.text}`).join("\n\n");
    const modeInstruction = mode === "deep"
      ? "أجب من المقاطع بتفصيل دقيق ومنظم مع الأمثلة المتاحة، ولا تكتب اسم الكتاب أو الملف أو الصفحة ولا تنسخ قائمة المقاطع (النظام يضيف المصدر)."
      : "أجب من المقاطع بإيجاز ووضوح، ولا تكتب اسم الكتاب أو الملف أو الصفحة ولا تنسخ قائمة المقاطع (النظام يضيف المصدر).";
    const sectionHeader = uploadedTitles.length ? "--- مقاطع من المراجع المتاحة ---" : "--- مقاطع من كتب الكلية ---";
    userMsg.content = `${cleanedText}\n\n${sectionHeader}\n${block}\n--- نهاية المقاطع ---\n${modeInstruction}\n${tailRules}`;
    const result = {
      results: hits.map((h) => ({
        book: h.book,
        page: h.page,
        text: h.text,
        ...(h.docId ? { docId: h.docId, source: h.source, hasVisuals: Boolean(h.hasVisuals) } : {}),
      })),
    };
    toolsCalled.push({ name: ragToolName, args: { query: searchQ, mode, scope: activeScope }, ok: true });
    emit({ type: "tool", name: ragToolName, args: { query: searchQ }, result, ok: true });
  } else if (lang !== "en") {
    userMsg.content = `${cleanedText}\n\n(${langInstruction(lang)})`;
  }
  // Forced retrieval already handles college books & uploaded PDFs; do not expose extra tools so small models never hallucinate tool calls.
  const activeTools = [];
  const ollamaOpts0 = mode === "fast" ? { temperature: 0.2, num_predict: FAST_NUM_PREDICT } : { temperature: 0.3, num_predict: 900 };
  const ollamaOpts = CHAT_SEED === undefined ? ollamaOpts0 : { ...ollamaOpts0, seed: CHAT_SEED };
  let lastStats = {};
  let evalCount = 0;
  let evalNs = 0;

  for (let step = 0; step < MAX_STEPS; step++) {
    const data = opts.stream
      ? await chatStream(messages, model, (t) => emit({ type: "token", text: t }), opts.signal, activeTools, ollamaOpts)
      : await chatOnce(messages, model, opts.signal, activeTools, ollamaOpts);
    evalCount += data.eval_count ?? 0;
    evalNs += data.eval_duration ?? 0;
    lastStats = data.stats ?? data;
    const msg = data.message;
    messages.push(msg);

    if (!msg.tool_calls?.length) {
      cleanHistory();
      let answer = msg.content ?? "";
      const ragToolCalled = toolsCalled.some((t) => t.name === "search_college" || t.name === "search_pdf" || t.name === "search_docs");
      const citationMinSim =
        hasUploadedHits || retrieveMode === "page" || retrieveMode === "overview"
          ? Math.min(MIN_CITATION_SIM, 0.38)
          : MIN_CITATION_SIM;
      if (ragToolCalled && bestSim >= citationMinSim && hits.length && answer.trim() && !/غير موجودة|not (available|found)/i.test(answer)) {
        answer = stripSources(answer); // in case the model wrote its own source line
        const footer = `\n\n${formatSources(hits)}`;
        answer += footer;
        emit({ type: "token", text: footer });
      }
      return {
        answer,
        toolsCalled,
        seconds: (Date.now() - started) / 1000,
        tokensPerSec: evalNs ? evalCount / (evalNs / 1e9) : 0,
        stats: { load_s: (lastStats.load_duration ?? 0) / 1e9, prompt_tokens: lastStats.prompt_eval_count ?? 0, prompt_s: (lastStats.prompt_eval_duration ?? 0) / 1e9, gen_tokens: lastStats.eval_count ?? 0, gen_s: (lastStats.eval_duration ?? 0) / 1e9, done_reason: lastStats.done_reason },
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
