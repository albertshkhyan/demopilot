import { join, resolve } from 'node:path';
import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import { ViewportSchema, type ExecutionPlan, type Viewport } from '@demopilot/contracts';
import {
  DemoPilotError,
  buildExecutionPlan,
  findExecutable,
  getDockerStatus,
  readLatestRun,
  runCapture,
  writeJsonAtomic,
  type DockerStatus,
  type PlanOptions,
  type Recorder,
} from '@demopilot/core';
import { createLogger, isLogLevel, type Logger } from '@demopilot/logger';
import { AnalysisError, analyzeProject, displayPath } from '@demopilot/project-analyzer';
import type { BrowserStatus } from '@demopilot/recorder';
import { formatAnalysis, formatManifest, formatPlan } from './format.js';
import { EXIT, type CliIO } from './io.js';
import { VERSION } from './version.js';

export interface CliDeps {
  /** Lazily created so that commands which do not record never load Playwright. */
  readonly createRecorder: () => Promise<Recorder>;
  readonly browserStatus: () => Promise<BrowserStatus>;
  readonly dockerStatus: () => Promise<DockerStatus>;
}

export const defaultDeps: CliDeps = {
  createRecorder: async () => new (await import('@demopilot/recorder')).PlaywrightRecorder(),
  browserStatus: async () => (await import('@demopilot/recorder')).getBrowserStatus(),
  dockerStatus: getDockerStatus,
};

const DEFAULT_OUT = 'demopilot-output';

interface GlobalOptions {
  verbose?: boolean;
  logFormat: 'pretty' | 'json';
}

interface PlanCliOptions {
  script?: string;
  port?: number;
  route: string[];
  viewport?: Viewport;
  video: boolean;
  allowExternalRequests?: boolean;
  startupTimeout?: number;
  isolation: 'host' | 'container';
  out: string;
  json?: boolean;
  write: boolean;
}

interface CaptureCliOptions extends PlanCliOptions {
  yes?: boolean;
  expectPlanId?: string;
}

function parsePort(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    throw new InvalidArgumentError('Must be an integer between 1 and 65535.');
  return n;
}

function parseSeconds(value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 3600)
    throw new InvalidArgumentError('Must be a number of seconds between 0 and 3600.');
  return n;
}

