/**
 * Narration: speak each beat's line with a local speech engine, fit the storyboard so
 * every line has room, then mix one loudness-normalised narration track.
 *
 * Engines are DemoPilot's own local tools, run with an argv array (never a shell) and a
 * minimal environment. Text reaches them through files, never as command-line options.
 * Nothing is sent over the network.
 */
import { existsSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Beat, VoiceEngineId } from '@demopilot/contracts';
import { DemoPilotError, clipDurationMs, findExecutable } from '@demopilot/core';
import { measureLoudness, probe, runProcess } from './ffmpeg.js';
import { transitionSeconds } from './compose.js';

/** Loudness targets for YouTube / Instagram-style delivery. */
export const LOUDNESS = {
  integratedLufs: -14,
  /** Ceiling for the mix. AAC encoding adds ~0.5–1 dB of inter-sample overshoot. */
  truePeakDb: -2,
  /** What the delivered file must meet. */
  maxTruePeakDb: -1,
  toleranceLu: 1.5,
};

/** Timing of a line inside its beat. */
export const NARRATION_TIMING = {
  /** Pause after the beat (or its transition) starts. */
  leadMs: 150,
  /** Breath before the next beat. */
  gapMs: 350,
  /** Fastest a line may be sped up to fit. */
  maxTempo: 1.2,
  /** Slowest a recording may be played so a line fits. */
  minClipSpeed: 0.75,
  /** Room reserved for a transition when lengthening a beat. */
  transitionMs: 400,
} as const;

export interface VoiceEngine {
  readonly id: VoiceEngineId;
  readonly voice: string;
  /** Synthesise each line to `out` (any format FFmpeg reads). */
  synthesize(
    lines: readonly { readonly text: string; readonly out: string }[],
    workDir: string,
    signal?: AbortSignal,
  ): Promise<{ version?: string }>;
}

export interface VoiceEngineStatus {
  readonly id: VoiceEngineId;
  readonly available: boolean;
  readonly detail: string;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Only what the engines need: no keys or tokens from the user's shell. */
function childEnv(env: Env): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'SYSTEMROOT'];
  const out: NodeJS.ProcessEnv = {};
  for (const k of keep) if (env[k] !== undefined) out[k] = env[k];
  out['LANG'] ??= 'en_US.UTF-8';
  return out;
}

/** Where Kokoro lives. Override with DEMOPILOT_KOKORO_DIR / DEMOPILOT_KOKORO_PYTHON. */
export function kokoroPaths(env: Env = process.env): {
  dir: string;
  python: string;
  model: string;
  voices: string;
} {
  const dir = env['DEMOPILOT_KOKORO_DIR'] ?? join(homedir(), '.cache', 'demopilot', 'kokoro');
  const python =
    env['DEMOPILOT_KOKORO_PYTHON'] ??
    (process.platform === 'win32'
      ? join(dir, 'venv', 'Scripts', 'python.exe')
      : join(dir, 'venv', 'bin', 'python'));
  return {
    dir,
    python,
    model: join(dir, 'kokoro-v1.0.onnx'),
    voices: join(dir, 'voices-v1.0.bin'),
  };
}

const HELPER = fileURLToPath(new URL('../python/kokoro_tts.py', import.meta.url));

export const DEFAULT_VOICES: Readonly<Record<VoiceEngineId, string>> = {
  kokoro: 'af_heart',
  say: 'system default',
  'espeak-ng': 'en-us',
};

function kokoroEngine(voice: string, env: Env): VoiceEngine {
  const paths = kokoroPaths(env);
  return {
    id: 'kokoro',
    voice,
    async synthesize(lines, workDir, signal) {
      const jobPath = join(workDir, 'kokoro-job.json');
      await writeFile(
        jobPath,
        JSON.stringify({
          model: paths.model,
          voices: paths.voices,
          voice,
          speed: 1,
          lang: 'en-us',
          lines,
        }),
      );
      const { stdout } = await runProcess(paths.python, ['-I', HELPER, jobPath], {
        env: childEnv(env),
        errorCode: 'NARRATION_FAILED',
        timeoutMs: 10 * 60_000,
        ...(signal ? { signal } : {}),
      });
      const last = stdout.trim().split('\n').at(-1) ?? '';
      try {
        const v = (JSON.parse(last) as { version?: unknown }).version;
        return typeof v === 'string' ? { version: `kokoro-onnx ${v}` } : {};
      } catch {
        return {};
      }
    },
  };
}

