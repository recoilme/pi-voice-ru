/**
 * pi-voice-ru — Russian dictation for pi on a local GigaAM GGUF model.
 *
 * One shortcut: record, transcribe the whole clip, paste the text into the
 * editor. GigaAM serves the ASR role only (no streaming, no language detect,
 * see README), so there is nothing to stream, chunk or gate: the clip goes in
 * whole and comes back as text in ~1/100 of its duration.
 *
 * The interaction follows pi-voice, because a bare shortcut with no feedback
 * is unusable: one widget slot above the editor carries every visible state
 * (download progress, live level meter, "Transcribing…", the result), Space
 * stops the recording and pastes, and the first press downloads the model
 * instead of failing silently. There is no cancel: Escape belongs to pi
 * (app.interrupt), so a second way to abort was a lie. The shortcut itself is
 * configurable like it was in pi-voice: press it in /voice-setup.
 */
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

type Recorder = import("@handy-computer/recorder").Recorder;
type TranscribeModel = import("transcribe-cpp").TranscribeModel;

const SAMPLE_RATE = 16_000;
const MIN_MS = 300;
const WIDGET = "pi-voice-ru";
const CONFIG_PATH = join(homedir(), ".pi/agent/pi-voice-ru.json");
const HF = "https://huggingface.co";
/** Level bars on the meter; one bar per ~32 ms audio chunk. */
const BARS = 20;
/** The meter repaints at most this often; chunks arrive faster than a screen. */
const PAINT_MS = 50;
/** How long a result or a ready line stays above the editor. */
const HOLD_MS = 6_000;
const BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
/** Key syntax of docs/keybindings.md, so a wrong combo fails here, not at load. */
const MODIFIERS = ["ctrl", "shift", "alt", "super"] as const;
const KEY_ALIASES: Record<string, string> = {
  esc: "escape",
  return: "enter",
  pageup: "pageUp",
  pagedown: "pageDown",
};
const NAMED_KEYS = new Set([
  "escape", "esc", "enter", "return", "tab", "space", "backspace", "delete", "insert", "clear",
  "home", "end", "pageup", "pagedown", "up", "down", "left", "right",
  "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
]);
const SYMBOL_KEYS = new Set("`-=[]\\;',./!@#$%^&*()_+|~{}:<>?".split(""));

type ModelEntry = { repo: string; file: string; sha256: string; bytes: number };

/**
 * GigaAM GGUFs that transcribe.cpp loads. `multilingual` is the base v2 model
 * (21 languages, language-conditioned RNN-T); the other two are Russian-only
 * fine-tunes and stay as an option. Base v4 quants score the same (README bench).
 */
const MODELS: Record<string, ModelEntry> = {
  multilingual: {
    repo: "handy-computer/gigaam-multilingual-v2-e2e-rnnt-gguf",
    file: "gigaam-multilingual-v2-e2e-rnnt-Q8_0.gguf",
    sha256: "7918692c4479aef98a73df426df7d0487919676880f5ce667d8c484413cfaf03",
    bytes: 827_548_800,
  },
  dev: {
    repo: "alesha-pro/GigaAM-Dev-GGUF",
    file: "GigaAM-Dev-Q8_0.gguf",
    sha256: "058bf20a7e3ad2184b25178aa4ec00fcaf6f7622d4563641521d0e98f6b7448b",
    bytes: 255_076_352,
  },
  "dev-10k": {
    repo: "alesha-pro/GigaAM-Dev-GGUF",
    file: "GigaAM-Dev-10K-Q8_0.gguf",
    sha256: "357dd506d0b4420600d8167e0beccdfceadc522a018622a406a3a03d9d22cc85",
    bytes: 255_076_352,
  },
};

type Config = {
  /** A key of MODELS, a bare .gguf file name inside modelsDir, or an absolute path. */
  model: string;
  modelsDir: string;
  shortcut: string;
  /** An input device id; default is the system microphone. */
  device?: string;
};

const DEFAULTS: Config = {
  model: "multilingual",
  modelsDir: "~/.cache/pi-voice-models",
  shortcut: "ctrl+q",
};

