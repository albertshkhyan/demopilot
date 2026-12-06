/**
 * Defensive extraction of package.json fields. package.json is untrusted input: every
 * field is type-checked and anything unexpected is dropped (with a warning) instead of
 * crashing analysis.
 */
export interface PackageJsonInfo {
  readonly name?: string;
  readonly version?: string;
  readonly description?: string;
  readonly scripts: Readonly<Record<string, string>>;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly devDependencies: Readonly<Record<string, string>>;
  readonly peerDependencies: Readonly<Record<string, string>>;
  readonly hasBin: boolean;
  readonly hasEntryPoint: boolean;
  readonly nodeEngine?: string;
  readonly packageManager?: string;
  readonly hasWorkspaces: boolean;
  /** Glob patterns from "workspaces" (array form or { packages: [...] }). */
  readonly workspacePatterns: readonly string[];
}

const MAX_STRING = 2_000;

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= MAX_STRING ? value : undefined;
}

function stringRecord(value: unknown, field: string, warnings: string[]): Record<string, string> {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    warnings.push(`package.json "${field}" is not an object; ignored.`);
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string' && v.length <= MAX_STRING) out[k] = v;
    else warnings.push(`package.json "${field}.${k}" is not a string; ignored.`);
  }
  return out;
}

export function parsePackageJson(text: string, warnings: string[]): PackageJsonInfo | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    warnings.push('package.json is not valid JSON; it was ignored.');
    return undefined;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push('package.json is not a JSON object; it was ignored.');
    return undefined;
  }
  const pkg = raw as Record<string, unknown>;
  const engines = pkg['engines'];
  const nodeEngine =
    engines && typeof engines === 'object'
      ? str((engines as Record<string, unknown>)['node'])
      : undefined;
  const bin = pkg['bin'];

  return {
    ...optional('name', str(pkg['name'])),
    ...optional('version', str(pkg['version'])),
    ...optional('description', str(pkg['description'])),
    ...optional('nodeEngine', nodeEngine),
    ...optional('packageManager', str(pkg['packageManager'])),
    scripts: stringRecord(pkg['scripts'], 'scripts', warnings),
    dependencies: stringRecord(pkg['dependencies'], 'dependencies', warnings),
    devDependencies: stringRecord(pkg['devDependencies'], 'devDependencies', warnings),
    peerDependencies: stringRecord(pkg['peerDependencies'], 'peerDependencies', warnings),
    hasBin: typeof bin === 'string' || (bin !== null && typeof bin === 'object'),
    hasEntryPoint: pkg['main'] !== undefined || pkg['exports'] !== undefined,
    hasWorkspaces: pkg['workspaces'] !== undefined,
    workspacePatterns: workspacePatterns(pkg['workspaces']),
  };
}

function workspacePatterns(value: unknown): string[] {
  const list = Array.isArray(value)
    ? value
    : value !== null && typeof value === 'object'
      ? (value as Record<string, unknown>)['packages']
      : undefined;
  return Array.isArray(list)
    ? list.filter((p): p is string => typeof p === 'string' && p.length <= 200).slice(0, 100)
    : [];
}

/** Helper for exactOptionalPropertyTypes: omit the key instead of setting undefined. */
export function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}
