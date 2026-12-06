import { join } from 'node:path';
import { ProjectConfigSchema, type ProjectConfig } from '@demopilot/contracts';
import { FileTooLargeError, readRegularFile } from '@demopilot/project-analyzer';
import { DemoPilotError } from './errors.js';
import type { PlanOptions } from './plan.js';

export const CONFIG_FILE = 'demopilot.config.json';
const MAX_CONFIG_BYTES = 256 * 1024;

/** Settings an (untrusted) project must never control. Only the command line can set them. */
const CLI_ONLY_KEYS = [
  'isolation',
  'allowExternalRequests',
  'sandbox',
  'sandboxLimits',
  'network',
  'env',
];

export interface LoadedConfig {
  readonly path: string;
  readonly config: ProjectConfig;
}

/**
 * Load <project>/demopilot.config.json, or an explicit path. Symlinks and files over
 * 256 KiB are refused. Unknown keys are errors, so typos never silently do nothing.
 */
export async function loadProjectConfig(
  projectRoot: string,
  explicitPath?: string,
): Promise<LoadedConfig | undefined> {
  const path = explicitPath ?? join(projectRoot, CONFIG_FILE);
  let text: string | undefined;
  try {
    text = await readRegularFile(path, MAX_CONFIG_BYTES);
  } catch (error) {
    if (error instanceof FileTooLargeError)
      throw new DemoPilotError('CONFIG_INVALID', `${CONFIG_FILE} is larger than 256 KiB.`);
    throw error;
  }
  if (text === undefined) {
    if (explicitPath)
      throw new DemoPilotError(
        'CONFIG_INVALID',
        `Config file not found (or not a regular file): ${explicitPath}`,
      );
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new DemoPilotError(
      'CONFIG_INVALID',
      `${CONFIG_FILE} is not valid JSON: ${(error as Error).message}`,
    );
  }
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const forbidden = Object.keys(raw).filter((k) => CLI_ONLY_KEYS.includes(k));
    if (forbidden.length > 0) {
      throw new DemoPilotError(
        'CONFIG_INVALID',
        `${CONFIG_FILE} may not set ${forbidden.join(', ')}: security settings are accepted on the command line only, because the project itself is untrusted.`,
      );
    }
  }
  const parsed = ProjectConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new DemoPilotError('CONFIG_INVALID', `${CONFIG_FILE} is invalid — ${issues}`);
  }
  return { path, config: parsed.data };
}

/** Command-line options win over the config file; the config fills in the rest. */
export function mergeConfig(config: ProjectConfig | undefined, cli: PlanOptions): PlanOptions {
  if (!config) return cli;
  const merged: PlanOptions = {
    ...(config.script !== undefined ? { script: config.script } : {}),
    ...(config.port !== undefined ? { port: config.port } : {}),
    ...(config.routes !== undefined ? { routes: config.routes } : {}),
    ...(config.viewport !== undefined ? { viewport: config.viewport } : {}),
    ...(config.video !== undefined ? { video: config.video } : {}),
    ...(config.startupTimeoutSeconds !== undefined
      ? { startupTimeoutMs: Math.round(config.startupTimeoutSeconds * 1000) }
      : {}),
    ...(config.flows !== undefined ? { flows: config.flows } : {}),
    ...(config.discover !== undefined ? { discover: config.discover } : {}),
  };
  const fromCli = Object.fromEntries(
    Object.entries(cli).filter(
      ([key, value]) =>
        value !== undefined && !(key === 'routes' && Array.isArray(value) && value.length === 0),
    ),
  );
  return { ...merged, ...fromCli };
}

/** A starting config derived from an analysis, for `demopilot init`. */
export function suggestConfig(input: { script?: string; port?: number }): ProjectConfig {
  return {
    ...(input.script !== undefined ? { script: input.script } : {}),
    ...(input.port !== undefined ? { port: input.port } : {}),
    routes: ['/'],
    viewport: { width: 1280, height: 720 },
    video: true,
    flows: [],
  };
}
