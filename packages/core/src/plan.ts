import { createHash } from 'node:crypto';
import {
  ExecutionPlanSchema,
  SCHEMA_VERSION,
  ViewportSchema,
  type ExecutionPlan,
  type ExecutionStep,
  type ProjectAnalysis,
  type Viewport,
} from '@demopilot/contracts';
import { inferPortFromScript } from '@demopilot/project-analyzer';
import { LAUNCH_ENV_DEFAULTS } from './env.js';
import { DemoPilotError } from './errors.js';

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
  readonly now?: () => Date;
}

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
  const baseUrl = `http://localhost:${port}`;
  const pm = analysis.packageManager.name;

  const steps: ExecutionStep[] = [
    {
      kind: 'run-script',
      id: 'launch',
      description: `Start the project with "${pm} run ${scriptName}"`,
      argv: [pm, 'run', scriptName],
      scriptBody,
      cwd: '.',
      env: { ...LAUNCH_ENV_DEFAULTS, PORT: String(port) },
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
      description: `Open ${routes.length} route(s) in headless Chromium and record`,
      baseUrl,
      routes,
      viewport,
      screenshots: true,
      video: options.video ?? true,
      blockExternalRequests: !(options.allowExternalRequests ?? false),
      timeoutMs: options.captureTimeoutMs ?? 120_000,
    },
    {
      kind: 'terminate',
      id: 'terminate',
      description: 'Stop the launched process group (SIGTERM, then SIGKILL)',
      targetStepId: 'launch',
      graceMs: 5_000,
    },
  ];

  const risks = [
    `Runs "${pm} run ${scriptName}", which executes this script body from package.json with YOUR user privileges: ${scriptBody}`,
    'DemoPilot does NOT sandbox the launched process. Only approve projects you trust. The process can read and write your files and use the network.',
    'Only allowlisted environment variables (PATH, HOME, locale, ...) are passed to the process; your API keys and tokens are withheld.',
  ];
  for (const hook of [`pre${scriptName}`, `post${scriptName}`]) {
    const hookBody = scripts.get(hook);
    if (hookBody !== undefined) {
      risks.push(`The package manager may also run the "${hook}" lifecycle script: ${hookBody}`);
    }
  }
  if (!analysis.dependencies.installed)
    risks.push(
      'Dependencies are not installed; the launch will probably fail. DemoPilot never runs install scripts.',
    );
  if (analysis.sensitiveFiles.length > 0) {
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
