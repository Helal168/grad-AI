// Dialect-to-MSA evaluation script (plain Node, zero dependencies).
// Usage:
//   node eval/dialect-eval.mjs [model] [--cleaner] [--limit N]
// Example:
//   node eval/dialect-eval.mjs qwen3.5:4b
//   node eval/dialect-eval.mjs qwen3.5:2b --cleaner

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanDialect } from "../src/dialect/cleaner.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dir, "..");
const TESTSET_PATH = join(__dir, "dialect-testset.json");
const RESULTS_DIR = join(__dir, "results");

const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
const EMBED_MODEL = process.env.EMBED_MODEL ?? "bge-m3";
const DEFAULT_MODEL = "qwen3.5:4b";

const SYSTEM_PROMPT =
  "Rewrite the user's Egyptian Arabic input into Modern Standard Arabic only. Keep English technical terms exactly as written; never translate or transliterate them. Output only the rewritten Modern Standard Arabic sentence with no explanation, no notes, and no quotes.";

function parseArgs(argv) {
  let model = DEFAULT_MODEL;
  let cleaner = false;
  let limit = Infinity;
  let out = null;
  let worstCount = 10;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--cleaner") {
      cleaner = true;
    } else if (arg === "--model" && argv[i + 1]) {
      model = argv[++i];
    } else if (arg === "--limit" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) limit = Math.floor(n);
    } else if (arg === "--out" && argv[i + 1]) {
      out = argv[++i];
    } else if (arg === "--worst" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) worstCount = Math.floor(n);
    } else if (!arg.startsWith("-")) {
      model = arg;
    }
  }

  return { model, cleaner, limit, out, worstCount };
}

function safeModelName(model) {
  return String(model).replace(/[^a-zA-Z0-9._-]+/g, "-");
}

function cosineSimilarity(a, b) {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

function mean(values) {
  if (!values.length) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

async function rewriteToMSA(text, model, keepAlive) {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      think: false,
      keep_alive: keepAlive,
      options: { temperature: 0, num_predict: 140 },
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: text },
      ],
    }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) {
    throw new Error(`Ollama chat error ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  return String(data?.message?.content ?? "").trim();
}

async function embedPair(textA, textB, keepAlive) {
  const res = await fetch(`${OLLAMA_URL}/api/embed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: EMBED_MODEL,
      input: [textA, textB],
      keep_alive: keepAlive,
    }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) {
    throw new Error(`Ollama embed error ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  if (!Array.isArray(data?.embeddings) || data.embeddings.length < 2) {
    throw new Error("Ollama embed response missing embeddings pair");
  }
  return data.embeddings;
}

async function unloadModel(endpoint, body) {
  try {
    await fetch(`${OLLAMA_URL}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    // ignore unload errors on shutdown
  }
}

