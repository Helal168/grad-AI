// Local Arabic speech-to-text (STT) pipeline using FFmpeg + Whisper CLI.
// Converts browser audio blobs to 16kHz mono PCM WAV, unloads Ollama models
// to free RAM on constrained machines, and invokes whisper-cli locally.

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
export const WHISPER_BIN =
  process.env.WHISPER_BIN || "E:\\gradAI\\whisper\\Release\\whisper-cli.exe";
export const WHISPER_MODEL =
  process.env.WHISPER_MODEL || "E:\\gradAI\\whisper\\Release\\ggml-medium-q5_0.bin";
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

export function execError(label, e) {
  if (e?.code === "ENOENT") return { status: 500, message: `${label} executable not found` };
  if (e?.killed || e?.signal === "SIGTERM" || e?.code === "ETIMEDOUT") {
    return { status: 504, message: `${label} timed out` };
  }
  const detail = String(e?.stderr || e?.message || e)
    .trim()
    .split(/\r?\n/)
    .slice(-3)
    .join(" | ");
  return { status: 500, message: detail ? `${label} failed: ${detail}` : `${label} failed` };
}

export async function unloadOllamaModels(ollamaUrl = OLLAMA_URL) {
  try {
    const r = await fetch(`${ollamaUrl}/api/ps`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return [];
    const data = await r.json();
    const models = (data.models ?? []).map((m) => m?.model || m?.name).filter(Boolean);
    await Promise.allSettled(
      models.map((model) =>
        fetch(`${ollamaUrl}/api/generate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, keep_alive: 0 }),
          signal: AbortSignal.timeout(8000),
        }).then((resp) => resp.body?.cancel?.())
      )
    );
    return models;
  } catch {
    return [];
  }
}

/**
 * Transcribe raw uploaded audio buffer via FFmpeg (16kHz mono PCM WAV) and Whisper CLI.
 * @param {Buffer} audioBuffer
 * @param {{ signal?: AbortSignal, language?: string }} [opts]
 * @returns {Promise<{ raw: string, text: string }>}
 */
export async function transcribeAudioBuffer(audioBuffer, opts = {}) {
  const { signal, language = "ar" } = opts;
  if (!audioBuffer?.length) {
    throw Object.assign(new Error("Empty audio body"), { status: 400 });
  }
  if (audioBuffer.length > MAX_AUDIO_BYTES) {
    throw Object.assign(new Error("Audio too large (max 25MB)"), { status: 413 });
  }

  let dir;
  try {
    dir = await mkdtemp(join(tmpdir(), "transcribe-"));
    const inputPath = join(dir, "input");
    const wavPath = join(dir, "audio.wav");
    const outBase = join(dir, "out");

    await writeFile(inputPath, audioBuffer);
    if (signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });

    try {
      await execFileAsync(
        "ffmpeg",
        [
          "-y",
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          inputPath,
          "-vn",
          "-ar",
          "16000",
          "-ac",
          "1",
          "-c:a",
          "pcm_s16le",
          wavPath,
        ],
        { timeout: 60_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, signal }
      );
    } catch (e) {
      if (signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
      const err = execError("ffmpeg", e);
      throw Object.assign(new Error(err.message), {
        status: e?.code === "ENOENT" || err.status === 504 ? err.status : 400,
      });
    }

    if (signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    await unloadOllamaModels();
    if (signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });

    try {
      await execFileAsync(
        WHISPER_BIN,
        ["-m", WHISPER_MODEL, "-f", wavPath, "-l", language, "-nt", "-otxt", "-of", outBase],
        { timeout: 180_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true, signal }
      );
    } catch (e) {
      if (signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
      const err = execError("whisper-cli", e);
      throw Object.assign(new Error(err.message), { status: err.status });
    }

    if (signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    const raw = (await readFile(`${outBase}.txt`, "utf8")).trim();
    return { raw, text: raw };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
