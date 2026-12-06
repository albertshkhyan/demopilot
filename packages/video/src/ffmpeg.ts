import { spawn } from 'node:child_process';
import { DemoPilotError, findExecutable } from '@demopilot/core';

export interface FfmpegStatus {
  readonly available: boolean;
  readonly version?: string;
  readonly missing: readonly string[];
}

/** Filters and encoders the composer needs. */
const REQUIRED = ['xfade', 'zoompan', 'overlay', 'gblur', 'tile', 'concat'] as const;

export interface ProcessOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Environment for the child; default: inherit. */
  readonly env?: NodeJS.ProcessEnv;
  /** Error code when the process fails. Default COMPOSE_FAILED. */
  readonly errorCode?: 'COMPOSE_FAILED' | 'NARRATION_FAILED';
}

/**
 * Run one of DemoPilot's own tools (FFmpeg, a speech engine) with an argv array, never a
 * shell. Resolves with stdout and stderr.
 */
export function runProcess(
  executable: string,
  args: readonly string[],
  options: ProcessOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const code = options.errorCode ?? 'COMPOSE_FAILED';
  const name = executable.split('/').at(-1) ?? executable;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(options.env ? { env: options.env } : {}),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => {
      stderr = (stderr + c.toString()).slice(-64_000);
    });
    const kill = (): void => void child.kill('SIGKILL');
    const timer = setTimeout(kill, options.timeoutMs ?? 10 * 60_000);
    options.signal?.addEventListener('abort', kill, { once: true });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new DemoPilotError(code, `${name} could not start: ${error.message}`));
    });
    child.on('close', (exit, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', kill);
      if (exit === 0) resolve({ stdout, stderr });
      else {
        // Drop ffmpeg's generic shutdown lines so the actual cause stays visible.
        const lines = stderr
          .trim()
          .split('\n')
          .filter((l) => !/Task finished with error|Terminating thread with error/.test(l))
          .slice(-8)
          .join('\n');
        reject(new DemoPilotError(code, `${name} failed (${exit ?? signal ?? '?'}):\n${lines}`));
      }
    });
  });
}

/** Run FFmpeg or ffprobe. Resolves with stdout. */
export async function runTool(
  command: 'ffmpeg' | 'ffprobe',
  args: readonly string[],
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  return (await runProcess(command, args, options)).stdout;
}

/** Integrated loudness (LUFS) and true peak (dBTP) of a file's audio, measured by FFmpeg. */
export async function measureLoudness(
  path: string,
  signal?: AbortSignal,
): Promise<{
  integrated: number;
  truePeak: number;
  lra: number;
  threshold: number;
  offset: number;
}> {
  const { stderr } = await runProcess(
    'ffmpeg',
    [
      '-hide_banner',
      '-nostats',
      '-i',
      path,
      '-map',
      '0:a:0',
      '-af',
      'loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json',
      '-f',
      'null',
      '-',
    ],
    signal ? { signal } : {},
  );
  const json = stderr.slice(stderr.lastIndexOf('{'), stderr.lastIndexOf('}') + 1);
  const data = JSON.parse(json) as Record<string, string>;
  const num = (k: string): number => Number(data[k]);
  return {
    integrated: num('input_i'),
    truePeak: num('input_tp'),
    lra: num('input_lra'),
    threshold: num('input_thresh'),
    offset: num('target_offset'),
  };
}

export async function getFfmpegStatus(): Promise<FfmpegStatus> {
  if (!(await findExecutable('ffmpeg')) || !(await findExecutable('ffprobe'))) {
    return { available: false, missing: ['ffmpeg/ffprobe on PATH'] };
  }
  try {
    const version = (await runTool('ffmpeg', ['-hide_banner', '-version'])).split('\n')[0] ?? '';
    const filters = await runTool('ffmpeg', ['-hide_banner', '-filters']);
    const encoders = await runTool('ffmpeg', ['-hide_banner', '-encoders']);
    const missing = [
      ...REQUIRED.filter((f) => !new RegExp(`\\s${f}\\s`).test(filters)),
      ...(/\slibx264\s/.test(encoders) ? [] : ['libx264']),
    ];
    return { available: missing.length === 0, version, missing };
  } catch (error) {
    return { available: false, missing: [error instanceof Error ? error.message : String(error)] };
  }
}

/** Duration (ms), size and stream kinds of a media file. */
export async function probe(
  path: string,
): Promise<{ durationMs: number; width: number; height: number; audio: boolean }> {
  const out = await runTool('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'stream=codec_type,width,height:format=duration',
    '-of',
    'json',
    path,
  ]);
  const data = JSON.parse(out) as {
    streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
    format?: { duration?: string };
  };
  const video = data.streams?.find((s) => s.codec_type === 'video');
  return {
    durationMs: Math.round(Number(data.format?.duration ?? 0) * 1000),
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    audio: data.streams?.some((s) => s.codec_type === 'audio') ?? false,
  };
}
