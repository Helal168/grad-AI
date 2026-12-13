// Vision evaluation & comparison script (plain Node, zero extra dependencies).
// Usage:
//   node eval/vision-eval.mjs --two-pass [--limit N]
//   node eval/vision-eval.mjs --compare [--include-4b] [--limit N]
//   node eval/vision-eval.mjs --preprocess-sweep [--limit N]
//   node eval/vision-eval.mjs [--engine ollama|tesseract] [--model qwen3.5:2b] [--limit N]

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PREPROCESS_MODES } from "../src/vision/preprocess.mjs";
import {
  DEFAULT_VISION_MODEL,
  OLLAMA_URL,
  extractVision,
  runTwoPassTesseractOcr,
  unloadOllama,
} from "../src/vision/vision.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dir, "..");
const TESTSET_DIR = join(__dir, "vision-testset");
const RESULTS_DIR = join(__dir, "results");
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp"]);

function parseArgs(argv) {
  const opts = {
    twoPass: false,
    compare: false,
    include4b: false,
    preprocessSweep: false,
    engine: "tesseract",
    model: DEFAULT_VISION_MODEL,
    limit: Infinity,
    unloadEach: false,
    out: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--two-pass") opts.twoPass = true;
    else if (a === "--compare") opts.compare = true;
    else if (a === "--include-4b") opts.include4b = true;
    else if (a === "--preprocess-sweep") opts.preprocessSweep = true;
    else if (a === "--unload-each") opts.unloadEach = true;
    else if (a === "--engine" && argv[i + 1]) opts.engine = argv[++i];
    else if (a === "--model" && argv[i + 1]) opts.model = argv[++i];
    else if (a === "--out" && argv[i + 1]) opts.out = argv[++i];
    else if (a === "--limit" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) opts.limit = Math.floor(n);
    }
  }
  return opts;
}

function loadManifestMap() {
  for (const name of ["expected.json", "testset.json"]) {
    const p = join(TESTSET_DIR, name);
    if (!existsSync(p)) continue;
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8"));
      const map = new Map();
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const key = String(item.image || item.file || item.id || "").trim();
          if (key) map.set(key, item);
        }
      } else if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          map.set(k, typeof v === "string" ? { text: v } : v);
        }
      }
      return map;
    } catch {
      return new Map();
    }
  }
  return new Map();
}

function parseExpectedTextFile(raw) {
  const txt = String(raw ?? "").trim();
  if (!txt) return { text: "", topic: "", keywords: [] };

  const topicMatch = txt.match(/^(?:TOPIC|الموضوع)\s*[:：-]\s*(.+)$/im);
  const kwMatch = txt.match(/^(?:KEYWORDS|الكلمات)\s*[:：-]\s*(.+)$/im);
  const textMatch = txt.match(/(?:^|\n)(?:TEXT|EXPECTED|النص)\s*[:：-]\s*([\s\S]*)$/i);

  const topic = topicMatch ? topicMatch[1].trim() : "";
  const keywords = kwMatch
    ? kwMatch[1].split(/[,،]/).map((s) => s.trim()).filter(Boolean)
    : [];

  let text = textMatch ? textMatch[1].trim() : txt;
  if (!textMatch && (topicMatch || kwMatch)) {
    text = txt
      .replace(topicMatch?.[0] ?? "", "")
      .replace(kwMatch?.[0] ?? "", "")
      .trim();
  }
  return { text, topic, keywords };
}

