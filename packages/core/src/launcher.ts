import { realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { Writable } from 'node:stream';
import type { ExecutionPlan } from '@demopilot/contracts';
import type { Logger } from '@demopilot/logger';
import { buildChildEnv } from './env.js';
import { DemoPilotError } from './errors.js';
import { getStep } from './plan.js';
import { startProcess, type ProcessHandle } from './process.js';
import { DockerSandbox, SANDBOX_GID, SANDBOX_UID, dockerClientEnv } from './sandbox/docker.js';
import { collectProject } from './sandbox/tar.js';

/** A launched application, wherever it runs. stop() is idempotent and safe before start(). */
export interface Launcher {
  start(): Promise<void>;
  isRunning(): boolean;
  stop(graceMs: number): Promise<void>;
  describe(): string;
}

export interface LauncherContext {
  readonly plan: ExecutionPlan;
  readonly projectRoot: string;
  readonly runId: string;
  readonly appLog: Writable;
  readonly log: Logger;
}

export function createLauncher(ctx: LauncherContext): Launcher {
  return ctx.plan.isolation.mode === 'container'
    ? new ContainerLauncher(ctx)
    : new HostLauncher(ctx);
}

class HostLauncher implements Launcher {
  private handle: ProcessHandle | undefined;
  constructor(private readonly ctx: LauncherContext) {}

  async start(): Promise<void> {
    const step = getStep(this.ctx.plan, 'run-script');
    this.handle = startProcess({
      argv: step.argv,
      cwd: await resolveRunDirectory(this.ctx.projectRoot, step.cwd),
      env: buildChildEnv(step.env),
      output: this.ctx.appLog,
    });
  }
  isRunning(): boolean {
    return this.handle?.isRunning() ?? false;
  }
  async stop(graceMs: number): Promise<void> {
    const handle = this.handle;
    if (!handle) return;
    const info = await handle.stop(graceMs);
    this.ctx.log.info('launched process stopped', {
      pid: handle.pid,
      code: info.code,
      signal: info.signal,
    });
  }
  describe(): string {
    return `host pid ${this.handle?.pid ?? '?'}`;
  }
}

class ContainerLauncher implements Launcher {
  private readonly sandbox: DockerSandbox;
  private exec: ProcessHandle | undefined;
  private stopped = false;

  constructor(private readonly ctx: LauncherContext) {
    const { isolation } = ctx.plan;
    if (isolation.mode !== 'container')
      throw new Error('ContainerLauncher requires container isolation');
    const port = Number(getStep(ctx.plan, 'run-script').env['PORT']);
    const name = `demopilot-${ctx.runId.toLowerCase().replace(/[^a-z0-9_.-]/g, '-')}`;
    this.sandbox = new DockerSandbox(name, isolation, port, ctx.runId);
  }

  async start(): Promise<void> {
    const { plan, appLog, log, projectRoot } = this.ctx;
    const note = (msg: string): void => void appLog.write(`[demopilot] ${msg}\n`);

    await this.sandbox.ensureImage(appLog);
    this.assertNotStopped();
    await this.sandbox.create();
    const archive = await collectProject(projectRoot, {
      prefix: 'app',
      uid: SANDBOX_UID,
      gid: SANDBOX_GID,
    });
    note(
      `copying ${archive.entries.length} entries (${archive.totalBytes} bytes) into the sandbox`,
    );
    for (const ex of archive.excluded) note(`not copied: ${ex.path} (${ex.reason})`);
    log.info('project copied into sandbox', {
      entries: archive.entries.length,
      excluded: archive.excluded.length,
    });
    await this.sandbox.copyIn(archive.stream());
    this.assertNotStopped();
    await this.sandbox.start();

    const install = plan.steps.find((s) => s.kind === 'install-dependencies');
    if (install) {
      note(`installing dependencies: ${install.argv.join(' ')}`);
      const handle = this.execInSandbox(install.argv, getStep(plan, 'run-script').env);
      const timer = setTimeout(() => void this.sandbox.remove(), install.timeoutMs);
      const info = await handle.exited.finally(() => clearTimeout(timer));
      this.assertNotStopped();
      if (info.code !== 0) {
        throw new DemoPilotError(
          'SANDBOX_FAILED',
          `Dependency installation failed in the sandbox (exit ${info.code ?? info.signal ?? '?'}). See app.log.`,
        );
      }
    }

    const run = getStep(plan, 'run-script');
    this.exec = this.execInSandbox(run.argv, run.env, run.cwd);
  }

  private execInSandbox(
    argv: readonly string[],
    env: Readonly<Record<string, string>>,
    cwd = '.',
  ): ProcessHandle {
    // The docker CLI client runs on the host; the command runs in the container with only `env`.
    return startProcess({
      argv: this.sandbox.execArgv(argv, env, cwd),
      cwd: this.ctx.projectRoot,
      env: dockerClientEnv(),
      output: this.ctx.appLog,
    });
  }

  private assertNotStopped(): void {
    if (this.stopped)
      throw new DemoPilotError('SANDBOX_FAILED', 'Sandbox was stopped during setup.');
  }

  isRunning(): boolean {
    return !this.stopped && (this.exec?.isRunning() ?? false);
  }

  async stop(graceMs: number): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.sandbox.remove(); // kills every process in the container and deletes its volume
    await this.exec?.stop(graceMs);
    this.ctx.log.info('sandbox removed', { container: this.sandbox.name });
  }

  describe(): string {
    return `container ${this.sandbox.name}`;
  }
}

/**
 * Directory a host launch runs in. The plan's cwd is already a validated relative path;
 * resolving symlinks here also refuses a package directory that was swapped for a link
 * pointing outside the project between planning and launch.
 */
export async function resolveRunDirectory(projectRoot: string, cwd: string): Promise<string> {
  const root = await realpath(projectRoot);
  if (cwd === '.') return root;
  const dir = await realpath(join(root, cwd)).catch(() => undefined);
  if (dir === undefined || !dir.startsWith(root + sep)) {
    throw new DemoPilotError(
      'PLAN_INVALID_OPTION',
      `Launch directory ${cwd} does not exist inside the project.`,
    );
  }
  return dir;
}
