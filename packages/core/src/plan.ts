import { createHash } from 'node:crypto';
import {
  ExecutionPlanSchema,
  FlowSchema,
  SCHEMA_VERSION,
  ViewportSchema,
  type ExecutionPlan,
  type ExecutionStep,
  type Discovery,
  type Flow,
  type Isolation,
  type ProjectAnalysis,
  type Viewport,
} from '@demopilot/contracts';
import { inferPortFromScript } from '@demopilot/project-analyzer';
import { LAUNCH_ENV_DEFAULTS } from './env.js';
import { DemoPilotError } from './errors.js';
import { EXCLUDED_DIRS } from './sandbox/tar.js';

export interface PlanOptions {
  /** Script to run. Defaults to the highest-ranked launch candidate. */
  readonly script?: string;
  readonly port?: number;
  /** Paths to capture, each starting with "/". Default: ["/"]. */
  readonly routes?: readonly string[];
  readonly viewport?: Viewport;
  readonly video?: boolean;
  readonly allowExternalRequests?: boolean;
  readonly startupTimeoutMs?: number;
  readonly captureTimeoutMs?: number;
  /** Where project code runs. "host": no isolation (default). "container": Docker sandbox. */
  readonly isolation?: 'host' | 'container';
  /**
   * Host mode: package managers missing from PATH but available through corepack
   * (detected by the caller). Their commands become `corepack <pm> …`, visibly in the plan.
   */
  readonly hostCorepack?: readonly ('pnpm' | 'yarn')[];
  readonly sandboxLimits?: {
    readonly memoryMb?: number;
    readonly cpus?: number;
    readonly pids?: number;
  };
  readonly installTimeoutMs?: number;
  /** Scripted interactions to record after the routes. */
  readonly flows?: readonly Flow[];
  /** Discover more routes by following same-origin links at run time. */
  readonly discover?: Discovery;
  readonly now?: () => Date;
}

/**
 * node:22-bookworm (full, not slim), pinned by multi-arch index digest (verified 2026-12-07).
 * Full because real projects need CA certificates (e.g. Cloudflare workerd) and build tools
 * (git, python3, make, g++ for native modules). See ADR-0008, amendment 1.
 */
export const DEFAULT_SANDBOX_IMAGE =
  'node:22-bookworm@sha256:452a97b71465cc1dfb61eddf8e5f3b6f156bab7de21f37d25d8a61eaccc24844';
export const DEFAULT_SANDBOX_LIMITS = { memoryMb: 2048, cpus: 2, pids: 512 } as const;

/** Environment additions inside the sandbox (no host values). */
const SANDBOX_ENV: Readonly<Record<string, string>> = {
  COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
  NPM_CONFIG_UPDATE_NOTIFIER: 'false',
};

export const DEFAULT_VIEWPORT: Viewport = { width: 1280, height: 720 };
const CAPTURABLE_KINDS = new Set(['web-app', 'backend-service', 'unknown']);
const SAFE_SCRIPT_NAME = /^[A-Za-z0-9][\w:.-]{0,99}$/;
const PLANNED_SUPPORT: Readonly<Record<string, string>> = {
  'mobile-app': 'Mobile capture is planned for Phase 6 (see ROADMAP.md).',
  'mcp-server': 'MCP server demos are planned for Phase 7 (see ROADMAP.md).',
  cli: 'Terminal recording is planned for Phase 7 (see ROADMAP.md).',
  library: 'Libraries have nothing to launch; API showcases are planned for Phase 7.',
};

/**
 * Turn an analysis into a concrete, reviewable execution plan. Pure: nothing is executed.
 * The plan lists the exact argv that will be spawned; the planId changes whenever
 * anything executable changes, so an approved plan cannot be silently swapped.
 */