function loadExpectedForImage(fileName, manifest) {
  const stem = basename(fileName, extname(fileName));
  for (const candidate of [`${stem}.json`, `${fileName}.json`]) {
    const p = join(TESTSET_DIR, candidate);
    if (existsSync(p)) {
      const d = JSON.parse(readFileSync(p, "utf8"));
      return {
        text: String(d.expected ?? d.text ?? "").trim(),
        topic: String(d.topic ?? "").trim(),
        keywords: Array.isArray(d.keywords) ? d.keywords : [],
      };
    }
  }
  for (const candidate of [`${stem}.expected.txt`, `${stem}.txt`, `${stem}.md`]) {
    const p = join(TESTSET_DIR, candidate);
    if (existsSync(p)) {
      return parseExpectedTextFile(readFileSync(p, "utf8"));
    }
  }
  const fromManifest = manifest.get(fileName) ?? manifest.get(stem);
  if (fromManifest) {
    return {
      text: String(fromManifest.expected ?? fromManifest.text ?? "").trim(),
      topic: String(fromManifest.topic ?? "").trim(),
      keywords: Array.isArray(fromManifest.keywords) ? fromManifest.keywords : [],
    };
  }
  return { text: "", topic: "", keywords: [] };
}

function discoverTestset(limit) {
  if (!existsSync(TESTSET_DIR)) return [];
  const manifest = loadManifestMap();
  const files = readdirSync(TESTSET_DIR)
    .filter((f) => IMAGE_EXTS.has(extname(f).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }))
    .slice(0, limit);

  return files.map((file) => ({
    file,
    path: join(TESTSET_DIR, file),
    ext: extname(file).toLowerCase(),
    expected: loadExpectedForImage(file, manifest),
  }));
}

