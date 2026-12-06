import { join } from 'node:path';
import type { SensitiveFile } from '@demopilot/contracts';
import { listDir } from './fs-utils.js';

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /^\.env(?:\.(?!example$|sample$|template$|dist$)[\w.-]+)?$/i,
    'environment file (may contain secrets)',
  ],
  [/\.(?:pem|key|p12|pfx|jks|keystore)$/i, 'private key or certificate store'],
  [/^id_(?:rsa|dsa|ecdsa|ed25519)$/, 'SSH private key'],
  [/^\.(?:npmrc|yarnrc\.yml|netrc|pypirc)$/, 'package registry / network credentials file'],
  [/^credentials(?:\.json)?$/i, 'credentials file'],
  [/service[-_]?account.*\.json$/i, 'cloud service account key'],
  [/^(?:google-services\.json|GoogleService-Info\.plist)$/, 'mobile app API configuration'],
  [/\.mobileprovision$/i, 'iOS provisioning profile'],
];

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
  '.svelte-kit',
  'Pods',
  '.expo',
]);

export interface SensitiveScanOptions {
  readonly maxDepth?: number;
  readonly maxEntries?: number;
}

/**
 * Find files that commonly hold secrets, by NAME only. Contents are never read.
 * Results feed warnings and keep these paths out of anything DemoPilot reads or records.
 */
export async function findSensitiveFiles(
  root: string,
  options: SensitiveScanOptions = {},
): Promise<{ files: SensitiveFile[]; truncated: boolean }> {
  const maxDepth = options.maxDepth ?? 3;
  const maxEntries = options.maxEntries ?? 5_000;
  const files: SensitiveFile[] = [];
  let seen = 0;
  let truncated = false;

  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    for (const entry of await listDir(dir)) {
      if (++seen > maxEntries) {
        truncated = true;
        return;
      }
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory && !entry.isSymlink) {
        if (depth < maxDepth && !SKIP_DIRS.has(entry.name))
          await walk(join(dir, entry.name), relPath, depth + 1);
        continue;
      }
      const rule = RULES.find(([pattern]) => pattern.test(entry.name));
      if (rule) files.push({ path: relPath, reason: rule[1] });
    }
  };

  await walk(root, '', 0);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, truncated };
}
