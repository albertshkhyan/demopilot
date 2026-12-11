import { symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXAMPLE_WEB_DEMO, makeProject } from '../../../tests/helpers/fixtures.js';
import { AnalysisError, analyzeProject } from './analyze.js';
import { inferPortFromScript } from './launch.js';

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

describe('analyzeProject', () => {
  it('detects a Next.js app with pnpm and launch candidates', async () => {
    const dir = await project({
      'package.json': {
        name: 'shop',
        packageManager: 'pnpm@9.0.0',
        scripts: { dev: 'next dev', build: 'next build', start: 'next start -p 4000' },
        dependencies: { next: '15.0.0', react: '19.0.0' },
      },
      'next.config.mjs': 'export default {}',
      'pnpm-lock.yaml': '',
    });
    const a = await analyzeProject(dir, opts);
    expect(a.kinds).toEqual(['web-app']);
    expect(a.frameworks.map((f) => f.id)).toEqual(['nextjs']); // React is superseded by Next.js
    expect(a.frameworks[0]?.evidence).toContain('config file: next.config.mjs');
    expect(a.packageManager).toEqual({
      name: 'pnpm',
      source: 'packageManager-field',
      lockfile: 'pnpm-lock.yaml',
    });
    expect(a.launchCandidates.map((c) => [c.script, c.inferredPort])).toEqual([
      ['dev', 3000],
      ['start', 4000],
    ]);
    expect(a.dependencies.installed).toBe(false);
    expect(a.warnings.join(' ')).toMatch(/not installed/);
    expect(a.configFiles).toEqual(['next.config.mjs', 'package.json']);
  });

  it('detects Vite + React via lockfile', async () => {
    const dir = await project({
      'package.json': {
        scripts: { dev: 'vite' },
        dependencies: { react: '19' },
        devDependencies: { vite: '7' },
      },
      'yarn.lock': '',
      'vite.config.ts': '',
    });
    const a = await analyzeProject(dir, opts);
    expect(a.frameworks.map((f) => f.id)).toEqual(['vite']);
    expect(a.packageManager).toEqual({ name: 'yarn', source: 'lockfile', lockfile: 'yarn.lock' });
    expect(a.launchCandidates[0]?.inferredPort).toBe(5173);
  });

  it('classifies MCP servers, CLIs, Expo apps and libraries', async () => {
    const mcp = await analyzeProject(
      await project({
        'package.json': {
          bin: { srv: 'x.js' },
          dependencies: { '@modelcontextprotocol/sdk': '1' },
        },
      }),
      opts,
    );
    expect(mcp.kinds.sort()).toEqual(['cli', 'mcp-server']);

    const expo = await analyzeProject(
      await project({
        'package.json': { dependencies: { expo: '54', 'react-native': '0.80', react: '19' } },
      }),
      opts,
    );
    expect(expo.kinds).toEqual(['mobile-app']);
    expect(expo.frameworks.map((f) => f.id)).toEqual(['expo', 'react-native']);

    const expoWeb = await analyzeProject(
      await project({
        'package.json': {
          dependencies: {
            expo: '54',
            'react-native': '0.81',
            'react-native-web': '0.21',
            react: '19',
          },
        },
      }),
      opts,
    );
    expect(expoWeb.kinds).toEqual(['mobile-app', 'web-app']);
    expect(expoWeb.frameworks.map((f) => f.id)).toEqual(['expo', 'react-native', 'expo-web']);

    const lib = await analyzeProject(await project({ 'package.json': { main: 'index.js' } }), opts);
    expect(lib.kinds).toEqual(['library']);
  });

  it('handles projects without package.json and reports ecosystem markers', async () => {
    const a = await analyzeProject(
      await project({ 'Cargo.toml': '[package]', 'README.md': 'x' }),
      opts,
    );
    expect(a.project.hasPackageJson).toBe(false);
    expect(a.kinds).toEqual(['unknown']);
    expect(a.configFiles).toEqual(['Cargo.toml']);
    expect(a.warnings[0]).toMatch(/No package\.json/);
  });

  it('survives malformed package.json and wrong field types', async () => {
    const bad = await analyzeProject(await project({ 'package.json': '{ not json' }), opts);
    expect(bad.warnings).toContain('package.json is not valid JSON; it was ignored.');

    const weird = await analyzeProject(
      await project({
        'package.json': { scripts: { dev: 42, start: 'node a.js' }, dependencies: [] },
      }),
      opts,
    );
    expect(weird.scripts).toEqual([{ name: 'start', command: 'node a.js' }]);
    expect(weird.warnings.join('\n')).toMatch(/scripts\.dev/);
  });

  it('flags sensitive files by name without reading them, skipping templates and node_modules', async () => {
    const dir = await project({
      'package.json': {},
      '.env': 'SECRET=1',
      '.env.local': 'SECRET=2',
      '.env.example': 'SECRET=',
      'certs/server.key': 'x',
      'node_modules/pkg/.env': 'x',
      'apps/api/.dev.vars': 'SESSION_SIGNING_SECRET=x',
      'apps/api/.dev.vars.example': 'SESSION_SIGNING_SECRET=',
      'apps/api/.dev.vars.staging': 'x',
      '.envrc': 'export TOKEN=x',
      'secrets.yaml': 'x',
      'infra/prod.tfvars': 'x',
      'infra/terraform.tfstate': 'x',
      'src/secrets.ts': 'export {}',
    });
    const a = await analyzeProject(dir, opts);
    expect(a.sensitiveFiles.map((s) => s.path).sort()).toEqual(
      [
        '.env',
        '.env.local',
        '.envrc',
        'apps/api/.dev.vars',
        'apps/api/.dev.vars.staging',
        'certs/server.key',
        'infra/prod.tfvars',
        'infra/terraform.tfstate',
        'secrets.yaml',
      ].sort(),
    );
    expect(JSON.stringify(a)).not.toContain('SECRET=1');
  });

  it('does not follow a symlinked package.json', async () => {
    const outside = await project({ 'package.json': { name: 'outside' } });
    const dir = await project({});
    await symlink(join(outside, 'package.json'), join(dir, 'package.json'));
    const a = await analyzeProject(dir, opts);
    expect(a.project.name).toBeUndefined();
    expect(a.project.hasPackageJson).toBe(false);
  });

  it('rejects missing directories', async () => {
    await expect(analyzeProject('/definitely/not/here', opts)).rejects.toBeInstanceOf(
      AnalysisError,
    );
  });

  it('analyzes the bundled web demo', async () => {
    const a = await analyzeProject(EXAMPLE_WEB_DEMO, opts);
    expect(a.kinds).toEqual(['web-app']);
    expect(a.launchCandidates[0]).toMatchObject({ script: 'dev', inferredPort: 4173 });
  });
});

describe('inferPortFromScript', () => {
  it.each([
    ['vite --port 3001', 3001],
    ['next dev -p 4000', 4000],
    ['astro dev --port=4555', 4555],
    ['PORT=8080 node server.js', 8080],
    ['node server.js', undefined],
    ['vite --port 99999', undefined],
  ])('%s -> %s', (cmd, port) => expect(inferPortFromScript(cmd)).toBe(port));
});