function normalize(str) {
  return String(str ?? "")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s._+-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(str) {
  const n = normalize(str);
  return n ? n.split(" ").filter(Boolean) : [];
}

function multisetF1(expectedTokens, actualTokens) {
  if (!expectedTokens.length && !actualTokens.length) return 1;
  if (!expectedTokens.length || !actualTokens.length) return 0;

  const counts = new Map();
  for (const t of actualTokens) counts.set(t, (counts.get(t) ?? 0) + 1);

  let overlap = 0;
  for (const t of expectedTokens) {
    const c = counts.get(t) ?? 0;
    if (c > 0) {
      overlap++;
      counts.set(t, c - 1);
    }
  }
  const prec = overlap / actualTokens.length;
  const rec = overlap / expectedTokens.length;
  return prec + rec > 0 ? (2 * prec * rec) / (prec + rec) : 0;
}

function charTrigramDice(a, b) {
  const na = normalize(a).replace(/\s+/g, " ");
  const nb = normalize(b).replace(/\s+/g, " ");
  if (!na && !nb) return 1;
  if (na.length < 3 || nb.length < 3) return na === nb ? 1 : 0;

  const grams = (s) => {
    const m = new Map();
    for (let i = 0; i <= s.length - 3; i++) {
      const g = s.slice(i, i + 3);
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const ga = grams(na);
  const gb = grams(nb);
  let overlap = 0;
  let totalA = 0;
  let totalB = 0;
  for (const c of ga.values()) totalA += c;
  for (const c of gb.values()) totalB += c;
  for (const [g, ca] of ga.entries()) overlap += Math.min(ca, gb.get(g) ?? 0);
  return (2 * overlap) / (totalA + totalB);
}

function extractEnglishTerms(text) {
  const matches = String(text ?? "").match(/[A-Za-z][A-Za-z0-9._+-]{1,}/g) ?? [];
  return [...new Set(matches.map((t) => t.toLowerCase()))];
}

function scoreItem(expected, result) {
  const hasExpectedText = Boolean(expected.text);
  const hasTopicOrKw = Boolean(expected.topic || expected.keywords?.length);
  if (!hasExpectedText && !hasTopicOrKw) {
    return { score: null, wordF1: null, char3Dice: null, englishRecall: null, topicMatch: null };
  }

  const actualCombined = [result.topic, result.cleanedText, result.rawText].filter(Boolean).join("\n");
  const actualText = result.cleanedText || result.rawText || "";

  let wordF1 = null;
  let char3Dice = null;
  let englishRecall = null;
  if (hasExpectedText) {
    wordF1 = multisetF1(tokenize(expected.text), tokenize(actualText));
    char3Dice = charTrigramDice(expected.text, actualText);
    const engTerms = extractEnglishTerms(expected.text);
    if (engTerms.length) {
      const actualLower = actualCombined.toLowerCase();
      const hits = engTerms.filter((t) => actualLower.includes(t)).length;
      englishRecall = hits / engTerms.length;
    }
  }

  let topicMatch = null;
  if (hasTopicOrKw) {
    const targets = expected.keywords?.length ? expected.keywords : tokenize(expected.topic);
    const normActual = normalize(actualCombined);
    const hits = targets.filter((k) => normActual.includes(normalize(k))).length;
    topicMatch = targets.length ? hits / targets.length : null;
  }

  let total = 0;
  let weight = 0;
  if (wordF1 !== null) { total += 0.45 * wordF1; weight += 0.45; }
  if (char3Dice !== null) { total += 0.35 * char3Dice; weight += 0.35; }
  if (englishRecall !== null) { total += 0.10 * englishRecall; weight += 0.10; }
  if (topicMatch !== null) { total += 0.15 * topicMatch; weight += 0.15; }

  return {
    score: weight > 0 ? Number(((total / weight) * 100).toFixed(1)) : null,
    wordF1: wordF1 !== null ? Number((wordF1 * 100).toFixed(1)) : null,
    char3Dice: char3Dice !== null ? Number((char3Dice * 100).toFixed(1)) : null,
    englishRecall: englishRecall !== null ? Number((englishRecall * 100).toFixed(1)) : null,
    topicMatch: topicMatch !== null ? Number((topicMatch * 100).toFixed(1)) : null,
  };
}

function formatRam(ram) {
  if (!ram) return "n/a";
  const ollamaPs = (ram.ollamaModels ?? []).reduce((s, m) => s + (m.sizeMB || 0), 0);
  const parts = [`sys=${ram.sysUsedMB}/${ram.sysTotalMB}MB`, `node=${ram.nodeRssMB}MB`];
  if (ram.ollamaProcessMB !== null) parts.push(`ollamaProc=${ram.ollamaProcessMB}MB`);
  if (ollamaPs > 0) parts.push(`ollamaModel=${ollamaPs}MB`);
  return parts.join(" ");
}

function avg(arr, digits = 1) {
  return arr.length ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(digits)) : null;
}

const pct = (v) => (v === null || v === undefined ? "N/A" : `${v.toFixed(1)}%`);
const num = (v, d = 2) => (v === null || v === undefined ? "N/A" : v.toFixed(d));

function renderMarkdownTable(headers, dataRows, summaryRows) {
  const allRows = [headers, ...dataRows, ...summaryRows];
  const widths = headers.map((_, col) => Math.max(...allRows.map((r) => String(r[col]).length)));
  const renderRow = (r) =>
    `| ${r.map((cell, i) => String(cell).padEnd(widths[i])).join(" | ")} |`;
  const sep = `|-${widths.map((w) => "-".repeat(w)).join("-|-")}-|`;

  return [
    renderRow(headers),
    sep,
    ...dataRows.map(renderRow),
    sep,
    ...summaryRows.map(renderRow),
  ].join("\n");
}

async function runSingleEngine(dataset, cfg) {
  const baseLabel = cfg.engine === "tesseract" ? "tesseract.js(ara+eng)" : cfg.model;
  const label = cfg.preprocess ? `${baseLabel}[${cfg.preprocess}]` : baseLabel;
  console.log(`\n=== Running [${label}] on ${dataset.length} image(s) ===`);
  if (cfg.engine === "ollama") await unloadOllama(OLLAMA_URL);

  const items = [];
  for (let i = 0; i < dataset.length; i++) {
    const sample = dataset[i];
    const buf = readFileSync(sample.path);
    const keepAlive = cfg.unloadEach || i === dataset.length - 1 ? 0 : "10m";

    const res = await extractVision(buf, {
      engine: cfg.engine,
      model: cfg.model,
      preprocess: cfg.preprocess,
      ext: sample.ext,
      keepAlive,
      unloadAfter: cfg.unloadEach || i === dataset.length - 1,
    });

    const metrics = scoreItem(sample.expected, res);
    const dims = res.dimensions;
    const dimStr = dims.originalWidth
      ? `${dims.originalWidth}x${dims.originalHeight}->${dims.width}x${dims.height}`
      : `${dims.width}x${dims.height}`;

    const confPart = res.confidence !== null && res.confidence !== undefined ? ` | conf=${res.confidence}` : "";
    const prePart = res.preprocessMs !== undefined ? ` pre=${res.preprocessMs}ms` : "";
    console.log(
      `[${i + 1}/${dataset.length}] ${sample.file} | dims=${dimStr} | time=${res.latencyMs}ms (resize=${res.resizeMs}ms${prePart} infer=${res.inferMs}ms) | score=${metrics.score ?? "N/A"}%${confPart} | ${formatRam(res.ram)}`
    );
    if (res.topic) console.log(`   topic: ${res.topic}`);
    console.log(`   text:  ${(res.cleanedText || "").replace(/\r?\n/g, " ⏎ ").slice(0, 140)}`);

    items.push({
      file: sample.file,
      preprocess: res.preprocess ?? cfg.preprocess ?? null,
      dimensions: res.dimensions,
      latencyMs: res.latencyMs,
      latencySec: Number((res.latencyMs / 1000).toFixed(2)),
      resizeMs: res.resizeMs,
      preprocessMs: res.preprocessMs ?? null,
      inferMs: res.inferMs,
      confidence: res.confidence ?? null,
      ram: res.ram,
      metrics,
      topic: res.topic,
      cleanedText: res.cleanedText,
      rawText: res.rawText,
    });
  }

  if (cfg.engine === "ollama") await unloadOllama(OLLAMA_URL);

  const scored = items.filter((x) => x.metrics.score !== null);
  const meanLatencyMs = avg(items.map((x) => x.latencyMs), 1);
  const summary = {
    label,
    engine: cfg.engine,
    model: cfg.model ?? null,
    preprocess: cfg.preprocess ?? null,
    count: items.length,
    scoredCount: scored.length,
    meanScore: avg(scored.map((x) => x.metrics.score)),
    meanWordF1: avg(scored.map((x) => x.metrics.wordF1).filter((v) => v !== null)),
    meanChar3Dice: avg(scored.map((x) => x.metrics.char3Dice).filter((v) => v !== null)),
    meanEnglishRecall: avg(scored.map((x) => x.metrics.englishRecall).filter((v) => v !== null)),
    meanConfidence: avg(items.map((x) => x.confidence).filter((v) => v !== null), 2),
    meanLatencyMs,
    meanLatencySec: meanLatencyMs !== null ? Number((meanLatencyMs / 1000).toFixed(2)) : null,
    maxNodeRssMB: Math.max(...items.map((x) => x.ram?.nodeRssMB ?? 0)),
    maxOllamaProcMB: Math.max(...items.map((x) => x.ram?.ollamaProcessMB ?? 0)),
    maxSysUsedMB: Math.max(...items.map((x) => x.ram?.sysUsedMB ?? 0)),
  };

  console.log(
    `Summary [${label}]: score=${summary.meanScore ?? "N/A"}% | conf=${summary.meanConfidence ?? "N/A"} | avgLatency=${summary.meanLatencyMs}ms | peakNode=${summary.maxNodeRssMB}MB | peakOllama=${summary.maxOllamaProcMB}MB | peakSysUsed=${summary.maxSysUsedMB}MB`
  );
  return { summary, items };
}

function formatSweepTable(dataset, runsByMode) {
  const headers = [
    "image",
    "mode",
    "score",
    "word F1",
    "char 3-gram",
    "tesseract mean confidence",
    "latency (s)",
  ];

  const dataRows = [];
  for (const sample of dataset) {
    for (const mode of PREPROCESS_MODES) {
      const run = runsByMode.get(mode);
      const item = run?.items.find((it) => it.file === sample.file);
      dataRows.push([
        sample.file,
        mode,
        pct(item?.metrics?.score),
        pct(item?.metrics?.wordF1),
        pct(item?.metrics?.char3Dice),
        num(item?.confidence, 2),
        num(item?.latencySec, 2),
      ]);
    }
  }

  const meanRows = PREPROCESS_MODES.map((mode) => {
    const s = runsByMode.get(mode)?.summary;
    return [
      "MEAN",
      mode,
      pct(s?.meanScore),
      pct(s?.meanWordF1),
      pct(s?.meanChar3Dice),
      num(s?.meanConfidence, 2),
      num(s?.meanLatencySec, 2),
    ];
  });

  return renderMarkdownTable(headers, dataRows, meanRows);
}

function formatTwoPassTable(rows, summary) {
  const headers = [
    "image",
    "passUsed",
    "pass1 conf",
    "final conf",
    "score",
    "word F1",
    "char 3-gram",
    "total latency",
  ];

  const dataRows = rows.map((r) => [
    r.image,
    String(r.passUsed),
    num(r.pass1Confidence, 2),
    num(r.finalConfidence, 2),
    pct(r.score),
    pct(r.wordF1),
    pct(r.char3Gram),
    `${num(r.totalLatencySec, 2)}s`,
  ]);

  const meanRows = [
    [
      "MEAN",
      `P1:${summary.pass1Count}/P2:${summary.pass2Count}`,
      num(summary.meanPass1Confidence, 2),
      num(summary.meanFinalConfidence, 2),
      pct(summary.meanScore),
      pct(summary.meanWordF1),
      pct(summary.meanChar3Gram),
      `${num(summary.meanLatencySec, 2)}s`,
    ],
  ];

  return renderMarkdownTable(headers, dataRows, meanRows);
}

async function runTwoPassEval(dataset) {
  console.log(`\n=== Running [two-pass tesseract.js(ara+eng)] on ${dataset.length} image(s) ===`);
  const rows = [];

  for (let i = 0; i < dataset.length; i++) {
    const sample = dataset[i];
    const buf = readFileSync(sample.path);
    const res = await runTwoPassTesseractOcr(buf, { ext: sample.ext });
    const metrics = scoreItem(sample.expected, res);
    const p1 = res.passes.pass1;
    const p2 = res.passes.pass2;
    const totalLatencySec = Number((res.latencyMs / 1000).toFixed(2));

    console.log(
      `[${i + 1}/${dataset.length}] ${sample.file} | passUsed=${res.passUsed} (${res.preprocess}) | pass1Conf=${p1.confidence ?? "N/A"} | pass2Conf=${p2.confidence ?? "skipped"} | finalConf=${res.confidence ?? "N/A"} | score=${metrics.score ?? "N/A"}% | time=${res.latencyMs}ms | ${formatRam(res.ram)}`
    );
    console.log(`   text:  ${(res.cleanedText || "").replace(/\r?\n/g, " ⏎ ").slice(0, 140)}`);

    rows.push({
      image: sample.file,
      passUsed: res.passUsed,
      preprocess: res.preprocess,
      threshold: res.threshold,
      preprocessOverride: res.preprocessOverride,
      pass1Confidence: p1.confidence,
      pass1LatencyMs: p1.latencyMs,
      pass1LatencySec: p1.latencyMs !== null ? Number((p1.latencyMs / 1000).toFixed(2)) : null,
      pass2Confidence: p2.confidence,
      pass2LatencyMs: p2.latencyMs,
      pass2LatencySec: p2.latencyMs !== null ? Number((p2.latencyMs / 1000).toFixed(2)) : null,
      finalConfidence: res.confidence,
      score: metrics.score,
      wordF1: metrics.wordF1,
      char3Gram: metrics.char3Dice,
      englishRecall: metrics.englishRecall,
      totalLatencyMs: res.latencyMs,
      totalLatencySec,
      resizeMs: res.resizeMs,
      preprocessMs: res.preprocessMs,
      inferMs: res.inferMs,
      passes: res.passes,
      dimensions: res.dimensions,
      ram: res.ram,
      cleanedText: res.cleanedText,
      rawText: res.rawText,
    });
  }

  const scored = rows.filter((r) => r.score !== null);
  const meanLatencyMs = avg(rows.map((r) => r.totalLatencyMs), 1);
  const summary = {
    count: rows.length,
    scoredCount: scored.length,
    threshold: rows[0]?.threshold ?? null,
    preprocessOverride: rows[0]?.preprocessOverride ?? null,
    pass1Count: rows.filter((r) => r.passUsed === 1).length,
    pass2Count: rows.filter((r) => r.passUsed === 2).length,
    meanPass1Confidence: avg(rows.map((r) => r.pass1Confidence).filter((v) => v !== null), 2),
    meanFinalConfidence: avg(rows.map((r) => r.finalConfidence).filter((v) => v !== null), 2),
    meanScore: avg(scored.map((r) => r.score)),
    meanWordF1: avg(scored.map((r) => r.wordF1).filter((v) => v !== null)),
    meanChar3Gram: avg(scored.map((r) => r.char3Gram).filter((v) => v !== null)),
    meanEnglishRecall: avg(scored.map((r) => r.englishRecall).filter((v) => v !== null)),
    meanLatencyMs,
    meanLatencySec: meanLatencyMs !== null ? Number((meanLatencyMs / 1000).toFixed(2)) : null,
    maxNodeRssMB: Math.max(...rows.map((r) => r.ram?.nodeRssMB ?? 0)),
    maxSysUsedMB: Math.max(...rows.map((r) => r.ram?.sysUsedMB ?? 0)),
  };

  console.log("\n=== Two-Pass Tesseract OCR Results ===");
  console.log(formatTwoPassTable(rows, summary));

  return {
    generatedAt: new Date().toISOString(),
    testsetDir: TESTSET_DIR,
    threshold: summary.threshold,
    preprocessOverride: summary.preprocessOverride,
    rows,
    summary,
  };
}

function pickBest(candidates, scoreKey, confKey, latencyKey) {
  return [...candidates].sort((a, b) => {
    const sd = (b[scoreKey] ?? -1) - (a[scoreKey] ?? -1);
    if (sd !== 0) return sd;
    const cd = (b[confKey] ?? -1) - (a[confKey] ?? -1);
    if (cd !== 0) return cd;
    return (a[latencyKey] ?? Infinity) - (b[latencyKey] ?? Infinity);
  })[0];
}

async function runPreprocessSweep(dataset, opts) {
  const runs = [];
  const runsByMode = new Map();
  for (const mode of PREPROCESS_MODES) {
    const run = await runSingleEngine(dataset, {
      engine: "tesseract",
      model: "tesseract",
      preprocess: mode,
      unloadEach: opts.unloadEach,
    });
    runs.push(run);
    runsByMode.set(mode, run);
  }

  const rows = [];
  for (const sample of dataset) {
    for (const mode of PREPROCESS_MODES) {
      const item = runsByMode.get(mode)?.items.find((it) => it.file === sample.file);
      if (item) {
        rows.push({
          image: sample.file,
          mode,
          score: item.metrics.score,
          wordF1: item.metrics.wordF1,
          char3Gram: item.metrics.char3Dice,
          englishRecall: item.metrics.englishRecall,
          confidence: item.confidence,
          latencySec: item.latencySec,
          latencyMs: item.latencyMs,
          resizeMs: item.resizeMs,
          preprocessMs: item.preprocessMs,
          inferMs: item.inferMs,
        });
      }
    }
  }

  const modeSummaries = runs.map((r) => ({
    mode: r.summary.preprocess,
    count: r.summary.count,
    scoredCount: r.summary.scoredCount,
    meanScore: r.summary.meanScore,
    meanWordF1: r.summary.meanWordF1,
    meanChar3Gram: r.summary.meanChar3Dice,
    meanEnglishRecall: r.summary.meanEnglishRecall,
    meanConfidence: r.summary.meanConfidence,
    meanLatencyMs: r.summary.meanLatencyMs,
    meanLatencySec: r.summary.meanLatencySec,
    maxNodeRssMB: r.summary.maxNodeRssMB,
    maxSysUsedMB: r.summary.maxSysUsedMB,
  }));

  const bestPerImage = dataset.map((sample) => {
    const imgRows = rows.filter((r) => r.image === sample.file);
    const best = pickBest(imgRows, "score", "confidence", "latencyMs");
    const maxScore = best?.score ?? null;
    const tiedModes = imgRows.filter((r) => r.score === maxScore).map((r) => r.mode);
    return {
      image: sample.file,
      bestMode: best?.mode ?? null,
      tiedModes,
      score: best?.score ?? null,
      wordF1: best?.wordF1 ?? null,
      char3Gram: best?.char3Gram ?? null,
      confidence: best?.confidence ?? null,
      latencySec: best?.latencySec ?? null,
    };
  });

  const bestOverallSummary = pickBest(modeSummaries, "meanScore", "meanConfidence", "meanLatencyMs");
  const bestOverall = bestOverallSummary
    ? {
        mode: bestOverallSummary.mode,
        meanScore: bestOverallSummary.meanScore,
        meanWordF1: bestOverallSummary.meanWordF1,
        meanChar3Gram: bestOverallSummary.meanChar3Gram,
        meanConfidence: bestOverallSummary.meanConfidence,
        meanLatencySec: bestOverallSummary.meanLatencySec,
        perImageConfidences: dataset.map((sample) => {
          const row = rows.find((r) => r.image === sample.file && r.mode === bestOverallSummary.mode);
          return {
            image: sample.file,
            score: row?.score ?? null,
            confidence: row?.confidence ?? null,
          };
        }),
      }
    : null;

  console.log("\n=== Tesseract Preprocessing Sweep ===");
  console.log(formatSweepTable(dataset, runsByMode));

  return {
    generatedAt: new Date().toISOString(),
    testsetDir: TESTSET_DIR,
    modes: PREPROCESS_MODES,
    rows,
    modeSummaries,
    bestPerImage,
    bestOverall,
    runs,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dataset = discoverTestset(opts.limit);

  if (!dataset.length) {
    console.error(`No test images found in ${TESTSET_DIR}`);
    console.error("Add images (e.g. img01.jpg, img02.png, ...) + expected .txt/.json files and re-run.");
    process.exit(1);
  }

  let report;
  try {
    if (opts.twoPass) {
      report = await runTwoPassEval(dataset);
    } else if (opts.preprocessSweep) {
      report = await runPreprocessSweep(dataset, opts);
    } else {
      const runs = opts.compare
        ? [
            { engine: "tesseract", model: "tesseract" },
            { engine: "ollama", model: "qwen3.5:2b" },
            ...(opts.include4b ? [{ engine: "ollama", model: "qwen3.5:4b" }] : []),
          ]
        : [{ engine: opts.engine, model: opts.model }];

      report = {
        generatedAt: new Date().toISOString(),
        testsetDir: TESTSET_DIR,
        runs: [],
      };

      for (const cfg of runs) {
        report.runs.push(await runSingleEngine(dataset, { ...cfg, unloadEach: opts.unloadEach }));
      }
    }
  } finally {
    if (!opts.twoPass) {
      await unloadOllama(OLLAMA_URL);
    }
  }

  mkdirSync(RESULTS_DIR, { recursive: true });
  const defaultName = opts.twoPass
    ? "vision-two-pass.json"
    : opts.preprocessSweep
      ? "vision-preprocess-sweep.json"
      : opts.compare
        ? "vision-compare.json"
        : "vision-eval.json";
  const outPath = opts.out ? resolve(ROOT_DIR, opts.out) : join(RESULTS_DIR, defaultName);
  writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  console.log(`\nSaved vision evaluation report to: ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