export function buildExecutionPlan(
  analysis: ProjectAnalysis,
  options: PlanOptions = {},
): ExecutionPlan {
  if (!analysis.kinds.some((k) => CAPTURABLE_KINDS.has(k))) {
    const reasons = analysis.kinds.map(
      (k) => PLANNED_SUPPORT[k] ?? `"${k}" projects are not supported.`,
    );
    throw new DemoPilotError(
      'PLAN_UNSUPPORTED_PROJECT',
      `Capture is only implemented for projects that serve HTTP. Detected: ${analysis.kinds.join(', ')}. ${reasons.join(' ')}`,
    );
  }

  const scripts = new Map(analysis.scripts.map((s) => [s.name, s.command]));
  let scriptName: string;
  if (options.script !== undefined) {
    if (!scripts.has(options.script)) {
      const available = [...scripts.keys()].join(', ') || 'none';
      throw new DemoPilotError(
        'PLAN_UNKNOWN_SCRIPT',
        `Script "${options.script}" is not defined in package.json (available: ${available}).`,
      );
    }
    scriptName = options.script;
  } else {
    const candidate = analysis.launchCandidates[0];
    if (!candidate) {
      throw new DemoPilotError(
        'PLAN_NO_LAUNCH_SCRIPT',
        'No launch script found (looked for dev, develop, start, serve, preview). Pass --script <name>.',
      );
    }
    scriptName = candidate.script;
  }
  if (!SAFE_SCRIPT_NAME.test(scriptName)) {
    throw new DemoPilotError(
      'PLAN_INVALID_OPTION',
      `Refusing unusual script name: ${JSON.stringify(scriptName)}`,
    );
  }
  const scriptBody = scripts.get(scriptName) ?? '';

  const scriptPort = inferPortFromScript(scriptBody);
  if (options.port !== undefined && scriptPort !== undefined && options.port !== scriptPort) {
    // A port hard-coded in the script wins over the PORT variable; silently "overriding" it
    // would make DemoPilot wait on (and possibly record) the wrong port.
    throw new DemoPilotError(
      'PLAN_INVALID_OPTION',
      `Script "${scriptName}" hard-codes port ${scriptPort} (${scriptBody}); --port ${options.port} cannot override it. Omit --port or choose another script.`,
    );
  }
  const port =
    options.port ??
    scriptPort ??
    analysis.frameworks.find((f) => f.defaultPort !== undefined)?.defaultPort;
  if (port === undefined) {
    throw new DemoPilotError(
      'PLAN_NO_PORT',
      `Could not infer which port "${scriptName}" listens on. Pass --port <number>.`,
    );
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DemoPilotError('PLAN_INVALID_OPTION', `Invalid port: ${port}`);
  }

  const routes = options.routes && options.routes.length > 0 ? [...options.routes] : ['/'];
  for (const route of routes) {
    if (!route.startsWith('/') || route.startsWith('//') || /\s/.test(route)) {
      throw new DemoPilotError(
        'PLAN_INVALID_OPTION',
        `Routes must be paths starting with a single "/": ${JSON.stringify(route)}`,
      );
    }
  }
  const viewport = ViewportSchema.parse(options.viewport ?? DEFAULT_VIEWPORT);
  const flows = (options.flows ?? []).map((flow) => FlowSchema.parse(flow));
  const flowNames = new Set<string>();
  for (const flow of flows) {
    if (flowNames.has(flow.name))
      throw new DemoPilotError('PLAN_INVALID_OPTION', `Duplicate flow name: ${flow.name}`);
    flowNames.add(flow.name);
  }
  const baseUrl = `http://localhost:${port}`;
  const pm = analysis.packageManager.name;
  const sandboxed = options.isolation === 'container';
  if (sandboxed && pm === 'bun') {
    throw new DemoPilotError(
      'PLAN_UNSUPPORTED_PROJECT',
      'Bun projects are not supported in the container sandbox yet (the sandbox image provides npm, pnpm and yarn).',
    );
  }
  // In the sandbox, pnpm and yarn come from corepack (shipped with Node in the image). On the
  // host, only when the caller found them missing from PATH.
  const viaCorepack =
    (pm === 'pnpm' || pm === 'yarn') && (sandboxed || (options.hostCorepack ?? []).includes(pm));
  const pmArgv = (...args: string[]): string[] =>
    viaCorepack ? ['corepack', pm, ...args] : [pm, ...args];
  const isolation: Isolation = sandboxed
    ? {
        mode: 'container',
        runtime: 'docker',
        image: DEFAULT_SANDBOX_IMAGE,
        limits: { ...DEFAULT_SANDBOX_LIMITS, ...options.sandboxLimits },
        network: 'bridge',
        excluded: [
          ...EXCLUDED_DIRS.map((d) => `${d}/`),
          ...analysis.sensitiveFiles.map((f) => f.path),
          'any other file whose name matches the sensitive-file rules (.env*, keys, credentials)',
        ],
      }
    : { mode: 'host' };

  const steps: ExecutionStep[] = [];
  if (sandboxed) {
    steps.push({
      kind: 'prepare-sandbox',
      id: 'sandbox',
      description:
        'Create a hardened Docker container and copy the project into it (no host mounts)',
    });
    if (analysis.dependencies.runtime + analysis.dependencies.dev > 0) {
      const lockfile = analysis.packageManager.lockfile;
      const installArgv =
        pm === 'npm'
          ? ['npm', lockfile ? 'ci' : 'install', '--no-audit', '--no-fund']
          : pm === 'pnpm'
            ? pmArgv('install', ...(lockfile ? ['--frozen-lockfile'] : []))
            : pmArgv('install');
      steps.push({
        kind: 'install-dependencies',
        id: 'install',
        description: `Install dependencies inside the sandbox with "${installArgv.join(' ')}" (network access, install scripts run inside the sandbox)`,
        argv: installArgv,
        timeoutMs: options.installTimeoutMs ?? 10 * 60_000,
      });
    }
  }
  const runArgv = pmArgv('run', scriptName);
  const cwd = analysis.project.workspacePackage ?? '.';
  steps.push(
    {
      kind: 'run-script',
      id: 'launch',
      description: `Start the project with "${runArgv.join(' ')}"${cwd === '.' ? '' : ` in ${cwd}`}${sandboxed ? ' inside the sandbox' : ''}`,
      argv: runArgv,
      scriptBody,
      cwd,
      env: { ...LAUNCH_ENV_DEFAULTS, ...(sandboxed ? SANDBOX_ENV : {}), PORT: String(port) },
    },
    {
      kind: 'wait-for-url',
      id: 'wait',
      description: `Wait until ${baseUrl} responds`,
      url: `${baseUrl}/`,
      timeoutMs: options.startupTimeoutMs ?? 60_000,
    },
    {
      kind: 'capture',
      id: 'capture',
      description: `Open ${routes.length} route(s)${options.discover ? ` plus up to ${options.discover.maxRoutes} discovered by following same-origin links (depth ${options.discover.maxDepth})` : ''}${flows.length ? ` and run ${flows.length} interaction flow(s)` : ''} in headless Chromium and record`,
      baseUrl,
      routes,
      viewport,
      screenshots: true,
      video: options.video ?? true,
      blockExternalRequests: !(options.allowExternalRequests ?? false),
      flows,
      discover: options.discover ?? null,
      timeoutMs: options.captureTimeoutMs ?? 120_000,
    },
    {
      kind: 'terminate',
      id: 'terminate',
      description: sandboxed
        ? 'Remove the container (stops every process in it and deletes its copy of the project)'
        : 'Stop the launched process group (SIGTERM, then SIGKILL)',
      targetStepId: 'launch',
      graceMs: 5_000,
    },
  );

  const risks = sandboxed
    ? [
        `Runs "${runArgv.join(' ')}" inside a Docker container. It executes this script body from package.json: ${scriptBody}`,
        `Container: project COPIED in (no host mounts), sensitive files excluded, non-root user, no Linux capabilities, read-only root filesystem, limits ${isolation.mode === 'container' ? `${isolation.limits.memoryMb} MB / ${isolation.limits.cpus} CPU / ${isolation.limits.pids} processes` : ''}.`,
        'The container HAS outbound network access (egress is not restricted). Code in it can reach the internet and your local network.',
        'Container isolation depends on Docker and your kernel; it is a strong boundary for files and secrets, not a guarantee against container escapes.',
        'No host environment variables are passed into the container.',
      ]
    : [
        `Runs "${pm} run ${scriptName}", which executes this script body from package.json with YOUR user privileges: ${scriptBody}`,
        'DemoPilot does NOT sandbox the launched process. Only approve projects you trust. The process can read and write your files and use the network. Use --isolation container to run it in a Docker sandbox.',
        'Only allowlisted environment variables (PATH, HOME, locale, ...) are passed to the process; your API keys and tokens are withheld.',
      ];
  for (const hook of [`pre${scriptName}`, `post${scriptName}`]) {
    const hookBody = scripts.get(hook);
    if (hookBody !== undefined) {
      risks.push(`The package manager may also run the "${hook}" lifecycle script: ${hookBody}`);
    }
  }
  if (!sandboxed && !analysis.dependencies.installed)
    risks.push(
      'Dependencies are not installed; the launch will probably fail. On the host, DemoPilot never runs install scripts (use --isolation container to install inside a sandbox).',
    );
  if (!sandboxed && analysis.sensitiveFiles.length > 0) {
    risks.push(
      `The project contains ${analysis.sensitiveFiles.length} potentially sensitive file(s) (e.g. ${analysis.sensitiveFiles[0]?.path}). The app may load them and display their values, which would then appear in screenshots and video.`,
    );
  }
  risks.push(
    options.allowExternalRequests
      ? 'The browser may send requests to external hosts (--allow-external-requests).'
      : 'The browser blocks requests to non-loopback hosts. The launched process itself is NOT network-restricted.',
  );
  if (analysis.kinds.includes('unknown'))
    risks.push('The project type could not be identified; the launch may not start a web server.');

  const body = {
    schemaVersion: SCHEMA_VERSION,
    projectRoot: analysis.project.root,
    isolation,
    steps,
    risks,
    requiresApproval: true as const,
  };
  return ExecutionPlanSchema.parse({
    ...body,
    planId: computePlanId(body),
    generatedAt: (options.now ?? (() => new Date()))().toISOString(),
  });
}

/** sha256 over a canonical (key-sorted) JSON encoding. */
export function computePlanId(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function getStep<K extends ExecutionStep['kind']>(
  plan: ExecutionPlan,
  kind: K,
): Extract<ExecutionStep, { kind: K }> {
  const step = plan.steps.find((s): s is Extract<ExecutionStep, { kind: K }> => s.kind === kind);
  if (!step) throw new DemoPilotError('PLAN_INVALID_OPTION', `Plan has no "${kind}" step.`);
  return step;
}