/** What the extension is doing; every key press is routed through it. */
type Phase = "idle" | "setup" | "starting" | "recording" | "transcribing";

function expand(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function readConfig(): Config {
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Partial<Config>;
    return { ...DEFAULTS, ...raw };
  } catch {
    return { ...DEFAULTS };
  }
}

function saveConfig(config: Config): void {
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`);
}

/** The GGUF this config points at, plus its entry when it comes from MODELS. */
function resolveModel(config: Config): { path: string; entry?: ModelEntry } | undefined {
  if (config.model.endsWith(".gguf")) {
    const path = config.model.startsWith("/")
      ? config.model
      : join(expand(config.modelsDir), config.model);
    return { path };
  }
  const entry = MODELS[config.model];
  return entry ? { path: join(expand(config.modelsDir), entry.file), entry } : undefined;
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1_048_576)}`;
}

/** "ctrl+q" → "Ctrl+Q", for the lines the user reads. */
function displayShortcut(shortcut: string): string {
  return shortcut
    .split("+")
    .map((part) => (part.length === 1 ? part.toUpperCase() : `${part[0]!.toUpperCase()}${part.slice(1)}`))
    .join("+");
}

/** Space in plain and Kitty CSI-u form. */
function isStopKey(data: string): boolean {
  return data === " " || data === "\x1b[32u";
}

/** "Ctrl+Shift+X" → "ctrl+shift+x"; undefined unless it is a bindable combo (modifier + key). */
function parseShortcut(raw: string): string | undefined {
  const parts = raw.trim().toLowerCase().split("+");
  const key = parts.pop() ?? "";
  // A modifierless key would swallow ordinary typing, so at least one is required.
  if (parts.length === 0 || new Set(parts).size !== parts.length) return undefined;
  if (!parts.every((part) => (MODIFIERS as readonly string[]).includes(part))) return undefined;
  const bindable =
    /^[a-z0-9]$/.test(key) || NAMED_KEYS.has(key) || (key.length === 1 && SYMBOL_KEYS.has(key));
  if (!bindable) return undefined;
  // Canonical modifier order, so "shift+ctrl+d" and "ctrl+shift+d" stay one string.
  return [
    ...MODIFIERS.filter((modifier) => parts.includes(modifier)),
    KEY_ALIASES[key] ?? key,
  ].join("+");
}

function levelOf(samples: Float32Array): number {
  let sum = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index] ?? 0;
    sum += sample * sample;
  }
  const rms = Math.sqrt(sum / Math.max(1, samples.length));
  // Speech sits around 0.02–0.1 RMS: ×8 fills the meter, the square root curve
  // keeps quiet speech visible instead of pinning everything to the floor.
  return Math.min(1, rms * 8);
}

function blockForLevel(level: number): string {
  const index = Math.min(BLOCKS.length - 1, Math.round(Math.sqrt(level) * (BLOCKS.length - 1)));
  return BLOCKS[index] ?? "▁";
}

function progressBar(fraction: number): string {
  const filled = Math.round(Math.min(1, Math.max(0, fraction)) * BARS);
  return "█".repeat(filled) + "░".repeat(BARS - filled);
}

