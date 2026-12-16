import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const PREPROCESS_MODES = [
  "none",
  "gray",
  "gray-contrast",
  "gray-threshold",
  "upscale-gray-contrast",
];

const MODE_FILTERS = {
  none: null,
  gray: "format=gray,normalize",
  "gray-contrast":
    "format=gray,normalize,eq=contrast=1.4:brightness=0.03,unsharp=5:5:1.0",
  "gray-threshold":
    "format=gray,normalize,eq=contrast=1.5,lutyuv=y='if(gt(val,140),255,0)'",
  "upscale-gray-contrast":
    "scale=1600:-2:flags=lanczos,format=gray,normalize,eq=contrast=1.4:brightness=0.03,unsharp=5:5:1.0",
};

/**
 * Validate and normalize a preprocessing mode name.
 * @param {string} [mode]
 * @returns {string}
 */
export function normalizePreprocessMode(mode) {
  const selected = String(mode ?? "none").trim() || "none";
  if (!Object.hasOwn(MODE_FILTERS, selected)) {
    throw Object.assign(
      new Error(
        `Invalid preprocess mode "${selected}". Expected one of: ${PREPROCESS_MODES.join(", ")}`
      ),
      { status: 400 }
    );
  }
  return selected;
}

async function runFfmpegFilter(inputPath, outputPath, vf, signal) {
  try {
    await execFileAsync(
      "ffmpeg",
      ["-y", "-hide_banner", "-loglevel", "error", "-i", inputPath, "-frames:v", "1", "-vf", vf, outputPath],
      { timeout: 30_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, signal }
    );
  } catch (e) {
    if (e?.code === "ENOENT") {
      throw Object.assign(new Error("ffmpeg executable not found for image preprocessing"), { status: 500 });
    }
    throw e;
  }
}

/**
 * Preprocess an already-resized image file using ffmpeg before OCR.
 * @param {string} inputPath
 * @param {string} outputPath
 * @param {string} [mode="none"]
 * @param {{ signal?: AbortSignal }} [opts]
 */
export async function preprocessImage(inputPath, outputPath, mode = "none", opts = {}) {
  const selected = normalizePreprocessMode(mode);
  const samePath = resolve(inputPath) === resolve(outputPath);

  if (selected === "none") {
    if (!samePath) {
      await copyFile(inputPath, outputPath);
    }
    return outputPath;
  }

  const vf = MODE_FILTERS[selected];
  if (!samePath) {
    await runFfmpegFilter(inputPath, outputPath, vf, opts.signal);
    return outputPath;
  }

  // Handle in-place path safely via an OS temp file and delete it afterward.
  const dir = await mkdtemp(join(tmpdir(), "vision-pre-"));
  const tempOut = join(dir, "processed.png");
  try {
    await runFfmpegFilter(inputPath, tempOut, vf, opts.signal);
    await copyFile(tempOut, outputPath);
    return outputPath;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Preprocess an in-memory PNG buffer using temp files in the OS temp directory.
 * @param {Buffer} inputBuffer
 * @param {string} [mode="none"]
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<Buffer>}
 */
export async function preprocessImageBuffer(inputBuffer, mode = "none", opts = {}) {
  const selected = normalizePreprocessMode(mode);
  const dir = await mkdtemp(join(tmpdir(), "vision-pre-"));
  const inPath = join(dir, "input.png");
  const outPath = join(dir, "output.png");
  try {
    await writeFile(inPath, inputBuffer);
    await preprocessImage(inPath, outPath, selected, opts);
    return await readFile(outPath);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
