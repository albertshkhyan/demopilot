import { spawn, spawnSync } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type { ContainerIsolation } from '@demopilot/contracts';
import { redactString } from '@demopilot/logger';
import { ENV_ALLOWLIST } from '../env.js';
import { DemoPilotError } from '../errors.js';

/** Home directory of the image's unprivileged "node" user; the project lands in <home>/app. */
export const SANDBOX_HOME = '/home/node';
export const SANDBOX_WORKDIR = `${SANDBOX_HOME}/app`;
export const SANDBOX_UID = 1000;
export const SANDBOX_GID = 1000;
export const CONTAINER_LABEL = 'dev.demopilot.run';

/**
 * Environment for the docker CLI itself (not for the container). The CLI needs to find
 * its daemon/context; nothing from here is forwarded into the container.
 */
export function dockerClientEnv(parent: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    if (
      ENV_ALLOWLIST.includes(key) ||
      key.startsWith('DOCKER_') ||
      key === 'XDG_CONFIG_HOME' ||
      key === 'XDG_RUNTIME_DIR'
    ) {
      env[key] = value;
    }
  }
  return env;
}

export interface DockerResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run a docker CLI command (no shell) and collect its output. */
export function docker(
  args: readonly string[],
  options: { input?: Readable; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<DockerResult> {
  return new Promise((resolve) => {
    const child = spawn('docker', [...args], {
      shell: false,
      env: dockerClientEnv(),
      stdio: [options.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      ...(options.signal ? { signal: options.signal } : {}),
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (c: string) => (stdout += c));
    child.stderr?.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    if (options.input && child.stdin) {
      options.input.on('error', () => child.kill('SIGKILL'));
      options.input.pipe(child.stdin);
    }
    const timer = options.timeoutMs
      ? setTimeout(() => child.kill('SIGKILL'), options.timeoutMs)
      : undefined;
    child.once('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + error.message });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function dockerOrThrow(
  args: readonly string[],
  what: string,
  options: Parameters<typeof docker>[1] = {},
): Promise<string> {
  const result = await docker(args, options);
  if (result.code !== 0) {
    throw new DemoPilotError(
      'SANDBOX_FAILED',
      `${what} failed: ${redactString(result.stderr.trim() || `exit ${result.code}`)}`,
    );
  }
  return result.stdout.trim();
}

export interface DockerStatus {
  readonly available: boolean;
  readonly serverVersion?: string;
  readonly reason?: string;
}

export async function getDockerStatus(): Promise<DockerStatus> {
  const result = await docker(['version', '--format', '{{.Server.Version}}'], {
    timeoutMs: 10_000,
  });
  if (result.code === 0 && result.stdout.trim())
    return { available: true, serverVersion: result.stdout.trim() };
  const reason = result.code === null ? 'docker CLI not found' : 'Docker daemon not reachable';
  return { available: false, reason };
}

/** Port inside the container where DemoPilot's TCP forwarder listens. */
export function forwarderPort(appPort: number): number {
  return appPort === 47_123 ? 47_124 : 47_123;
}

/**
 * Tiny TCP forwarder run inside the container: 0.0.0.0:<fwd> → localhost:<app>.
 * Dev servers often bind only to localhost, which Docker port publishing cannot reach.
 */
export function forwarderScript(appPort: number, fwdPort: number): string {
  // Dev servers may bind to 127.0.0.1 or only to ::1 (e.g. Vite), so try both loopback
  // addresses, starting with whichever worked last.
  return [
    "const net=require('net');let hosts=['127.0.0.1','::1'];",
    'net.createServer((c)=>{c.pause();let i=0;',
    'const attempt=()=>{const h=hosts[i];',
    `const u=net.connect({port:${appPort},host:h});`,
    "u.once('connect',()=>{if(i)hosts=[h,...hosts.filter((x)=>x!==h)];c.pipe(u).pipe(c);c.resume();",
    "u.on('error',()=>c.destroy());c.on('error',()=>u.destroy());});",
    "u.once('error',()=>{if(u.connecting||!u.remoteAddress){if(++i<hosts.length)attempt();else c.destroy();}});};",
    'attempt();',
    `}).listen(${fwdPort},'0.0.0.0');`,
  ].join('');
}

/**
 * One hardened container per run. The project is COPIED in (no bind mounts), so the
 * launched code cannot read or modify host files. Removing the container stops every
 * process in it and deletes its workspace volume.
 */
export class DockerSandbox {
  private removed = false;
  private readonly onExit = (): void => {
    // Synchronous best-effort cleanup if DemoPilot exits unexpectedly.
    spawnSync('docker', ['rm', '-f', '-v', this.name], {
      env: dockerClientEnv(),
      stdio: 'ignore',
      timeout: 10_000,
    });
  };

  constructor(
    readonly name: string,
    private readonly isolation: ContainerIsolation,
    private readonly appPort: number,
    private readonly runId: string,
  ) {}

  async ensureImage(output?: Writable): Promise<void> {
    const present = await docker(['image', 'inspect', '--format', '{{.Id}}', this.isolation.image]);
    if (present.code === 0) return;
    output?.write(`[demopilot] pulling ${this.isolation.image}\n`);
    await dockerOrThrow(['pull', '--quiet', this.isolation.image], 'docker pull', {
      timeoutMs: 10 * 60_000,
    });
  }

  async create(): Promise<void> {
    const { limits } = this.isolation;
    await dockerOrThrow(
      [
        'create',
        '--name',
        this.name,
        '--label',
        `${CONTAINER_LABEL}=${this.runId}`,
        '--read-only',
        '--tmpfs',
        '/tmp:rw,nosuid,nodev,size=512m',
        '--mount',
        `type=volume,dst=${SANDBOX_HOME}`,
        '--user',
        `${SANDBOX_UID}:${SANDBOX_GID}`,
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--memory',
        `${limits.memoryMb}m`,
        '--memory-swap',
        `${limits.memoryMb}m`,
        '--cpus',
        String(limits.cpus),
        '--pids-limit',
        String(limits.pids),
        '--network',
        this.isolation.network,
        '--publish',
        `127.0.0.1:${this.appPort}:${forwarderPort(this.appPort)}`,
        '--workdir',
        SANDBOX_WORKDIR,
        '--env',
        `HOME=${SANDBOX_HOME}`,
        this.isolation.image,
        'node',
        '-e',
        'setInterval(()=>{},1<<30)',
      ],
      'docker create',
    );
    process.once('exit', this.onExit);
  }

  /** Copy a tar stream (whose entries live under app/) into the sandbox home. */
  async copyIn(tar: Readable): Promise<void> {
    await dockerOrThrow(['cp', '-', `${this.name}:${SANDBOX_HOME}/`], 'docker cp', {
      input: tar,
      timeoutMs: 10 * 60_000,
    });
  }

  async start(): Promise<void> {
    await dockerOrThrow(['start', this.name], 'docker start');
    await dockerOrThrow(
      [
        'exec',
        '--detach',
        this.name,
        'node',
        '-e',
        forwarderScript(this.appPort, forwarderPort(this.appPort)),
      ],
      'starting port forwarder',
    );
  }

  /** argv for running a command inside the sandbox with exactly the given environment additions. */
  execArgv(argv: readonly string[], env: Readonly<Record<string, string>>, cwd = '.'): string[] {
    const envArgs = Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]);
    const workdir = cwd === '.' ? SANDBOX_WORKDIR : `${SANDBOX_WORKDIR}/${cwd}`;
    return ['docker', 'exec', '--workdir', workdir, ...envArgs, this.name, ...argv];
  }

  async remove(): Promise<void> {
    if (this.removed) return;
    this.removed = true;
    await docker(['rm', '--force', '--volumes', this.name], { timeoutMs: 60_000 });
    process.removeListener('exit', this.onExit);
  }
}
