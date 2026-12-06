import type { ProjectAnalysis } from '@demopilot/contracts';

type PackageManagerInfo = ProjectAnalysis['packageManager'];

const LOCKFILES: ReadonlyArray<readonly [string, PackageManagerInfo['name']]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

export function detectPackageManager(
  rootFiles: ReadonlySet<string>,
  packageManagerField: string | undefined,
): PackageManagerInfo {
  const fromField = packageManagerField?.match(/^(npm|pnpm|yarn|bun)@/)?.[1];
  if (fromField === 'npm' || fromField === 'pnpm' || fromField === 'yarn' || fromField === 'bun') {
    // Keep the lockfile too: installs from it must be frozen.
    const lockfile = LOCKFILES.find(
      ([file, name]) => name === fromField && rootFiles.has(file),
    )?.[0];
    return { name: fromField, source: 'packageManager-field', ...(lockfile ? { lockfile } : {}) };
  }
  for (const [file, name] of LOCKFILES) {
    if (rootFiles.has(file)) return { name, source: 'lockfile', lockfile: file };
  }
  return { name: 'npm', source: 'default' };
}
