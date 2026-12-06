import { symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MONOREPO_FILES, makeProject } from '../../../tests/helpers/fixtures.js';
import { AnalysisError, analyzeProject } from './analyze.js';
import {
  findWorkspacePackages,
  parsePnpmWorkspaceYaml,
  selectWorkspacePackage,
} from './workspace.js';

const opts = { toolVersion: '0.0.0-test', now: () => new Date('2026-01-01T00:00:00Z') };
const cleanups: Array<() => Promise<void>> = [];
async function project(files: Record<string, string | object>): Promise<string> {
  const p = await makeProject(files);
  cleanups.push(p.cleanup);
  return p.dir;
}
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

describe('parsePnpmWorkspaceYaml', () => {
  it('reads the packages list, quotes, negations and comments, and stops at the next key', () => {
    expect(
      parsePnpmWorkspaceYaml(
        "# comment\npackages:\n  - 'apps/*'\n  - \"libs/**\" # libs\n  - '!libs/old'\ncatalog:\n  - ignored\n",
      ),
    ).toEqual(['apps/*', 'libs/**', '!libs/old']);
    expect(parsePnpmWorkspaceYaml('packages: [apps/*]\n')).toEqual([]);
  });
});

describe('findWorkspacePackages', () => {
  it('expands *, ** and negations, skips node_modules, and classifies packages', async () => {
    const dir = await project(MONOREPO_FILES);
    const packages = await findWorkspacePackages(
      dir,
      parsePnpmWorkspaceYaml(MONOREPO_FILES['pnpm-workspace.yaml'] as string),
    );
    expect(packages.map((p) => [p.path, p.name, p.launchScripts])).toEqual([
      ['apps/api', '@mono/api', []],
      ['apps/web', '@mono/web', ['start']],
      ['packages/nested/deep', '@mono/deep', []],
      ['packages/ui', '@mono/ui', []],
    ]);
  });

  it('does not follow symlinks or patterns that leave the root', async () => {
    const outside = await project({ 'evil/package.json': { name: 'evil' } });
    const dir = await project({ 'apps/real/package.json': { name: 'real' } });
    await symlink(join(outside, 'evil'), join(dir, 'apps', 'link'));
    expect((await findWorkspacePackages(dir, ['apps/*', '../*'])).map((p) => p.name)).toEqual([
      'real',
    ]);
  });
});

describe('selectWorkspacePackage', () => {
  const packages = [
    { name: '@mono/web', path: 'apps/web', kinds: [], frameworks: [], launchScripts: [] },
  ];
  it.each(['@mono/web', 'apps/web', './apps/web/'])('finds %s', (selector) =>
    expect(selectWorkspacePackage(packages, selector)?.path).toBe('apps/web'),
  );
  it('returns undefined for unknown or escaping selectors', () => {
    expect(selectWorkspacePackage(packages, '../apps/web')).toBeUndefined();
    expect(selectWorkspacePackage(packages, 'web')).toBeUndefined();
  });
});

describe('analyzeProject on a monorepo', () => {
  it('lists workspace packages at the root and suggests --package', async () => {
    const dir = await project(MONOREPO_FILES);
    const a = await analyzeProject(dir, opts);
    expect(a.environment.isWorkspaceRoot).toBe(true);
    expect(a.workspace?.source).toBe('pnpm-workspace.yaml');
    expect(a.workspace?.packages).toHaveLength(4);
    expect(a.warnings).toContain(
      'This is a monorepo/workspace root with 4 package(s). Choose one to launch with --package, e.g. --package apps/web.',
    );
  });

  it('suggests a web app before other launchable packages', async () => {
    const dir = await project({
      'package.json': { name: 'mono', workspaces: ['apps/*'] },
      'apps/api/package.json': { name: 'api', scripts: { dev: 'node server.js' } },
      'apps/site/package.json': {
        name: 'site',
        scripts: { dev: 'vite' },
        devDependencies: { vite: '7.0.0' },
      },
    });
    const a = await analyzeProject(dir, opts);
    expect(a.warnings.some((w) => w.includes('--package apps/site'))).toBe(true);
  });

  it('keeps the lockfile when the packageManager field names the manager', async () => {
    const dir = await project(MONOREPO_FILES);
    expect((await analyzeProject(dir, opts)).packageManager).toEqual({
      name: 'pnpm',
      source: 'packageManager-field',
      lockfile: 'pnpm-lock.yaml',
    });
  });

  it('reads package.json workspaces when there is no pnpm-workspace.yaml', async () => {
    const dir = await project({
      'package.json': { name: 'mono', workspaces: { packages: ['apps/*'] } },
      'apps/site/package.json': {
        name: 'site',
        scripts: { dev: 'vite' },
        devDependencies: { vite: '7.0.0' },
      },
    });
    const a = await analyzeProject(dir, opts);
    expect(a.workspace?.source).toBe('package.json');
    expect(a.workspace?.packages.map((p) => [p.name, p.frameworks, p.launchScripts])).toEqual([
      ['site', ['Vite'], ['dev']],
    ]);
  });

  it('analyzes one package with root-level package manager and sensitive files', async () => {
    const dir = await project({ ...MONOREPO_FILES, '.env': 'X=1' });
    const a = await analyzeProject(dir, { ...opts, workspacePackage: '@mono/web' });
    expect(a.project).toMatchObject({ name: '@mono/web', workspacePackage: 'apps/web' });
    expect(a.project.root).toBe(dir.replace(process.env.HOME ?? '\0', '~'));
    expect(a.packageManager).toMatchObject({ name: 'pnpm', source: 'packageManager-field' });
    expect(a.launchCandidates.map((c) => c.script)).toEqual(['start']);
    expect(a.sensitiveFiles.map((s) => s.path)).toEqual(['.env']);
    expect(a.workspace).toBeUndefined();
    expect(a.warnings[0]).toMatch(/^Analyzing workspace package apps\/web \(@mono\/web\)/);
  });

  it('refuses unknown packages and --package outside a workspace', async () => {
    const dir = await project(MONOREPO_FILES);
    await expect(analyzeProject(dir, { ...opts, workspacePackage: 'nope' })).rejects.toThrow(
      /No workspace package "nope". Available: @mono\/api, @mono\/web/,
    );
    await expect(analyzeProject(dir, { ...opts, workspacePackage: '..' })).rejects.toBeInstanceOf(
      AnalysisError,
    );
    const plain = await project({ 'package.json': { name: 'plain' } });
    await expect(analyzeProject(plain, { ...opts, workspacePackage: 'x' })).rejects.toThrow(
      /not a monorepo/,
    );
  });
});