function sayEngine(voice: string | undefined, env: Env): VoiceEngine {
  return {
    id: 'say',
    voice: voice ?? DEFAULT_VOICES.say,
    async synthesize(lines, workDir, signal) {
      for (const [i, line] of lines.entries()) {
        const text = join(workDir, `say-${i}.txt`);
        await writeFile(text, line.text);
        await runProcess('say', [...(voice ? ['-v', voice] : []), '-o', line.out, '-f', text], {
          env: childEnv(env),
          errorCode: 'NARRATION_FAILED',
          ...(signal ? { signal } : {}),
        });
      }
      return {};
    },
  };
}

function espeakEngine(voice: string, env: Env): VoiceEngine {
  return {
    id: 'espeak-ng',
    voice,
    async synthesize(lines, workDir, signal) {
      for (const [i, line] of lines.entries()) {
        const text = join(workDir, `espeak-${i}.txt`);
        await writeFile(text, line.text);
        await runProcess('espeak-ng', ['-v', voice, '-s', '160', '-w', line.out, '-f', text], {
          env: childEnv(env),
          errorCode: 'NARRATION_FAILED',
          ...(signal ? { signal } : {}),
        });
      }
      return {};
    },
  };
}

const ORDER: readonly VoiceEngineId[] = ['kokoro', 'say', 'espeak-ng'];

/** Which engines work here, best first. Kokoro is checked by importing it. */
export async function detectVoiceEngines(env: Env = process.env): Promise<VoiceEngineStatus[]> {
  const path = env['PATH'] ?? '';
  const k = kokoroPaths(env);
  let kokoro: VoiceEngineStatus;
  if (!existsSync(k.python) || !existsSync(k.model) || !existsSync(k.voices)) {
    kokoro = {
      id: 'kokoro',
      available: false,
      detail: `not set up in ${k.dir} (see docs/narration.md)`,
    };
  } else {
    kokoro = await runProcess(k.python, ['-I', '-c', 'import kokoro_onnx, soundfile'], {
      env: childEnv(env),
      timeoutMs: 60_000,
      errorCode: 'NARRATION_FAILED',
    }).then(
      () => ({ id: 'kokoro' as const, available: true, detail: k.dir }),
      () => ({
        id: 'kokoro' as const,
        available: false,
        detail: `${k.python} cannot import kokoro_onnx and soundfile`,
      }),
    );
  }
  const say = await findExecutable('say', path);
  const espeak = await findExecutable('espeak-ng', path);
  return [
    kokoro,
    { id: 'say', available: !!say, detail: say ?? 'not found (macOS only)' },
    { id: 'espeak-ng', available: !!espeak, detail: espeak ?? 'not found on PATH' },
  ];
}

/**
 * The engine to use. 'auto' picks the best available one and returns undefined when there
 * is none; a named engine that is not available is an error.
 */
export async function createVoiceEngine(options: {
  readonly engine: 'auto' | VoiceEngineId;
  readonly voice?: string;
  readonly env?: Env;
}): Promise<VoiceEngine | undefined> {
  const env = options.env ?? process.env;
  const status = await detectVoiceEngines(env);
  const pick =
    options.engine === 'auto'
      ? ORDER.find((id) => status.find((s) => s.id === id)?.available)
      : options.engine;
  if (!pick) return undefined;
  const s = status.find((x) => x.id === pick);
  if (!s?.available) {
    throw new DemoPilotError(
      'NARRATION_UNAVAILABLE',
      `Speech engine ${pick} is not available: ${s?.detail ?? 'unknown'}.`,
    );
  }
  if (options.voice !== undefined && !/^[\w .()-]{1,40}$/.test(options.voice)) {
    throw new DemoPilotError('NARRATION_UNAVAILABLE', `Invalid voice name: ${options.voice}`);
  }
  if (pick === 'kokoro') return kokoroEngine(options.voice ?? DEFAULT_VOICES.kokoro, env);
  if (pick === 'say') return sayEngine(options.voice, env);
  return espeakEngine(options.voice ?? DEFAULT_VOICES['espeak-ng'], env);
}