function parseViewport(value: string): Viewport {
  const match = /^(\d+)x(\d+)$/.exec(value);
  const parsed = ViewportSchema.safeParse(
    match ? { width: Number(match[1]), height: Number(match[2]) } : undefined,
  );
  if (!parsed.success)
    throw new InvalidArgumentError('Use WIDTHxHEIGHT, e.g. 1280x720 (320x240 to 3840x2160).');
  return parsed.data;
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function addPlanOptions(cmd: Command): Command {
  return cmd
    .option('--script <name>', 'package.json script to launch (default: best launch candidate)')
    .option('--port <number>', 'port the app listens on (default: inferred)', parsePort)
    .option('--route <path>', 'route to capture; repeatable (default: /)', collect, [] as string[])
    .option('--viewport <WxH>', 'browser viewport (default: 1280x720)', parseViewport)
    .option('--no-video', 'capture screenshots only')
    .option(
      '--allow-external-requests',
      'let the browser reach non-localhost hosts (default: blocked)',
    )
    .option(
      '--startup-timeout <seconds>',
      'how long to wait for the app to respond (default: 60)',
      parseSeconds,
    )
    .addOption(
      new Option(
        '--isolation <mode>',
        'where project code runs: host (no isolation) or container (Docker sandbox)',
      )
        .choices(['host', 'container'])
        .default('host'),
    )
    .option('--out <dir>', 'output directory', DEFAULT_OUT)
    .option('--json', 'print JSON to stdout instead of a summary')
    .option('--no-write', 'do not write files to the output directory');
}

function toPlanOptions(o: PlanCliOptions): PlanOptions {
  return {
    ...(o.script !== undefined ? { script: o.script } : {}),
    ...(o.port !== undefined ? { port: o.port } : {}),
    ...(o.viewport !== undefined ? { viewport: o.viewport } : {}),
    ...(o.allowExternalRequests ? { allowExternalRequests: true } : {}),
    ...(o.startupTimeout !== undefined
      ? { startupTimeoutMs: Math.round(o.startupTimeout * 1000) }
      : {}),
    routes: o.route,
    video: o.video,
    isolation: o.isolation,
  };
}

/**
 * Run the CLI. Returns the process exit code instead of exiting, so it can be tested
 * in-process.
 */
export async function runCli(
  argv: readonly string[],
  io: CliIO,
  deps: CliDeps = defaultDeps,
): Promise<number> {
  let exitCode: number = EXIT.ok;
  const program = new Command('demopilot');
  const cwdPath = (p: string): string => resolve(io.cwd, p);

  const makeLogger = (): Logger => {
    const g = program.opts<GlobalOptions>();
    const envLevel = io.env['DEMOPILOT_LOG_LEVEL'];
    return createLogger({
      level: g.verbose ? 'debug' : isLogLevel(envLevel) ? envLevel : 'info',
      format: g.logFormat,
      sink: (l) => io.err(l),
    });
  };

  program
    .description(
      'DemoPilot — You build it. We show it.\nTurns software projects into product demo artifacts.',
    )
    .version(VERSION, '-v, --version')
    .option('--verbose', 'debug logging')
    .addOption(
      new Option('--log-format <format>', 'log format on stderr')
        .choices(['pretty', 'json'])
        .default('pretty'),
    )
    .showHelpAfterError()
    .exitOverride()
    .configureOutput({ writeOut: (s) => io.out(s), writeErr: (s) => io.err(s) })
    .addHelpText(
      'after',
      '\nImplemented: analyze, plan, capture, status, doctor.\nPlanned (not implemented yet): init, generate. See ROADMAP.md.',
    );

  program
    .command('analyze')
    .description('statically analyze a local project (reads files, executes nothing)')
    .argument('<dir>', 'project directory')
    .option('--out <dir>', 'output directory', DEFAULT_OUT)
    .option('--json', 'print the analysis JSON to stdout')
    .option('--no-write', 'do not write project-analysis.json')
    .action(async (dir: string, o: { out: string; json?: boolean; write: boolean }) => {
      const analysis = await analyzeProject(cwdPath(dir), { toolVersion: VERSION });
      io.out(o.json ? JSON.stringify(analysis, null, 2) : formatAnalysis(analysis));
      if (o.write) {
        const path = join(cwdPath(o.out), 'project-analysis.json');
        await writeJsonAtomic(path, analysis);
        io.err(`Wrote ${displayPath(path)}`);
      }
    });

  addPlanOptions(
    program
      .command('plan')
      .description('build the execution plan for review (executes nothing)')
      .argument('<dir>', 'project directory'),
  ).action(async (dir: string, o: PlanCliOptions) => {
    const analysis = await analyzeProject(cwdPath(dir), { toolVersion: VERSION });
    const plan = buildExecutionPlan(analysis, toPlanOptions(o));
    io.out(o.json ? JSON.stringify(plan, null, 2) : formatPlan(plan));
    if (o.write) {
      const path = join(cwdPath(o.out), 'execution-plan.json');
      await writeJsonAtomic(path, plan);
      io.err(`Wrote ${displayPath(path)}`);
    }
    if (!o.json) {
      io.err(`\nNothing was executed. To run this plan: demopilot capture ${dir} [same options]`);
    }
  });

  addPlanOptions(
    program
      .command('capture')
      .description('launch the project after your approval and capture screenshots + video')
      .argument('<dir>', 'project directory'),
  )
    .option('-y, --yes', 'approve the execution plan without prompting (it is still printed)')
    .option(
      '--expect-plan-id <id>',
      'abort unless the plan id matches (use with --yes in automation)',
    )
    .action(async (dir: string, o: CaptureCliOptions) => {
      const log = makeLogger();
      const controller = new AbortController();
      const onSignal = (): void => controller.abort();
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
      try {
        const recorder = await deps.createRecorder();
        const result = await runCapture({
          projectDir: cwdPath(dir),
          outputRoot: cwdPath(o.out),
          toolVersion: VERSION,
          planOptions: toPlanOptions(o),
          recorder,
          log,
          signal: controller.signal,
          ...(o.expectPlanId !== undefined ? { expectedPlanId: o.expectPlanId } : {}),
          approve: async ({ plan }) => approve(plan, o, io),
        });
        if (result.manifest.status === 'rejected') exitCode = EXIT.rejected;
        io.out(
          o.json
            ? JSON.stringify(result.manifest, null, 2)
            : '\n' + formatManifest(result.manifest, displayPath(result.runDir)),
        );
      } finally {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
      }
    });

  program
    .command('status')
    .description('show the most recent capture run and its stage statuses')
    .option('--out <dir>', 'output directory', DEFAULT_OUT)
    .option('--json', 'print the run manifest JSON')
    .action(async (o: { out: string; json?: boolean }) => {
      const latest = await readLatestRun(cwdPath(o.out));
      if (!latest) {
        io.err(
          `No runs found in ${displayPath(cwdPath(o.out))}. Start one with: demopilot capture <dir>`,
        );
        exitCode = EXIT.error;
        return;
      }
      io.out(
        o.json
          ? JSON.stringify(latest.manifest, null, 2)
          : formatManifest(latest.manifest, displayPath(latest.runDir)),
      );
    });

  program
    .command('doctor')
    .description('check that this machine can run DemoPilot')
    .action(async () => {
      exitCode = await doctor(io, deps);
    });

  for (const [name, args, phase] of [
    ['init', '', 'Phase 1'],
    ['generate', '<dir>', 'Phases 3–5'],
  ] as const) {
    const cmd = program
      .command(name)
      .description(`[planned — ${phase}] not implemented yet`)
      .allowUnknownOption()
      .allowExcessArguments()
      .action(() => {
        io.err(
          `"demopilot ${name}" is planned (${phase}) and NOT implemented yet. Nothing was done.\n` +
            'Working today: analyze, plan, capture, status, doctor. See ROADMAP.md.',
        );
        exitCode = EXIT.usage;
      });
    if (args) cmd.argument('[dir]');
  }

  try {
    await program.parseAsync([...argv], { from: 'user' });
  } catch (error) {
    if (error instanceof CommanderError) {
      // Explicit --help / --version succeed; implicit help (no command) and parse errors are usage errors.
      return error.code === 'commander.helpDisplayed' || error.code === 'commander.version'
        ? EXIT.ok
        : EXIT.usage;
    }
    if (error instanceof DemoPilotError || error instanceof AnalysisError) {
      io.err(`Error${error instanceof DemoPilotError ? ` [${error.code}]` : ''}: ${error.message}`);
      return EXIT.error;
    }
    throw error;
  }
  return exitCode;
}

async function approve(plan: ExecutionPlan, o: CaptureCliOptions, io: CliIO): Promise<boolean> {
  io.err(formatPlan(plan) + '\n');
  if (o.yes) {
    io.err('Approved with --yes.');
    return true;
  }
  if (!io.interactive) {
    io.err(
      'Approval required, but no interactive terminal is available. Review the plan above and re-run with --yes.',
    );
    return false;
  }
  return io.confirm('Run this plan?');
}

async function doctor(io: CliIO, deps: CliDeps): Promise<number> {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 13);
  const browser = await deps.browserStatus();
  const pms = await Promise.all(
    (['npm', 'pnpm', 'yarn', 'bun'] as const).map(
      async (pm) => [pm, await findExecutable(pm)] as const,
    ),
  );
  const ffmpeg = await findExecutable('ffmpeg');
  const dockerStatus = await deps.dockerStatus();

  const checks: Array<{ ok: boolean; required: boolean; label: string; detail: string }> = [
    { ok: nodeOk, required: true, label: 'Node.js >= 22.13', detail: process.versions.node },
    {
      ok: process.platform !== 'win32',
      required: true,
      label: 'Platform supports launching',
      detail:
        process.platform === 'win32'
          ? 'Windows: analyze/plan work, capture does not yet'
          : process.platform,
    },
    {
      ok: browser.installed,
      required: true,
      label: 'Playwright Chromium',
      detail: browser.installed ? 'installed' : 'missing — run: pnpm browsers:install',
    },
    {
      ok: pms.some(([, p]) => p),
      required: true,
      label: 'Package managers on PATH',
      detail: pms.map(([pm, p]) => `${pm}${p ? '' : ' (missing)'}`).join(', '),
    },
    {
      ok: dockerStatus.available,
      required: false,
      label: 'Docker (optional)',
      detail: dockerStatus.available
        ? `server ${dockerStatus.serverVersion ?? '?'} — --isolation container available`
        : `${dockerStatus.reason ?? 'unavailable'} — needed only for --isolation container`,
    },
    {
      ok: ffmpeg !== undefined,
      required: false,
      label: 'FFmpeg (optional)',
      detail: ffmpeg
        ? 'found'
        : 'not found — not needed yet; required for video composition (Phase 5)',
    },
  ];
  for (const c of checks)
    io.out(`${c.ok ? '✓' : c.required ? '✗' : '!'} ${c.label.padEnd(28)} ${c.detail}`);
  const failed = checks.filter((c) => c.required && !c.ok);
  io.out(
    failed.length
      ? `\n${failed.length} required check(s) failed.`
      : '\nAll required checks passed.',
  );
  return failed.length ? EXIT.error : EXIT.ok;
}
