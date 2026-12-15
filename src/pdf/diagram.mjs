// On-demand single-page PDF diagram explanation using a local Ollama vision model (default: qwen3.5:2b).
// Never called automatically during upload; enforces single-model RAM discipline for 8GB CPU-only hosts.

import os from "node:os";
import {
  EMBED_MODEL,
  OLLAMA_URL,
  embedSingle,
  getDefaultEmbedKeepAlive,
  isLowRamHost,
} from "../rag/chunker.mjs";
import { DEFAULT_VISION_MODEL, unloadOllama } from "../vision/vision.mjs";
import { PDF_DIAGRAM_MAX_DIM, renderPdfFilePageToPng } from "./extract.mjs";
import {
  getPdfDocument,
  getPdfSourcePath,
  loadPdfRagData,
  saveDiagramExplanation,
} from "./store.mjs";

export const DIAGRAM_VISION_MODEL =
  process.env.DIAGRAM_VISION_MODEL ?? DEFAULT_VISION_MODEL;
const DIAGRAM_NUM_CTX = Number(process.env.DIAGRAM_NUM_CTX ?? 2048);
const DIAGRAM_NUM_PREDICT = Number(process.env.DIAGRAM_NUM_PREDICT ?? 500);
const DIAGRAM_TIMEOUT_MS = Number(process.env.DIAGRAM_TIMEOUT_MS ?? 300_000);
const FREE_RAM_THRESHOLD_BYTES = 1600 * 1024 * 1024;

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw Object.assign(new Error("تم إلغاء شرح الرسمة."), { name: "AbortError" });
  }
}

function combineSignals(signal, timeoutMs) {
  const timeoutSignal = timeoutMs ? AbortSignal.timeout(timeoutMs) : null;
  if (signal && timeoutSignal) return AbortSignal.any([signal, timeoutSignal]);
  return signal ?? timeoutSignal ?? undefined;
}

function detectPromptEnglish(prompt) {
  const s = String(prompt ?? "").trim();
  if (!s) return false;
  const ar = (s.match(/\p{Script=Arabic}/gu) ?? []).length;
  const lat = (s.match(/[A-Za-z]/g) ?? []).length;
  return lat > 4 && ar < lat * 0.25;
}

function buildDiagramPrompts(pageNum, pageContextText, userFocus) {
  const inEnglish = detectPromptEnglish(userFocus);
  const systemPrompt = inEnglish
    ? `You are a concise academic tutor explaining visual diagrams, flowcharts, charts, tables, and equations from a university lecture PDF page.
Rules:
1. Focus on explaining the visual structure: components, arrows/flow direction, axes/trends, labels, and relationships shown in the image.
2. You are also given the already-extracted page text for grounding; rely on it for exact terminology instead of guessing blurry words.
3. Organize your explanation clearly in short bullet points and finish with one concise takeaway sentence.
4. Do not invent elements that are not visible in the image.`
    : `أنت مساعد دراسي ذكي متخصص في شرح الرسومات التوضيحية والمخططات والجداول والمعادلات الموجودة في صفحات المحاضرات الجامعية.
قواعد:
1. ركّز على شرح المحتوى البصري في الصورة: المكونات، الأسهم واتجاه التدفق، المحاور والمنحنيات، والعلاقات بين العناصر.
2. النص المستخرج من الصفحة مُرفق لمساعدتك في دقة المصطلحات؛ اعتمد عليه ولا تخمّن كلمات غير واضحة.
3. اكتب الشرح بالعربية الواضحة في نقاط مختصرة ومنظمة، وأبقِ المصطلحات التقنية بالإنجليزية كما هي، واختم بخلاصة في سطر واحد.
4. لا تؤلف عناصر غير موجودة في الصورة. وإذا لم توجد رسومات واضحة في الصفحة فاذكر ذلك بإيجاز ولخص الفكرة البصرية أو البنية الموجودة.`;

  const parts = [];
  if (userFocus) {
    parts.push(
      inEnglish
        ? `Student's specific question about page ${pageNum}: ${userFocus}`
        : `سؤال الطالب عن الرسمة في صفحة ${pageNum}: ${userFocus}`
    );
  } else {
    parts.push(
      inEnglish
        ? `Explain the diagram, figure, chart, or visual content on page ${pageNum} clearly.`
        : `اشرح الرسمة أو المخطط أو الشكل التوضيحي الموجود في صفحة ${pageNum} بوضوح وبشكل منظم.`
    );
  }

  if (pageContextText) {
    const trimmed = pageContextText.slice(0, 650).trim();
    parts.push(
      inEnglish
        ? `Extracted text from this page (for terminology reference):\n${trimmed}`
        : `النص المستخرج من نفس الصفحة (للمساعدة في دقة المصطلحات):\n${trimmed}`
    );
  }

  return {
    systemPrompt,
    userPrompt: parts.join("\n\n"),
  };
}

