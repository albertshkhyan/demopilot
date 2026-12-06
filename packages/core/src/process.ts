import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import type { Writable } from 'node:stream';
import { redactString } from '@demopilot/logger';
import { DemoPilotError } from './errors.js';

export interface StartProcessOptions {
  /** argv[0] is resolved via PATH. No shell is involved at any point. */
  readonly argv: readonly string[];
  readonly cwd: string;
  /** Complete environment for the child (build it with buildChildEnv). */
  readonly env: Readonly<Record<string, string>>;
  /** Receives redacted stdout/stderr of the child, line-by-line. */
  readonly output?: Writable;
}

export interface ExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface ProcessHandle {
  readonly pid: number;
  /** Resolves when the process exits, for any reason. */
  readonly exited: Promise<ExitInfo>;
  isRunning(): boolean;
  /** SIGTERM the whole process group, then SIGKILL after graceMs. Idempotent. */
  stop(graceMs?: number): Promise<ExitInfo>;
}

/** Locate an executable on PATH without invoking a shell. */
export async function findExecutable(
  name: string,
  pathEnv = process.env['PATH'] ?? '',
): Promise<string | undefined> {
  if (isAbsolute(name)) return (await isExecutable(name)) ? name : undefined;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}

async function isExecutable(path: string): Promise<boolean> {
  return access(path, constants.X_OK).then(
    () => true,
    () => false,
  );
}

/**
 * Start a child process in its own process group so that it — and everything it spawns
 * (dev servers typically fork) — can be terminated together.
 *
 * Security notes: shell is always false; argv is passed verbatim; environment is exactly
 * what the caller supplies; output is redacted before it is written anywhere.
 */
export function startProcess(options: StartProcessOptions): ProcessHandle {
  if (process.platform === 'win32') {
    throw new DemoPilotError(
      'UNSUPPORTED_PLATFORM',
      'Launching projects is not supported on Windows yet (process-group termination is not implemented).',
    );
  }
  const [command, ...args] = options.argv;
  if (!command) throw new DemoPilotError('PLAN_INVALID_OPTION', 'Empty argv.');

  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const pipeRedacted = (stream: NodeJS.ReadableStream, prefix: string): void => {
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) options.output?.write(`${prefix}${redactString(line)}\n`);
    });
    stream.on('end', () => {
      if (buffer) options.output?.write(`${prefix}${redactString(buffer)}\n`);
    });
  };
  pipeRedacted(child.stdout, '[out] ');
  pipeRedacted(child.stderr, '[err] ');

  let running = true;
  const exited = new Promise<ExitInfo>((resolve) => {
    child.once('error', (error) => {
      running = false;
      options.output?.write(`[demopilot] failed to start: ${redactString(error.message)}\n`);
      resolve({ code: null, signal: null });
    });
    child.once('exit', (code, signal) => {
      running = false;
      resolve({ code, signal });
    });
  });

  const pid = child.pid ?? -1;
  const signalGroup = (signal: NodeJS.Signals): void => {
    if (pid <= 0) return;
    try {
      process.kill(-pid, signal); // negative pid: the whole process group
    } catch {
      // Group already gone.
    }
  };

  // Safety net: never leave a launched process group behind if DemoPilot itself exits.
  const killOnExit = (): void => signalGroup('SIGKILL');
  process.once('exit', killOnExit);

  let stopping: Promise<ExitInfo> | undefined;
  return {
    pid,
    exited,
    isRunning: () => running,
    stop(graceMs = 5_000) {
      stopping ??= (async () => {
        signalGroup('SIGTERM');
        const timer = setTimeout(() => signalGroup('SIGKILL'), graceMs);
        const info = await exited;
        clearTimeout(timer);
        // Children of the leader may survive it; make sure the group is gone.
        signalGroup('SIGKILL');
        process.removeListener('exit', killOnExit);
        return info;
      })();
      return stopping;
    },
  };
}
