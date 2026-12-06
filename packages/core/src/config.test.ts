import { symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXAMPLE_WEB_DEMO, makeProject } from '../../../tests/helpers/fixtures.js';
import { CONFIG_FILE, loadProjectConfig, mergeConfig } from './config.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});
async function projectWithConfig(config: unknown): Promise<string> {
  const p = await makeProject({
    [CONFIG_FILE]: typeof config === 'string' ? config : JSON.stringify(config),
  });
  cleanups.push(p.cleanup);
  return p.dir;
}

describe('loadProjectConfig', () => {
  it('loads and validates the example config', async () => {
    const loaded = await loadProjectConfig(EXAMPLE_WEB_DEMO);
    expect(loaded?.config.routes).toEqual(['/', '/app']);
    expect(loaded?.config.flows?.[0]?.name).toBe('post-update');
  });

  it('returns undefined when there is no config', async () => {
    const p = await makeProject({ 'package.json': '{}' });
    cleanups.push(p.cleanup);
    expect(await loadProjectConfig(p.dir)).toBeUndefined();
  });

  it('refuses security settings from the (untrusted) project', async () => {
    const dir = await projectWithConfig({
      routes: ['/'],
      isolation: 'host',
      allowExternalRequests: true,
    });
    await expect(loadProjectConfig(dir)).rejects.toThrow(
      /may not set isolation, allowExternalRequests: security settings are accepted on the command line only/,
    );
  });

  it.each([
    [{ rotues: ['/'] }, /Unrecognized key/],
    [{ routes: ['https://evil.example/'] }, /routes\.0/],
    [{ routes: ['//evil.example'] }, /routes\.0/],
    [
      { flows: [{ name: 'Bad Name', route: '/', steps: [{ action: 'wait', ms: 1 }] }] },
      /flows\.0\.name/,
    ],
    [
      { flows: [{ name: 'x', route: '/', steps: [{ action: 'eval', code: 'alert(1)' }] }] },
      /flows\.0\.steps\.0/,
    ],
    [
      { flows: [{ name: 'x', route: '/', steps: [{ action: 'wait', ms: 999999 }] }] },
      /flows\.0\.steps\.0\.ms/,
    ],
    ['{ not json', /not valid JSON/],
  ])('rejects invalid config %#', async (config, message) => {
    await expect(loadProjectConfig(await projectWithConfig(config))).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: expect.stringMatching(message) as unknown,
    });
  });

  it('refuses a symlinked config and reports a missing explicit path', async () => {
    const outside = await projectWithConfig({ routes: ['/'] });
    const p = await makeProject({});
    cleanups.push(p.cleanup);
    await symlink(join(outside, CONFIG_FILE), join(p.dir, CONFIG_FILE));
    expect(await loadProjectConfig(p.dir)).toBeUndefined();
    await expect(loadProjectConfig(p.dir, join(p.dir, 'nope.json'))).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  });

  it('accepts an explicit config path', async () => {
    const p = await makeProject({});
    cleanups.push(p.cleanup);
    const path = join(p.dir, 'custom.json');
    await writeFile(path, JSON.stringify({ port: 9000 }));
    expect((await loadProjectConfig(p.dir, path))?.config).toEqual({ port: 9000 });
  });
});

describe('mergeConfig', () => {
  it('lets command-line options win and the config fill the rest', () => {
    const merged = mergeConfig(
      {
        script: 'dev',
        port: 3000,
        routes: ['/', '/a'],
        video: false,
        startupTimeoutSeconds: 5,
        flows: [],
      },
      { port: 4000, isolation: 'container' },
    );
    expect(merged).toEqual({
      script: 'dev',
      port: 4000,
      routes: ['/', '/a'],
      video: false,
      startupTimeoutMs: 5000,
      flows: [],
      isolation: 'container',
    });
    expect(mergeConfig({ routes: ['/a'] }, { routes: ['/b'] }).routes).toEqual(['/b']);
    expect(mergeConfig(undefined, { port: 1 })).toEqual({ port: 1 });
  });
});