export interface Placement {
  /** Index of the beat in the (fitted) storyboard. */
  readonly index: number;
  readonly startMs: number;
  /** Spoken length after the tempo change. */
  readonly durationMs: number;
  readonly tempo: number;
}

/** Start of each beat in the final video (transitions overlap neighbouring beats). */
export function beatStartsMs(beats: readonly Beat[]): number[] {
  const starts: number[] = [];
  let t = 0;
  beats.forEach((b, i) => {
    t -= transitionSeconds(beats, i) * 1000;
    starts.push(Math.round(t));
    t += b.durationMs;
  });
  return starts;
}

/**
 * Give every spoken line room in its beat.
 *
 * - Cards and stills are lengthened.
 * - Recordings are slowed down, but not below 0.75×.
 * - Lines that still do not fit are sped up, up to 1.2×.
 * - Whatever remains is reported as a warning, not cut.
 */
export function fitNarration(
  beats: readonly Beat[],
  lineMs: ReadonlyMap<number, number>,
): { beats: Beat[]; placements: Placement[]; warnings: string[] } {
  const T = NARRATION_TIMING;
  const fitted: Beat[] = beats.map((b) => ({ ...b }));
  fitted.forEach((beat, i) => {
    const L = lineMs.get(i);
    if (!L) return;
    const inT = i > 0 && beat.transitionIn !== 'cut' ? T.transitionMs : 0;
    const outT = fitted[i + 1] && fitted[i + 1]?.transitionIn !== 'cut' ? T.transitionMs : 0;
    const need = Math.ceil(inT + T.leadMs + L + T.gapMs + outT);
    if (beat.durationMs >= need) return;
    if (beat.visual.type === 'clip') {
      const span = beat.visual.endMs - beat.visual.startMs;
      const speed = Math.max(T.minClipSpeed, Math.floor((span / need) * 100) / 100);
      if (speed < beat.visual.speed) {
        const visual = { ...beat.visual, speed };
        fitted[i] = { ...beat, visual, durationMs: clipDurationMs(visual) };
      }
    } else {
      fitted[i] = { ...beat, durationMs: Math.min(20_000, need) };
    }
  });

  const starts = beatStartsMs(fitted);
  const placements: Placement[] = [];
  const warnings: string[] = [];
  let prevEnd = 0;
  fitted.forEach((beat, i) => {
    const L = lineMs.get(i);
    if (!L) return;
    const start0 = starts[i] ?? 0;
    const start = Math.max(
      start0 + transitionSeconds(fitted, i) * 1000 + T.leadMs,
      prevEnd + T.leadMs,
    );
    const end = start0 + beat.durationMs - transitionSeconds(fitted, i + 1) * 1000 - T.gapMs;
    const room = Math.max(1, end - start);
    const tempo = L > room ? Math.min(T.maxTempo, L / room) : 1;
    const spokenMs = Math.round(L / tempo);
    if (spokenMs > room + 20) {
      warnings.push(
        `Narration on ${beat.id} runs ${spokenMs - Math.round(room)} ms past its beat; shorten the line or lengthen the beat.`,
      );
    }
    placements.push({
      index: i,
      startMs: Math.round(start),
      durationMs: spokenMs,
      tempo: Math.round(tempo * 1000) / 1000,
    });
    prevEnd = start + spokenMs;
  });
  return { beats: fitted, placements, warnings };
}

const quiet = ['-hide_banner', '-loglevel', 'error'] as const;

/**
 * Turn an engine's output into a trimmed 48 kHz mono WAV: the silence engines put around
 * a line would throw the timing off.
 */
