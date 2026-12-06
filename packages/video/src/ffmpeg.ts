import { spawn } from 'node:child_process';
import { DemoPilotError, findExecutable } from '@demopilot/core';

export interface FfmpegStatus {
  readonly available: boolean;
  readonly version?: string;
  readonly missing: readonly string[];
}

/** Filters and encoders the composer needs. */
const REQUIRED = ['xfade', 'zoompan', 'overlay', 'gblur', 'tile', 'concat'] as const;

/** Run a media tool with an argv array (never a shell). Resolves with stdout. */
export function runTool(
  command: 'ffmpeg' | 'ffprobe',
  args: readonly string[],
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => {
      stderr = (stderr + c.toString()).slice(-4000); // keep the tail for errors
    });
    const kill = (): void => void child.kill('SIGKILL');
    const timer = setTimeout(kill, options.timeoutMs ?? 10 * 60_000);
    options.signal?.addEventListener('abort', kill, { once: true });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new DemoPilotError('COMPOSE_FAILED', `${command} could not start: ${error.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', kill);
      if (code === 0) resolve(stdout);
      else {
        // Drop ffmpeg's generic shutdown lines so the actual cause stays visible.
        const lines = stderr
          .trim()
          .split('\n')
          .filter((l) => !/Task finished with error|Terminating thread with error/.test(l))
          .slice(0, 6)
          .join('\n');
        reject(
          new DemoPilotError(
            'COMPOSE_FAILED',
            `${command} failed (${code ?? signal ?? '?'}):\n${lines}`,
          ),
        );
      }
    });
  });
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
