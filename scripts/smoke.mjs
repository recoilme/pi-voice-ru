#!/usr/bin/env node
/**
 * Smoke test: load the configured model and transcribe one clip.
 * Usage: node scripts/smoke.mjs [audio-file]   (default: a phrase synthesised with `say`)
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { TranscribeModel } from "transcribe-cpp";

const MODELS = {
  dev: "GigaAM-Dev-Q8_0.gguf",
  "dev-10k": "GigaAM-Dev-10K-Q8_0.gguf",
};
const SAMPLE_RATE = 16000;

const expand = (path) => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

function config() {
  try {
    return JSON.parse(readFileSync(join(homedir(), ".pi/agent/pi-voice-ru.json"), "utf8"));
  } catch {
    return {};
  }
}

const cfg = { model: "dev", modelsDir: "~/.cache/pi-voice-models", ...config() };
const modelPath = cfg.model.endsWith(".gguf")
  ? cfg.model.startsWith("/")
    ? cfg.model
    : join(expand(cfg.modelsDir), cfg.model)
  : join(expand(cfg.modelsDir), MODELS[cfg.model] ?? MODELS.dev);

if (!existsSync(modelPath)) {
  console.error(`model not found: ${modelPath}\nrun /giga-setup inside pi`);
  process.exit(1);
}

/** Any audio file → the exact shape the extension hands to the model: 16 kHz mono float32. */
function toPcm16k(path) {
  const raw = execFileSync("ffmpeg", [
    "-v", "error", "-i", path,
    "-f", "f32le", "-acodec", "pcm_f32le", "-ac", "1", "-ar", String(SAMPLE_RATE), "-",
  ]);
  return new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 4));
}

const input = process.argv[2];
if (input && !existsSync(input)) {
  console.error(`no such file: ${input}`);
  process.exit(1);
}

let source = input;
if (!source) {
  const wav = join(mkdtempSync(join(tmpdir(), "pvr-")), "phrase.wav");
  execFileSync("say", [
    "-v", "Milena", "-o", wav, "--file-format=WAVE", "--data-format=LEF32@16000",
    "Проверь, пожалуйста, метрики Triton за последние семь дней.",
  ]);
  source = wav;
}

const model = await TranscribeModel.load(modelPath);
const device = model.device;
console.log(`model   ${modelPath}`);
console.log(`arch    ${model.arch} · ${model.variant}`);
console.log(`backend ${model.backend} · ${device.name} · ${Math.round(device.memoryTotal / 1_073_741_824)} GiB`);

const pcm = toPcm16k(source);
const seconds = pcm.length / SAMPLE_RATE;
const started = performance.now();
const result = await model.transcribe(pcm);
const ms = Math.round(performance.now() - started);

console.log(`audio   ${seconds.toFixed(2)}s → ${ms} ms (RTF ${(ms / 1000 / seconds).toFixed(3)})`);
console.log(`text    ${result.text.trim() || "<empty>"}`);