async function main() {
  const { model, cleaner, limit, out, worstCount } = parseArgs(
    process.argv.slice(2)
  );
  const raw = JSON.parse(readFileSync(TESTSET_PATH, "utf8"));
  const testset = Number.isFinite(limit) ? raw.slice(0, limit) : raw;

  if (!testset.length) {
    throw new Error("Testset is empty.");
  }

  console.log(
    `Running dialect eval | model=${model} | embed=${EMBED_MODEL} | cleaner=${cleaner ? "on" : "off"} | items=${testset.length}`
  );

  const started = Date.now();
  const cleanedInputs = new Array(testset.length);
  const outputs = new Array(testset.length);
  const items = [];

  try {
    console.log("Phase 1/2: rewriting dialect -> MSA...");
    for (let i = 0; i < testset.length; i++) {
      const item = testset[i];
      const isLast = i === testset.length - 1;
      const keepAlive = isLast ? 0 : "10m";
      const input = cleaner ? cleanDialect(item.dialect) : item.dialect;
      cleanedInputs[i] = input;

      outputs[i] = await rewriteToMSA(input, model, keepAlive);

      if ((i + 1) % 10 === 0 || isLast) {
        console.log(
          `[rewrite ${i + 1}/${testset.length}] id=${item.id} outLen=${outputs[i].length}`
        );
      }
    }

    // Ensure chat model is unloaded before loading bge-m3 to avoid VRAM thrashing.
    await unloadModel("/api/chat", { model, messages: [], keep_alive: 0 });

    console.log("Phase 2/2: embedding outputs & expected with bge-m3...");
    for (let i = 0; i < testset.length; i++) {
      const item = testset[i];
      const isLast = i === testset.length - 1;
      const keepAlive = isLast ? 0 : "10m";
      const output = outputs[i];

      let similarity = 0;
      if (output) {
        const [vecOut, vecExp] = await embedPair(
          output,
          item.expected,
          keepAlive
        );
        similarity = cosineSimilarity(vecOut, vecExp);
      }

      items.push({
        id: item.id,
        domain: item.domain,
        similarity: Number(similarity.toFixed(6)),
        dialect: item.dialect,
        ...(cleaner ? { cleaned: cleanedInputs[i] } : {}),
        expected: item.expected,
        output,
      });

      if ((i + 1) % 25 === 0 || isLast) {
        console.log(
          `[embed ${i + 1}/${testset.length}] id=${item.id} domain=${item.domain} sim=${similarity.toFixed(4)}`
        );
      }
    }
  } finally {
    await Promise.all([
      unloadModel("/api/chat", { model, messages: [], keep_alive: 0 }),
      unloadModel("/api/embed", { model: EMBED_MODEL, input: "", keep_alive: 0 }),
    ]);
  }

  const allSims = items.map((x) => x.similarity);
  const studySims = items
    .filter((x) => x.domain === "study")
    .map((x) => x.similarity);
  const casualSims = items
    .filter((x) => x.domain === "casual")
    .map((x) => x.similarity);
  const ge080 = items.filter((x) => x.similarity >= 0.8).length;

  const sortedWorst = [...items].sort((a, b) => a.similarity - b.similarity);
  const worst10 = sortedWorst.slice(0, 10);
  const worstN = sortedWorst.slice(0, worstCount);

  const durationSeconds = Number(((Date.now() - started) / 1000).toFixed(2));
  const summary = {
    total: items.length,
    meanOverall: Number(mean(allSims).toFixed(6)),
    meanStudy: Number(mean(studySims).toFixed(6)),
    meanCasual: Number(mean(casualSims).toFixed(6)),
    countStudy: studySims.length,
    countCasual: casualSims.length,
    ge080,
    ge080Rate: Number((ge080 / items.length).toFixed(6)),
  };

  mkdirSync(RESULTS_DIR, { recursive: true });
  const prefix = cleaner ? "cleaner" : "baseline";
  const defaultOut = join(RESULTS_DIR, `${prefix}-${safeModelName(model)}.json`);
  const outFile = out
    ? out.includes("/") || out.includes("\\")
      ? resolve(ROOT_DIR, out)
      : join(RESULTS_DIR, out)
    : defaultOut;
  mkdirSync(dirname(outFile), { recursive: true });
  const relOut = outFile.replace(ROOT_DIR + "\\", "").replace(/\\/g, "/");

  writeFileSync(
    outFile,
    JSON.stringify(
      {
        model,
        embedModel: EMBED_MODEL,
        cleaner,
        testset: "eval/dialect-testset.json",
        timestamp: new Date().toISOString(),
        durationSeconds,
        summary,
        worst10,
        ...(worstCount !== 10 ? { [`worst${worstCount}`]: worstN } : {}),
        items,
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  console.log("\n=== Dialect Eval Summary ===");
  console.log(`Model:        ${model}`);
  console.log(`Cleaner:      ${cleaner ? "on" : "off"}`);
  console.log(`Duration:     ${durationSeconds}s`);
  console.log(`Total:        ${summary.total}`);
  console.log(`Mean overall: ${summary.meanOverall.toFixed(4)}`);
  console.log(
    `Mean study:   ${summary.meanStudy.toFixed(4)} (n=${summary.countStudy})`
  );
  console.log(
    `Mean casual:  ${summary.meanCasual.toFixed(4)} (n=${summary.countCasual})`
  );
  console.log(
    `Count >=0.80: ${summary.ge080}/${summary.total} (${(summary.ge080Rate * 100).toFixed(1)}%)`
  );
  console.log(`\nWorst ${worstN.length} items (ASCII summary):`);
  worstN.forEach((w, idx) => {
    console.log(
      `  ${String(idx + 1).padStart(2, " ")}. id=${String(w.id).padStart(3, " ")} | domain=${w.domain.padEnd(6, " ")} | sim=${w.similarity.toFixed(4)} | outLen=${w.output.length} | expLen=${w.expected.length}`
    );
  });
  console.log(`\nSaved: ${relOut}`);
}

main().catch((err) => {
  console.error(`Eval failed: ${err?.message ?? err}`);
  process.exit(1);
});