export default function piVoiceRu(pi: ExtensionAPI): void {
  let config = readConfig();
  let phase: Phase = "idle";
  let recorder: Recorder | undefined;
  let startedAt = 0;
  let elapsedMs = 0;
  let levels: number[] = [];
  let lastPaint = 0;
  let ticker: ReturnType<typeof setInterval> | undefined;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let unlisten: (() => void) | undefined;
  let loaded: { path: string; model: TranscribeModel } | undefined;
  let loading: { path: string; promise: Promise<TranscribeModel> } | undefined;

  /** One widget slot for every state, so the area never jumps between messages. */
  function clearWidget(): void {
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = undefined;
  }

  function setWidget(ctx: ExtensionContext, lines: string[] | undefined): void {
    clearWidget();
    ctx.ui.setWidget(WIDGET, lines);
  }

  function holdWidget(ctx: ExtensionContext, lines: string[], ms = HOLD_MS): void {
    clearWidget();
    ctx.ui.setWidget(WIDGET, lines);
    const timer = setTimeout(() => {
      if (holdTimer !== timer) return;
      holdTimer = undefined;
      ctx.ui.setWidget(WIDGET, undefined);
    }, ms);
    holdTimer = timer;
  }

  function stopTicker(): void {
    if (ticker) clearInterval(ticker);
    ticker = undefined;
  }

  function unlistenKeys(): void {
    unlisten?.();
    unlisten = undefined;
  }

  function meterLines(ctx: ExtensionContext): string[] {
    const theme = ctx.ui.theme;
    const meter = levels.map(blockForLevel).join("");
    const hints = `${theme.fg("dim", "Space")} ${theme.fg("muted", "стоп и вставить")}`;
    return [`${theme.fg("error", "●")} ${theme.fg("muted", formatElapsed(elapsedMs))}  ${theme.fg("accent", meter)}  ${hints}`];
  }

  function paintMeter(ctx: ExtensionContext): void {
    lastPaint = Date.now();
    elapsedMs = Date.now() - startedAt;
    ctx.ui.setWidget(WIDGET, meterLines(ctx));
  }

  /**
   * Load the model once per path. The call that triggers the load is the slow
   * one (~400 ms of mmap and first-inference warm-up), so recording starts it
   * early and the stop path usually finds it ready.
   */
  function getModel(path: string): Promise<TranscribeModel> {
    if (loaded?.path === path) return Promise.resolve(loaded.model);
    if (loading?.path === path) return loading.promise;
    const promise = import("transcribe-cpp")
      .then(({ TranscribeModel }) => TranscribeModel.load(path))
      .then((model) => {
        loaded = { path, model };
        return model;
      })
      .finally(() => {
        if (loading?.promise === promise) loading = undefined;
      });
    loading = { path, promise };
    return promise;
  }

  async function download(ctx: ExtensionContext, entry: ModelEntry, path: string): Promise<void> {
    mkdirSync(dirname(path), { recursive: true });
    const url = `${HF}/${entry.repo}/resolve/main/${entry.file}`;
    const response = await fetch(url, { redirect: "follow" });
    if (!response.ok || !response.body) {
      throw new Error(`download failed: HTTP ${response.status}`);
    }

    const theme = ctx.ui.theme;
    const partial = `${path}.part`;
    const hash = createHash("sha256");
    const out = createWriteStream(partial);
    let bytes = 0;
    // One repaint per whole percent: chunks arrive thousands of times a second.
    let shownPercent = -1;
    try {
      for await (const chunk of Readable.fromWeb(response.body as never)) {
        const buf = chunk as Buffer;
        hash.update(buf);
        bytes += buf.length;
        if (!out.write(buf)) await once(out, "drain");
        if (!ctx.hasUI) continue;
        const fraction = entry.bytes > 0 ? bytes / entry.bytes : 0;
        const percent = Math.floor(fraction * 100);
        if (percent === shownPercent) continue;
        shownPercent = percent;
        ctx.ui.setWidget(WIDGET, [
          `${theme.fg("muted", "Скачиваю")} ${theme.fg("text", entry.file)}  ${theme.fg("accent", progressBar(fraction))}  ${theme.fg("muted", `${percent}% · ${megabytes(bytes)}/${megabytes(entry.bytes)} МБ`)}`,
        ]);
      }
      out.end();
      await once(out, "finish");
      if (ctx.hasUI) {
        ctx.ui.setWidget(WIDGET, [
          `${theme.fg("muted", "Проверяю sha256")} ${theme.fg("text", entry.file)}  ${theme.fg("accent", progressBar(1))}`,
        ]);
      }
    } catch (error) {
      out.destroy();
      rmSync(partial, { force: true });
      throw error;
    }

    const digest = hash.digest("hex");
    if (digest !== entry.sha256) {
      rmSync(partial, { force: true });
      throw new Error(`sha256 mismatch: got ${digest}`);
    }
    renameSync(partial, path);
  }

  function readyLines(ctx: ExtensionContext): string[] {
    const theme = ctx.ui.theme;
    return [
      `${theme.fg("success", "✓")} Pi Voice готов · ${theme.fg("accent", displayShortcut(config.shortcut))} — говорить`,
      `${theme.fg("accent", "/voice-setup")} ${theme.fg("muted", "настройки, кнопка, модель")}`,
    ];
  }

  function setupFacts(): Array<[string, string]> {
    const target = resolveModel(config);
    const present = target ? existsSync(target.path) : false;
    return [
      ["config", CONFIG_PATH],
      ["model", `${config.model} → ${target?.path ?? "?"}`],
      ["state", present && target ? `есть, ${megabytes(statSync(target.path).size)} МБ` : "нет, скачаю по первому нажатию"],
      ["device", config.device ?? "системный микрофон"],
      ["кнопка", `${displayShortcut(config.shortcut)} — говорить · Space — стоп и вставить`],
    ];
  }

  function setupLines(ctx: ExtensionContext): string[] {
    const theme = ctx.ui.theme;
    return setupFacts().map(([key, value]) => `${theme.fg("muted", key.padEnd(7))} ${value}`);
  }

  function setupText(): string {
    return ["pi-voice-ru", ...setupFacts().map(([key, value]) => `${key.padEnd(7)} ${value}`)].join("\n");
  }

  /** Downloads the model on first use; true when the caller may start recording. */
  async function ensureModel(ctx: ExtensionContext): Promise<boolean> {
    const target = resolveModel(config);
    if (!target) {
      ctx.ui.notify(`pi-voice-ru: неизвестная модель "${config.model}" в ${CONFIG_PATH}`, "error");
      return false;
    }
    if (existsSync(target.path)) return true;
    if (!target.entry) {
      ctx.ui.notify(
        `pi-voice-ru: нет файла модели ${target.path}. Скачайте его вручную или выберите модель: /voice-model`,
        "error",
      );
      return false;
    }

    phase = "setup";
    const theme = ctx.ui.theme;
    ctx.ui.setWidget(WIDGET, [
      `${theme.fg("muted", "Нужна модель для диктовки:")} ${target.entry.file} · ${megabytes(target.entry.bytes)} МБ`,
    ]);
    const confirmed = await ctx.ui.confirm(
      "Скачать модель GigaAM?",
      `${target.entry.file} · ${megabytes(target.entry.bytes)} МБ из ${target.entry.repo}\n${target.path}`,
    );
    if (!confirmed) {
      phase = "idle";
      holdWidget(ctx, setupLines(ctx));
      return false;
    }

    try {
      await download(ctx, target.entry, target.path);
    } catch (error) {
      phase = "idle";
      holdWidget(ctx, [
        `${theme.fg("error", "✗")} не скачалось: ${error instanceof Error ? error.message : String(error)}`,
      ], 10_000);
      return false;
    }
    saveConfig(config);
    phase = "idle";
    // The user pressed the shortcut a download ago; show what to press now
    // instead of starting to record while they are away from the keyboard.
    holdWidget(ctx, readyLines(ctx), 10_000);
    void getModel(target.path).catch(() => undefined);
    return false;
  }

  async function startRecording(ctx: ExtensionContext): Promise<void> {
    const target = resolveModel(config);
    if (!target) return;
    phase = "starting";
    // Paint before the first await: on a cold press the module import and the
    // device lookup cost enough that a bare press looks like nothing happened.
    ctx.ui.setWidget(WIDGET, [ctx.ui.theme.fg("muted", "Открываю микрофон…")]);
    await new Promise<void>((resolve) => setImmediate(resolve));

    let opened: Recorder;
    try {
      const rec = await import("@handy-computer/recorder");
      if (rec.permissionStatus() === "denied") {
        phase = "idle";
        ctx.ui.setWidget(WIDGET, undefined);
        ctx.ui.notify(
          "pi-voice-ru: нет доступа к микрофону. Разрешите его в System Settings → Privacy & Security → Microphone и нажмите снова.",
          "error",
        );
        return;
      }
      opened = await rec.Recorder.open({
        device: config.device,
        sampleRate: SAMPLE_RATE,
        channels: "mono",
        framesPerChunk: 512,
        onChunk: (chunk) => {
          if (phase !== "recording") return;
          levels.push(levelOf(chunk.samples));
          if (levels.length > BARS) levels.shift();
          if (Date.now() - lastPaint < PAINT_MS) return;
          paintMeter(ctx);
        },
        onFailure: (error) => {
          if (phase !== "recording") return;
          ctx.ui.notify(`pi-voice-ru: микрофон остановился: ${error.message}`, "error");
          void stopAndTranscribe(ctx);
        },
      });
      opened.start();
    } catch (error) {
      phase = "idle";
      ctx.ui.setWidget(WIDGET, undefined);
      ctx.ui.notify(
        `pi-voice-ru: не открывается микрофон: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
      return;
    }

    recorder = opened;
    phase = "recording";
    startedAt = Date.now();
    elapsedMs = 0;
    levels = [];
    lastPaint = 0;
    paintMeter(ctx);
    stopTicker();
    ticker = setInterval(() => {
      if (phase === "recording") paintMeter(ctx);
    }, 200);
    listenKeys(ctx);
    // Warm the model up while the user talks, not after.
    if (existsSync(target.path)) void getModel(target.path).catch(() => undefined);
  }

  function listenKeys(ctx: ExtensionContext): void {
    unlistenKeys();
    if (ctx.mode !== "tui") return;
    unlisten = ctx.ui.onTerminalInput((data) => {
      if (phase === "recording") {
        if (isStopKey(data)) {
          void stopAndTranscribe(ctx);
          return { consume: true };
        }
        return;
      }
    });
  }

  async function stopAndTranscribe(ctx: ExtensionContext): Promise<void> {
    const active = recorder;
    recorder = undefined;
    const wasRecording = phase === "recording";
    stopTicker();
    unlistenKeys();
    if (!active || !wasRecording) {
      phase = "idle";
      ctx.ui.setWidget(WIDGET, undefined);
      await active?.close().catch(() => undefined);
      return;
    }

    phase = "transcribing";
    const theme = ctx.ui.theme;
    ctx.ui.setWidget(WIDGET, [`${theme.fg("muted", "Распознаю…")}`]);

    const target = resolveModel(config);
    let warning: string | undefined;
    try {
      const recording = await active.stop();
      await active.close().catch(() => undefined);
      const pcm = recording.samples;
      const audioMs = (pcm.length / SAMPLE_RATE) * 1000;
      if (recording.endReason.kind === "recorderFailed") {
        warning = `микрофон остановился: ${recording.endReason.error.message}`;
        if (pcm.length === 0) throw new Error(warning);
      }
      if (audioMs < MIN_MS) {
        phase = "idle";
        holdWidget(ctx, [`${theme.fg("warning", "слишком коротко")} — нажмите ${theme.fg("accent", displayShortcut(config.shortcut))} и говорите`], 3_000);
        return;
      }
      if (!target) throw new Error(`неизвестная модель "${config.model}"`);

      const model = await getModel(target.path);
      const started = performance.now();
      const { text } = await model.transcribe(pcm);
      const took = Math.round(performance.now() - started);
      const trimmed = text.trim();
      phase = "idle";
      if (!trimmed) {
        holdWidget(ctx, [
          `${theme.fg("warning", "речи не слышно")} · ${formatSeconds(audioMs)} аудио`,
        ], 3_000);
        if (warning) ctx.ui.notify(`pi-voice-ru: ${warning}`, "warning");
        return;
      }
      ctx.ui.pasteToEditor(trimmed);
      holdWidget(ctx, [
        `${theme.fg("success", "✓")} ${formatSeconds(audioMs)} аудио → ${took} ms`,
        ...(warning ? [theme.fg("warning", `микрофон остановился: ${warning}`)] : []),
      ]);
    } catch (error) {
      phase = "idle";
      holdWidget(ctx, [
        `${theme.fg("error", "✗")} ${error instanceof Error ? error.message : String(error)}`,
      ], 8_000);
    }
  }

  /** Every entry point: one press starts, Space or the same key again stops. */
  async function toggle(ctx: ExtensionContext): Promise<void> {
    switch (phase) {
      case "starting":
      case "setup":
      case "transcribing":
        return;
      case "recording":
        await stopAndTranscribe(ctx);
        return;
      default:
        break;
    }
    clearWidget();
    if (!(await ensureModel(ctx))) return;
    await startRecording(ctx);
  }

  /**
   * Records the shortcut by pressing it, the way pi-voice did: the combo is read
   * from raw terminal input, so there is no string to mistype.
   */
  async function chooseShortcut(ctx: ExtensionCommandContext): Promise<string | undefined> {
    if (ctx.mode !== "tui") return undefined;
    const { parseKey, truncateToWidth } = await import("@earendil-works/pi-tui");
    const picked = await ctx.ui.custom<string | null>((tui, theme, keybindings, done) => {
      let error: string | undefined;
      let proposed: { shortcut: string; conflicts: string[] } | undefined;

      // Pi resolves its own bindings here; shortcuts of other extensions are
      // only known to pi itself, which reports them on reload.
      const conflictsFor = (shortcut: string): string[] => {
        const names: string[] = [];
        for (const [id, keys] of Object.entries(keybindings.getResolvedBindings())) {
          const list: string[] = Array.isArray(keys) ? [...keys] : keys ? [keys] : [];
          if (!list.includes(shortcut)) continue;
          names.push(keybindings.getDefinition(id as never)?.description ?? id);
        }
        return names;
      };

      return {
        render: (width) => {
          const lines = [
            theme.fg("accent", "Кнопка диктовки"),
            theme.fg("muted", `сейчас ${displayShortcut(config.shortcut)}`),
            "",
            proposed
              ? `${theme.fg("success", displayShortcut(proposed.shortcut))} · Enter — сохранить · другая комбинация — заменить`
              : theme.fg("muted", error ?? "нажмите комбинацию: модификатор + клавиша"),
            ...(proposed?.conflicts.map((name) =>
              theme.fg("warning", `⚠ pi уже занял эту кнопку: ${name}`),
            ) ?? []),
            "",
            theme.fg("dim", "Esc — отмена"),
          ];
          return lines.map((line) => truncateToWidth(` ${line}`, width, ""));
        },

        handleInput: (data) => {
          const parsed = parseKey(data);
          if (parsed === "escape") {
            done(null);
            return;
          }
          if (parsed === "enter") {
            if (proposed) done(proposed.shortcut);
            return;
          }
          if (!parsed) return;
          const shortcut = parseShortcut(parsed);
          error = shortcut
            ? undefined
            : `${parsed} не подходит: нужен модификатор (ctrl/alt/shift/super) и клавиша`;
          proposed = shortcut ? { shortcut, conflicts: conflictsFor(shortcut) } : undefined;
          tui.requestRender();
        },

        invalidate: () => {},
      };
    });
    return picked ?? undefined;
  }

  async function chooseModel(ctx: ExtensionCommandContext): Promise<void> {
    const names = Object.keys(MODELS);
    const labels = names.map(
      (name) => `${name}${name === config.model ? " (текущая)" : ""} · ${MODELS[name].file}`,
    );
    const chosen = await ctx.ui.select("Модель диктовки", labels);
    const key = chosen ? names[labels.indexOf(chosen)] : undefined;
    if (!key || key === config.model) return;

    config = { ...readConfig(), model: key };
    saveConfig(config);
    const target = resolveModel(config);
    if (!target) return;
    if (!existsSync(target.path)) {
      // Same first-run path as the shortcut: consent, progress, done line.
      await ensureModel(ctx);
      return;
    }
    ctx.ui.notify(`pi-voice-ru: модель → ${key}`, "info");
    void getModel(target.path).catch(() => undefined);
  }

  /** `/voice-setup`: the config facts, then the same two settings pi-voice had. */
  async function setup(ctx: ExtensionCommandContext): Promise<void> {
    config = readConfig();
    if (!resolveModel(config)) {
      ctx.ui.notify(`pi-voice-ru: неизвестная модель "${config.model}" в ${CONFIG_PATH}`, "error");
      return;
    }
    // The notice keeps the answer visible even when a dialog covers the widget.
    ctx.ui.notify(setupText(), "info");
    if (ctx.mode !== "tui") {
      // No menu outside the TUI, but the download still belongs here.
      const target = resolveModel(config);
      if (target && !existsSync(target.path)) await ensureModel(ctx);
      return;
    }

    let reload = false;
    for (;;) {
      const target = resolveModel(config);
      const present = target ? existsSync(target.path) : false;
      const rows = [
        `Кнопка      ${displayShortcut(config.shortcut)}`,
        `Модель      ${config.model}${present ? "" : " · файла нет"}`,
        "Закрыть",
      ];
      const choice = await ctx.ui.select("Pi Voice — настройки", rows);
      if (!choice || choice === "Закрыть") break;

      if (choice === rows[0]) {
        const shortcut = await chooseShortcut(ctx);
        if (!shortcut || shortcut === config.shortcut) continue;
        config = { ...readConfig(), shortcut };
        saveConfig(config);
        ctx.ui.notify(`pi-voice-ru: кнопка → ${displayShortcut(shortcut)}`, "info");
        reload = true;
        continue;
      }
      await chooseModel(ctx);
    }

    holdWidget(ctx, setupLines(ctx), 10_000);
    // Shortcuts are bound at load time, so a new one only works after a reload.
    if (reload) await ctx.reload();
  }

  try {
    pi.registerShortcut(config.shortcut as never, {
      description: "Диктовка GigaAM: начать/закончить запись",
      handler: (ctx) => toggle(ctx),
    });
  } catch (error) {
    // A bad shortcut in the config must not take the whole extension down.
    pi.on("session_start", (_event, ctx) => {
      ctx.ui.notify(
        `pi-voice-ru: шорткат "${config.shortcut}" не принят, используйте /voice (${error instanceof Error ? error.message : error})`,
        "warning",
      );
    });
  }

  pi.registerCommand("voice", {
    description: "Начать или закончить диктовку",
    handler: (_args, ctx) => toggle(ctx),
  });

  pi.registerCommand("voice-setup", {
    description: "Настройки диктовки: кнопка, модель, конфиг",
    handler: (_args, ctx) => setup(ctx),
  });

  pi.registerCommand("voice-model", {
    description: "Показать или переключить модель диктовки",
    handler: async (args, ctx) => {
      const key = args.trim();
      const width = Math.max(...Object.keys(MODELS).map((name) => name.length));
      const list = Object.entries(MODELS)
        .map(([name, entry]) => `${name === config.model ? "*" : " "} ${name.padEnd(width)} ${entry.file}`)
        .join("\n");

      if (!key) {
        if (ctx.mode === "tui") return chooseModel(ctx);
        ctx.ui.notify(`model    ${config.model} → ${resolveModel(config)?.path ?? "?"}\n${list}`, "info");
        return;
      }
      if (!MODELS[key] && !key.endsWith(".gguf")) {
        ctx.ui.notify(`pi-voice-ru: нет модели "${key}"\n${list}`, "warning");
        return;
      }

      config = { ...readConfig(), model: key };
      saveConfig(config);
      const target = resolveModel(config);
      const ready = target ? existsSync(target.path) : false;
      ctx.ui.notify(
        ready
          ? `pi-voice-ru: модель → ${key}`
          : `pi-voice-ru: модель → ${key} · файла нет, нажмите ${displayShortcut(config.shortcut)} или /voice-setup`,
        ready ? "info" : "warning",
      );
    },
  });

  pi.on("session_start", (_event, ctx) => {
    config = readConfig();
    const target = resolveModel(config);
    if (!target) return;
    if (!existsSync(target.path)) {
      ctx.ui.notify(
        `pi-voice-ru: модель не скачана · ${displayShortcut(config.shortcut)} — скачать и говорить, или /voice-setup`,
        "warning",
      );
      return;
    }
    // Warm-up in the background: the first shortcut press then costs nothing.
    void getModel(target.path).catch(() => undefined);
  });

  pi.on("session_shutdown", async () => {
    stopTicker();
    unlistenKeys();
    clearWidget();
    phase = "idle";
    await recorder?.close().catch(() => undefined);
    recorder = undefined;
  });
}
