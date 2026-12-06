/**
 * Environment variables passed through to launched projects. Everything else in the
 * parent environment — API keys, cloud credentials, tokens — is withheld by default.
 */
export const ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  // Package-manager shims (corepack, nvm, volta, fnm) need these to resolve binaries.
  'COREPACK_HOME',
  'NVM_DIR',
  'VOLTA_HOME',
  'FNM_DIR',
  'PNPM_HOME',
  // Windows essentials (launching is not yet supported on Windows; kept for doctor checks).
  'SystemRoot',
  'ComSpec',
  'PATHEXT',
];

/** Defaults that make dev servers non-interactive and quiet. */
export const LAUNCH_ENV_DEFAULTS: Readonly<Record<string, string>> = {
  BROWSER: 'none',
  CI: '1',
  NEXT_TELEMETRY_DISABLED: '1',
  ASTRO_TELEMETRY_DISABLED: '1',
  NUXT_TELEMETRY_DISABLED: '1',
  FORCE_COLOR: '0',
};

export function buildChildEnv(
  extra: Readonly<Record<string, string>>,
  parent: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOWLIST) {
    const value = parent[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}
