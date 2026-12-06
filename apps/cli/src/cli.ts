import { readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import {
  AiProviderIdSchema,
  RunManifestSchema,
  TransitionSchema,
  ViewportSchema,
  VoiceEngineIdSchema,
  type AiProviderId,
  type ExecutionPlan,
  type Transition,
  type Viewport,
  type VoiceEngineId,
} from '@demopilot/contracts';
import {
  CONFIG_FILE,
  DemoPilotError,
  collectFeatureInputs,
  identifyFeatures,
  buildExecutionPlan,
  findExecutable,
  getDockerStatus,
  loadProjectConfig,
  mergeConfig,
  readLatestRun,
  runsDir,
  runCapture,
  suggestConfig,
  writeJsonAtomic,
  type DockerStatus,
  type PlanOptions,
  type Recorder,
} from '@demopilot/core';
import { createLogger, isLogLevel, type Logger } from '@demopilot/logger';
import { AnalysisError, analyzeProject, displayPath } from '@demopilot/project-analyzer';
import { createModelProvider } from '@demopilot/models';
import type { BrowserStatus } from '@demopilot/recorder';
import type { FfmpegStatus, VoiceEngineStatus } from '@demopilot/video';
import {
  formatAnalysis,
  formatCompose,
  formatFeatureInputs,
  formatFeatures,
  formatManifest,
  formatPlan,
} from './format.js';
import { EXIT, type CliIO } from './io.js';
import { VERSION } from './version.js';

export interface CliDeps {
  /** Lazily created so that commands which do not record never load Playwright. */
  readonly createRecorder: () => Promise<Recorder>;
  readonly browserStatus: () => Promise<BrowserStatus>;
  readonly ffmpegStatus: () => Promise<FfmpegStatus>;
  /** Local speech engines for narration. */
  readonly voiceStatus: () => Promise<readonly VoiceEngineStatus[]>;
  /** PATH lookup, injectable so plans do not depend on the test machine. */
  readonly findExecutable: (name: string) => Promise<string | undefined>;
  readonly dockerStatus: () => Promise<DockerStatus>;
}

export const defaultDeps: CliDeps = {
  createRecorder: async () => new (await import('@demopilot/recorder')).PlaywrightRecorder(),
  browserStatus: async () => (await import('@demopilot/recorder')).getBrowserStatus(),
  dockerStatus: getDockerStatus,
  findExecutable,
  // Loaded lazily: @demopilot/video pulls in Playwright.
  ffmpegStatus: async () => (await import('@demopilot/video')).getFfmpegStatus(),
  voiceStatus: async () => (await import('@demopilot/video')).detectVoiceEngines(),
};

const DEFAULT_OUT = 'demopilot-output';

interface GlobalOptions {
  verbose?: boolean;
  logFormat: 'pretty' | 'json';
}

interface PlanCliOptions {
  package?: string;
  script?: string;
  port?: number;
  route: string[];
  viewport?: Viewport;
  video: boolean;
  allowExternalRequests?: boolean;
  startupTimeout?: number;
  isolation: 'host' | 'container';
  sandboxMemory?: number;
  discoverRoutes?: number | true;
  discoverDepth?: number;
  /** Path from --config, false from --no-config, undefined to use <project>/demopilot.config.json. */
  config?: string | false;
  out: string;
  json?: boolean;
  write: boolean;
}

interface ComposeCliOptions {
  format: 'landscape' | 'vertical' | 'both';
  storyboard?: string;
  features?: string;
  transitions: Transition;
  webgl: boolean;
  narration: boolean;
  music: string;
  transitionSounds?: boolean;
  voiceEngine: 'auto' | VoiceEngineId;
  voice?: string;
  out: string;
  json?: boolean;
}

interface FeaturesCliOptions {
  provider: AiProviderId;
  model: string;
  baseUrl?: string;
  timeout?: number;
  package?: string;
  yes?: boolean;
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

function parseCount(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 100)
    throw new InvalidArgumentError('Must be an integer between 1 and 100.');
  return n;
}

function parseMegabytes(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 256 || n > 65_536)
    throw new InvalidArgumentError('Must be a whole number of MB between 256 and 65536.');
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

const PACKAGE_FLAG = '--package <name|path>';
const PACKAGE_HELP = 'monorepo: the workspace package to use (see "demopilot analyze <root>")';

function analyzeOptions(o: { package?: string }): {
  toolVersion: string;
  workspacePackage?: string;
} {
  return {
    toolVersion: VERSION,
    ...(o.package !== undefined ? { workspacePackage: o.package } : {}),
  };
}

function addPlanOptions(cmd: Command): Command {
  return cmd
    .option(PACKAGE_FLAG, PACKAGE_HELP)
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
    .option(
      '--sandbox-memory <MB>',
      "memory limit for --isolation container (default: 2048); Docker's own VM memory also caps it",
      parseMegabytes,
    )
    .option(
      '--discover-routes [max]',
      'also capture routes found by following same-origin links (default max: 10)',
      parseCount,
    )
    .option('--discover-depth <n>', 'link depth for --discover-routes (default: 2)', parseCount)
    .option('--config <path>', 'config file (default: <dir>/demopilot.config.json if present)')
    .option('--no-config', 'ignore demopilot.config.json')
    .option('--out <dir>', 'output directory', DEFAULT_OUT)
    .option('--json', 'print JSON to stdout instead of a summary')
    .option('--no-write', 'do not write files to the output directory');
}

/** Options explicitly given on the command line (defaults excluded, so config values can apply). */
function toPlanOptions(o: PlanCliOptions, cmd: Command): PlanOptions {
  const fromCli = (name: string): boolean => cmd.getOptionValueSource(name) === 'cli';
  return {
    ...(o.script !== undefined ? { script: o.script } : {}),
    ...(o.port !== undefined ? { port: o.port } : {}),
    ...(o.viewport !== undefined ? { viewport: o.viewport } : {}),
    ...(o.allowExternalRequests ? { allowExternalRequests: true } : {}),
    ...(o.startupTimeout !== undefined
      ? { startupTimeoutMs: Math.round(o.startupTimeout * 1000) }
      : {}),
    ...(o.route.length > 0 ? { routes: o.route } : {}),
    ...(o.discoverRoutes !== undefined
      ? {
          discover: {
            maxRoutes: o.discoverRoutes === true ? 10 : Math.min(o.discoverRoutes, 100),
            maxDepth: Math.min(o.discoverDepth ?? 2, 5),
          },
        }
      : {}),
    ...(fromCli('video') ? { video: o.video } : {}),
    isolation: o.isolation,
    ...(o.sandboxMemory !== undefined ? { sandboxLimits: { memoryMb: o.sandboxMemory } } : {}),
  };
}

/** Load the project's config (unless --no-config) and merge command-line options over it. */
async function resolvePlanOptions(
  root: string,
  o: PlanCliOptions,
  cmd: Command,
  io: CliIO,
  cwdPath: (p: string) => string,
  deps: CliDeps,
): Promise<PlanOptions> {
  const loaded =
    o.config === false
      ? undefined
      : await loadProjectConfig(root, typeof o.config === 'string' ? cwdPath(o.config) : undefined);
  if (loaded) io.err(`Using config ${displayPath(loaded.path)}`);
  // pnpm/yarn installed only through corepack (common with Node's bundled corepack).
  const hostCorepack: Array<'pnpm' | 'yarn'> = [];
  if (await deps.findExecutable('corepack')) {
    for (const pm of ['pnpm', 'yarn'] as const) {
      if (!(await deps.findExecutable(pm))) hostCorepack.push(pm);
    }
  }
  return { ...mergeConfig(loaded?.config, toPlanOptions(o, cmd)), hostCorepack };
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
      '\nImplemented: init, analyze, plan, capture, features, compose, status, doctor.\nPlanned (not implemented yet): generate. See ROADMAP.md.',
    );

  program
    .command('analyze')
    .description('statically analyze a local project (reads files, executes nothing)')
    .argument('<dir>', 'project directory')
    .option('--out <dir>', 'output directory', DEFAULT_OUT)
    .option('--json', 'print the analysis JSON to stdout')
    .option('--no-write', 'do not write project-analysis.json')
    .option(PACKAGE_FLAG, PACKAGE_HELP)
    .action(
      async (dir: string, o: { out: string; json?: boolean; write: boolean; package?: string }) => {
        const analysis = await analyzeProject(cwdPath(dir), analyzeOptions(o));
        io.out(o.json ? JSON.stringify(analysis, null, 2) : formatAnalysis(analysis));
        if (o.write) {
          const path = join(cwdPath(o.out), 'project-analysis.json');
          await writeJsonAtomic(path, analysis);
          io.err(`Wrote ${displayPath(path)}`);
        }
      },
    );

  addPlanOptions(
    program
      .command('plan')
      .description('build the execution plan for review (executes nothing)')
      .argument('<dir>', 'project directory'),
  ).action(async (dir: string, o: PlanCliOptions, cmd: Command) => {
    const analysis = await analyzeProject(cwdPath(dir), analyzeOptions(o));
    const plan = buildExecutionPlan(
      analysis,
      await resolvePlanOptions(cwdPath(dir), o, cmd, io, cwdPath, deps),
    );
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
    .action(async (dir: string, o: CaptureCliOptions, cmd: Command) => {
      const log = makeLogger();
      const planOptions = await resolvePlanOptions(cwdPath(dir), o, cmd, io, cwdPath, deps);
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
          ...(o.package !== undefined ? { workspacePackage: o.package } : {}),
          planOptions,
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
    .command('features')
    .description(
      'identify demo-worthy features with an AI model (sends the analysis and README after your approval)',
    )
    .argument('<dir>', 'project directory')
    .addOption(
      new Option('--provider <id>', 'model provider')
        .choices(AiProviderIdSchema.options)
        .makeOptionMandatory(),
    )
    .requiredOption('--model <name>', "model name, e.g. the provider's current model id")
    .option('--base-url <url>', 'API base URL (proxy, OpenAI-compatible server, remote Ollama)')
    .option('--timeout <seconds>', 'request timeout (default: 120)', parseSeconds)
    .option(PACKAGE_FLAG, PACKAGE_HELP)
    .option('-y, --yes', 'send without prompting (what is sent is still printed)')
    .option('--out <dir>', 'output directory', DEFAULT_OUT)
    .option('--json', 'print the feature report JSON')
    .option('--no-write', 'do not write features.json')
    .action(async (dir: string, o: FeaturesCliOptions) => {
      const root = cwdPath(dir);
      const analysis = await analyzeProject(root, analyzeOptions(o));
      const provider = createModelProvider({
        provider: o.provider,
        model: o.model,
        env: io.env,
        ...(o.baseUrl !== undefined ? { baseUrl: o.baseUrl } : {}),
        ...(o.timeout !== undefined ? { timeoutMs: o.timeout * 1000 } : {}),
      });
      const inputs = await collectFeatureInputs(root, analysis);
      io.err(formatFeatureInputs(provider, inputs) + '\n');
      let approved = false;
      if (o.yes) {
        io.err('Approved with --yes.');
        approved = true;
      } else if (!io.interactive) {
        io.err('Approval required, but no interactive terminal is available. Re-run with --yes.');
      } else {
        approved = await io.confirm(`Send this to ${provider.id}?`);
      }
      if (!approved) {
        io.err('Nothing was sent.');
        exitCode = EXIT.rejected;
        return;
      }
      const report = await identifyFeatures({
        projectRoot: root,
        displayRoot: analysis.project.root,
        inputs,
        provider,
        toolVersion: VERSION,
      });
      io.out(o.json ? JSON.stringify(report, null, 2) : formatFeatures(report));
      if (o.write) {
        const path = join(cwdPath(o.out), 'features.json');
        await writeJsonAtomic(path, report);
        io.err(`Wrote ${displayPath(path)}`);
      }
    });

  program
    .command('compose')
    .description(
      'turn a capture run into edited demo videos: storyboard, captions, transitions, 16:9 + 9:16, QA',
    )
    .argument('[run]', 'run directory or run id (default: latest run)')
    .addOption(
      new Option('--format <format>', 'which videos to render')
        .choices(['landscape', 'vertical', 'both'])
        .default('both'),
    )
    .option('--storyboard <file>', 'use an edited storyboard.json instead of generating one')
    .addOption(
      new Option(
        '--transitions <style>',
        'style of the earned transitions in a generated storyboard; noise-dissolve, zoom-warp and lens are WebGL shaders',
      )
        .choices(TransitionSchema.options)
        .default('fade'),
    )
    .option('--no-narration', 'make silent videos even when a speech engine is available')
    .addOption(
      new Option('--voice-engine <engine>', 'local speech engine for narration')
        .choices(['auto', ...VoiceEngineIdSchema.options])
        .default('auto'),
    )
    .option('--voice <name>', 'voice for the engine (Kokoro default: af_heart)')
    .option(
      '--music <music>',
      'music bed ducked under the voice: none, generated (a synthesised pad), or a path to your own track',
      'none',
    )
    .option('--transition-sounds', 'a soft whoosh on every transition')
    .option(
      '--no-webgl',
      'render shader transitions with the FFmpeg xfade fallback instead of WebGL',
    )
    .option(
      '--features <file>',
      'features.json from "demopilot features" for captions and the promise (default: <out>/features.json when it matches)',
    )
    .option('--out <dir>', 'output directory', DEFAULT_OUT)
    .option('--json', 'print the run manifest JSON')
    .action(async (run: string | undefined, o: ComposeCliOptions) => {
      const status = await deps.ffmpegStatus();
      if (!status.available) {
        throw new DemoPilotError(
          'COMPOSE_UNAVAILABLE',
          `FFmpeg is required for compose (${status.missing.join(', ')}). Install it (e.g. brew install ffmpeg, apt-get install ffmpeg) and check with: demopilot doctor`,
        );
      }
      const music = await musicOption(o.music, cwdPath);
      const { composeRun, readFeatureReport, readStoryboard } = await import('@demopilot/video');
      const outRoot = cwdPath(o.out);
      let runDir: string;
      if (run === undefined) {
        const latest = await readLatestRun(outRoot);
        if (!latest)
          throw new DemoPilotError(
            'COMPOSE_INVALID',
            'No runs found. Run demopilot capture first.',
          );
        runDir = latest.runDir;
      } else {
        runDir =
          /^[\w-]+$/.test(run) && !(await stat(cwdPath(run)).catch(() => undefined))
            ? join(runsDir(outRoot), run)
            : cwdPath(run);
      }
      let features =
        o.features !== undefined ? await readFeatureReport(cwdPath(o.features)) : undefined;
      if (!features) {
        const candidate = await readFeatureReport(join(outRoot, 'features.json')).catch(
          () => undefined,
        );
        const manifest = await readFile(join(runDir, 'run-manifest.json'), 'utf8')
          .then((t) => RunManifestSchema.parse(JSON.parse(t)))
          .catch(() => undefined);
        if (candidate && manifest && candidate.projectRoot === manifest.projectRoot) {
          features = candidate;
          io.err(`Using ${displayPath(join(outRoot, 'features.json'))} for captions.`);
        }
      }
      if (o.storyboard !== undefined && o.transitions !== 'fade') {
        io.err(
          '--transitions applies to generated storyboards; your storyboard file is used as is.',
        );
      }
      const result = await composeRun({
        runDir,
        transition: o.transitions,
        webgl: o.webgl,
        narration: o.narration,
        music,
        transitionSounds: o.transitionSounds === true,
        voiceEngine: o.voiceEngine,
        ...(o.voice !== undefined ? { voice: o.voice } : {}),
        formats: o.format === 'both' ? ['landscape', 'vertical'] : [o.format],
        toolVersion: VERSION,
        log: makeLogger(),
        ...(o.storyboard !== undefined
          ? { storyboard: await readStoryboard(cwdPath(o.storyboard)) }
          : {}),
        ...(features ? { features } : {}),
      });
      io.out(
        o.json
          ? JSON.stringify(result.manifest, null, 2)
          : formatCompose(result, displayPath(runDir)),
      );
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

  program
    .command('init')
    .description('create demopilot.config.json in a project from its analysis')
    .argument('[dir]', 'project directory', '.')
    .option('--force', 'overwrite an existing config file')
    .action(async (dir: string, o: { force?: boolean }) => {
      const root = cwdPath(dir);
      const analysis = await analyzeProject(root, { toolVersion: VERSION });
      const path = join(root, CONFIG_FILE);
      if (!o.force && (await stat(path).catch(() => undefined))) {
        throw new DemoPilotError(
          'CONFIG_EXISTS',
          `${displayPath(path)} already exists. Use --force to overwrite it.`,
        );
      }
      const candidate = analysis.launchCandidates[0];
      const config = suggestConfig({
        ...(candidate ? { script: candidate.script } : {}),
        ...(candidate?.inferredPort !== undefined ? { port: candidate.inferredPort } : {}),
      });
      await writeFile(path, JSON.stringify(config, null, 2) + '\n', 'utf8');
      io.out(JSON.stringify(config, null, 2));
      io.err(
        `Wrote ${displayPath(path)}.\nAdd routes and interaction flows, then review with: demopilot plan ${dir}\n` +
          'Security settings (--isolation, --allow-external-requests) are command-line only and cannot be set in this file.',
      );
    });

  for (const [name, args, phase] of [['generate', '<dir>', 'Phases 3–5']] as const) {
    const cmd = program
      .command(name)
      .description(`[planned — ${phase}] not implemented yet`)
      .allowUnknownOption()
      .allowExcessArguments()
      .action(() => {
        io.err(
          `"demopilot ${name}" is planned (${phase}) and NOT implemented yet. Nothing was done.\n` +
            'Working today: init, analyze, plan, capture, status, doctor. See ROADMAP.md.',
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

/** --music: none, generated, or an existing audio file (the user's own, licence included). */
async function musicOption(
  value: string,
  cwdPath: (p: string) => string,
): Promise<'none' | 'generated' | { file: string }> {
  if (value === 'none' || value === 'generated') return value;
  const file = cwdPath(value);
  if (!(await stat(file).catch(() => undefined))?.isFile()) {
    throw new DemoPilotError(
      'COMPOSE_INVALID',
      `--music must be none, generated, or an audio file; ${value} is not a file.`,
    );
  }
  return { file };
}

async function doctor(io: CliIO, deps: CliDeps): Promise<number> {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 13);
  const browser = await deps.browserStatus();
  const pms = await Promise.all(
    (['npm', 'pnpm', 'yarn', 'bun'] as const).map(
      async (pm) => [pm, await deps.findExecutable(pm)] as const,
    ),
  );
  const ffmpeg = await deps.ffmpegStatus();
  const dockerStatus = await deps.dockerStatus();
  const voices = await deps.voiceStatus();
  const voice = voices.find((v) => v.available);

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
      ok: ffmpeg.available,
      required: false,
      label: 'FFmpeg (optional)',
      detail: ffmpeg.available
        ? `${ffmpeg.version ?? 'found'} — demopilot compose available`
        : `${ffmpeg.missing.join(', ')} — needed only for demopilot compose`,
    },
    {
      ok: !!voice,
      required: false,
      label: 'Speech engine (optional)',
      detail: voice
        ? `${voices
            .filter((v) => v.available)
            .map((v) => v.id)
            .join(', ')} — compose narrates with ${voice.id}`
        : 'none (Kokoro, say, espeak-ng) — videos are silent; see docs/narration.md',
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