/**
 * Explain the diagram/visual content on a single page of an uploaded PDF using a local Ollama vision model.
 * @param {{
 *   docId: string,
 *   page: number,
 *   prompt?: string,
 *   model?: string,
 *   force?: boolean,
 *   indexInRag?: boolean,
 *   maxDim?: number,
 *   ollamaUrl?: string,
 *   signal?: AbortSignal,
 *   onStatus?: (ev: { stage: string, message: string, model?: string }) => void,
 *   onToken?: (token: string) => void,
 * }} opts
 */
export async function explainPdfDiagram(opts) {
  const started = Date.now();
  const docId = String(opts?.docId ?? "").trim();
  const pageNum = Number(opts?.page);
  const userFocus = String(opts?.prompt ?? "").trim().slice(0, 400);
  const force = Boolean(opts?.force);
  const indexInRag = opts?.indexInRag !== false;
  const ollamaUrl = opts?.ollamaUrl ?? OLLAMA_URL;
  const requestedModel = String(opts?.model ?? "").trim();
  // Never pass an embedding model to chat/vision.
  const visionModel =
    requestedModel && !/bge|embed|nomic|minilm/i.test(requestedModel)
      ? requestedModel
      : DIAGRAM_VISION_MODEL;
  const keepAlive =
    process.env.DIAGRAM_KEEP_ALIVE ?? (isLowRamHost() ? "3m" : "10m");

  if (!Number.isInteger(pageNum) || pageNum < 1) {
    throw Object.assign(new Error("رقم الصفحة غير صالح."), { status: 400 });
  }

  const meta = await getPdfDocument(docId);
  if (!meta) {
    throw Object.assign(new Error("ملف الـ PDF غير موجود."), { status: 404 });
  }
  if (pageNum > meta.pageCount) {
    throw Object.assign(
      new Error(`رقم الصفحة ${pageNum} خارج نطاق الملف (1 - ${meta.pageCount}).`),
      { status: 400 }
    );
  }

  const pageEntry = (meta.pages ?? []).find((p) => p.page === pageNum);
  const cached = pageEntry?.diagramExplanation;
  // Return cached explanation immediately unless user asked a custom focus question or forced refresh.
  if (!force && !userFocus && cached?.text) {
    opts.onStatus?.({
      stage: "cached",
      message: "تم استرجاع شرح الرسمة المحفوظ مسبقاً.",
      model: cached.model,
    });
    opts.onToken?.(cached.text);
    return {
      explanation: cached,
      cached: true,
      indexedInRag: Boolean(cached.indexedInRag),
      doc: meta,
    };
  }

  throwIfAborted(opts.signal);

  // 1. Render only the requested page from disk (never keep full-PDF bitmaps in RAM).
  opts.onStatus?.({
    stage: "rendering",
    message: `جاري تجهيز صورة صفحة ${pageNum}...`,
  });
  const pdfPath = getPdfSourcePath(docId);
  const rendered = await renderPdfFilePageToPng(pdfPath, pageNum, {
    maxDim: opts.maxDim ?? PDF_DIAGRAM_MAX_DIM,
  });
  throwIfAborted(opts.signal);

  // Gather page's extracted text as grounding context.
  let pageContextText = pageEntry?.excerpt ?? "";
  try {
    const rag = await loadPdfRagData(docId);
    if (rag?.chunks?.length) {
      const pageChunks = rag.chunks
        .filter((c) => c.page === pageNum && c.source !== "diagram")
        .map((c) => c.text);
      if (pageChunks.length) {
        pageContextText = pageChunks.join("\n").slice(0, 700);
      }
    }
  } catch {
    // fallback to excerpt
  }

  // 2. Unload all other Ollama models (e.g. bge-m3 or qwen3.5:4b) before loading the vision model.
  opts.onStatus?.({
    stage: "unloading",
    message: `جاري تفريغ الذاكرة وتحميل نموذج الرؤية (${visionModel})...`,
    model: visionModel,
  });
  await unloadOllama(ollamaUrl, visionModel);
  throwIfAborted(opts.signal);

  // 3. Stream diagram explanation from local Ollama vision model.
  opts.onStatus?.({
    stage: "analyzing",
    message: `جاري تحليل الرسمة في صفحة ${pageNum} محلياً عبر ${visionModel}...`,
    model: visionModel,
  });

  const { systemPrompt, userPrompt } = buildDiagramPrompts(
    pageNum,
    pageContextText,
    userFocus
  );

  const res = await fetch(`${ollamaUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: visionModel,
      stream: true,
      think: false,
      keep_alive: keepAlive,
      options: {
        temperature: 0.2,
        num_predict: DIAGRAM_NUM_PREDICT,
        num_ctx: DIAGRAM_NUM_CTX,
      },
      messages: [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: userPrompt,
          images: [rendered.buffer.toString("base64")],
        },
      ],
    }),
    signal: combineSignals(opts.signal, DIAGRAM_TIMEOUT_MS),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      res.status === 404
        ? `نموذج الرؤية "${visionModel}" غير مثبت. نزّله بالأمر: ollama pull ${visionModel}`
        : `خطأ من نموذج الرؤية (${res.status}): ${body}`
    );
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let text = "";
  let last = {};

  while (true) {
    throwIfAborted(opts.signal);
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const j = JSON.parse(line);
      if (j.message?.content) {
        text += j.message.content;
        opts.onToken?.(j.message.content);
      }
      if (j.done) last = j;
    }
  }

  text = text.trim();
  if (!text) {
    throw new Error("لم يتمكن نموذج الرؤية من توليد شرح لهذه الصفحة.");
  }

  const evalCount = last.eval_count ?? 0;
  const evalNs = last.eval_duration ?? 0;
  const tokensPerSec = evalNs ? Number((evalCount / (evalNs / 1e9)).toFixed(2)) : 0;

  // 4. Optional RAG enrichment: embed 1 diagram chunk with bge-m3 (respecting 8GB RAM).
  let ragAddition = null;
  if (indexInRag && text.length >= 30) {
    try {
      opts.onStatus?.({
        stage: "indexing",
        message: "جاري إضافة شرح الرسمة إلى فهرس البحث...",
      });
      if (os.freemem() < FREE_RAM_THRESHOLD_BYTES) {
        await unloadOllama(ollamaUrl, EMBED_MODEL);
      }
      const chunkText = `[شرح الرسمة — صفحة ${pageNum}]\n${text}`.slice(0, 1200);
      const vector = await embedSingle(`${meta.title}\n${chunkText}`, {
        ollamaUrl,
        model: EMBED_MODEL,
        keepAlive: getDefaultEmbedKeepAlive(),
        signal: opts.signal,
      });
      ragAddition = {
        chunk: {
          docId,
          book: meta.title,
          page: pageNum,
          source: "diagram",
          text: chunkText,
        },
        vector,
        model: EMBED_MODEL,
      };
    } catch (e) {
      if (e?.name === "AbortError" || opts.signal?.aborted) throw e;
      // Non-fatal: cached explanation is still persisted in meta.json and readable on page hits.
      console.log(`[pdf-diagram] optional bge-m3 indexing skipped: ${e.message}`);
    }
  }

  const explanationObj = {
    text,
    prompt: userFocus,
    model: visionModel,
    dimensions: { width: rendered.width, height: rendered.height },
    latencyMs: Date.now() - started,
    evalCount,
    tokensPerSec,
    indexedInRag: Boolean(ragAddition),
    createdAt: new Date().toISOString(),
  };

  const updatedMeta = await saveDiagramExplanation(
    docId,
    pageNum,
    explanationObj,
    ragAddition
  );

  return {
    explanation: explanationObj,
    cached: false,
    indexedInRag: Boolean(ragAddition),
    doc: updatedMeta,
  };
}