export async function cleanLine(
  input: string,
  output: string,
  signal?: AbortSignal,
): Promise<number> {
  const trim = 'silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.02';
  await runProcess(
    'ffmpeg',
    [
      ...quiet,
      '-i',
      input,
      '-af',
      `${trim},areverse,${trim},areverse,aresample=48000`,
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      '-y',
      output,
    ],
    { errorCode: 'NARRATION_FAILED', ...(signal ? { signal } : {}) },
  );
  return (await probe(output)).durationMs;
}

/** ffmpeg argv that places each line at its start, sped up where needed, over silence. */
export function mixArgs(
  lines: readonly { readonly path: string; readonly placement: Placement }[],
  totalMs: number,
  output: string,
): string[] {
  const graph = lines.map(({ placement: p }, k) => {
    const tempo = p.tempo !== 1 ? `atempo=${p.tempo},` : '';
    return `[${k}:a]aresample=48000,${tempo}adelay=${p.startMs}:all=1[l${k}]`;
  });
  const labels = lines.map((_l, k) => `[l${k}]`).join('');
  graph.push(
    `${labels}amix=inputs=${lines.length}:normalize=0:dropout_transition=0,apad,atrim=0:${(totalMs / 1000).toFixed(3)}[mix]`,
  );
  return [
    ...quiet,
    ...lines.flatMap((l) => ['-i', l.path]),
    '-filter_complex',
    graph.join(';'),
    '-map',
    '[mix]',
    '-ac',
    '1',
    '-c:a',
    'pcm_s16le',
    '-y',
    output,
  ];
}

/** Two-pass EBU R128 normalisation (default -14 LUFS), true peak ≤ -2 dBTP before encoding. */
export async function normalizeLoudness(
  input: string,
  output: string,
  signal?: AbortSignal,
  target: number = LOUDNESS.integratedLufs,
): Promise<{ integratedLufs: number; truePeakDb: number }> {
  const m = await measureLoudness(input, signal);
  const filter =
    `loudnorm=I=${target}:TP=${LOUDNESS.truePeakDb}:LRA=11` +
    `:measured_I=${m.integrated}:measured_TP=${m.truePeak}:measured_LRA=${m.lra}` +
    `:measured_thresh=${m.threshold}:offset=${m.offset}:linear=true,aresample=48000`;
  await runProcess(
    'ffmpeg',
    [...quiet, '-i', input, '-af', filter, '-ac', '2', '-c:a', 'pcm_s16le', '-y', output],
    { errorCode: 'NARRATION_FAILED', ...(signal ? { signal } : {}) },
  );
  let after = await measureLoudness(output, signal);
  // Speech with long pauses can stop short of the target in linear mode: correct the gain
  // once, with a limiter below the true-peak ceiling.
  const delta = target - after.integrated;
  if (Math.abs(delta) > 0.5) {
    const corrected = `${output}.gain.wav`;
    const limit = (10 ** ((LOUDNESS.truePeakDb - 1) / 20)).toFixed(4);
    await runProcess(
      'ffmpeg',
      [
        ...quiet,
        '-i',
        output,
        '-af',
        `volume=${delta.toFixed(2)}dB,alimiter=limit=${limit}:level=false:attack=1:release=50,aresample=48000`,
        '-c:a',
        'pcm_s16le',
        '-y',
        corrected,
      ],
      { errorCode: 'NARRATION_FAILED', ...(signal ? { signal } : {}) },
    );
    await rename(corrected, output);
    after = await measureLoudness(output, signal);
  }
  return { integratedLufs: after.integrated, truePeakDb: after.truePeak };
}

/** Lay the narration under a finished video. The picture is copied, not re-encoded. */
export function muxArgs(video: string, audio: string, output: string): string[] {
  return [
    ...quiet,
    '-i',
    video,
    '-i',
    audio,
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c:v',
    'copy',
    '-af',
    'apad',
    '-shortest',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-movflags',
    '+faststart',
    '-y',
    output,
  ];
}
