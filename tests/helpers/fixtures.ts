import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** Create a throwaway project directory from a map of relative path -> file contents. */
export async function makeProject(
  files: Record<string, string | object>,
): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'demopilot-fixture-'));
  for (const [rel, content] of Object.entries(files)) {
    const path = join(dir, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

export const EXAMPLE_WEB_DEMO = new URL('../../examples/web-demo/', import.meta.url).pathname;

/** Server for monorepo fixtures: serves the name of the directory it was started in. */
const CWD_SERVER = `require('node:http').createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end('<title>cwd ' + require('node:path').basename(process.cwd()) + '</title>'); }).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('listening'));`;

/** A small pnpm monorepo: one launchable app, one API without a launch script, one library. */
export const MONOREPO_FILES: Record<string, string | object> = {
  'package.json': { name: 'mono', private: true, packageManager: 'pnpm@10.0.0' },
  'pnpm-workspace.yaml':
    "packages:\n  - 'apps/*'\n  - packages/** # libraries\n  - '!packages/legacy'\nonlyBuiltDependencies: []\n",
  'pnpm-lock.yaml': '',
  'apps/web/package.json': { name: '@mono/web', scripts: { start: 'node server.js' } },
  'apps/web/server.js': CWD_SERVER,
  'apps/api/package.json': { name: '@mono/api', scripts: { build: 'tsc' } },
  'apps/notes.txt': 'not a package directory',
  'packages/ui/package.json': { name: '@mono/ui' },
  'packages/nested/deep/package.json': { name: '@mono/deep' },
  'packages/legacy/package.json': { name: '@mono/legacy' },
  'packages/ui/node_modules/x/package.json': { name: 'x' },
};

/** The same monorepo as npm workspaces: npm is on PATH wherever Node is, so launches work everywhere. */
export const NPM_MONOREPO_FILES: Record<string, string | object> = Object.fromEntries(
  Object.entries({
    ...MONOREPO_FILES,
    'package.json': { name: 'mono', private: true, workspaces: ['apps/*'] },
  }).filter(([path]) => !path.startsWith('pnpm-')),
);
