import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { RunManifestSchema, type RunManifest } from '@demopilot/contracts';

/** Write JSON atomically (temp file + rename) so readers never see partial files. */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  await rename(tmp, path);
}

/** Sortable, filesystem-safe run id, e.g. 2026-12-06T23-30-00-123Z-a1b2. */
export function createRunId(now: Date = new Date()): string {
  return `${now.toISOString().replace(/[:.]/g, '-')}-${randomBytes(2).toString('hex')}`;
}

export const RUN_MANIFEST_FILE = 'run-manifest.json';

export function runsDir(outputRoot: string): string {
  return join(outputRoot, 'runs');
}

/** Most recent run manifest under outputRoot, or undefined if there are no runs. */
export async function readLatestRun(
  outputRoot: string,
): Promise<{ runDir: string; manifest: RunManifest } | undefined> {
  const dir = runsDir(outputRoot);
  const names = (await readdir(dir).catch(() => [] as string[])).sort().reverse();
  for (const name of names) {
    const runDir = join(dir, name);
    const text = await readFile(join(runDir, RUN_MANIFEST_FILE), 'utf8').catch(() => undefined);
    if (text === undefined) continue;
    return { runDir, manifest: RunManifestSchema.parse(JSON.parse(text)) };
  }
  return undefined;
}
