import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { makeProject } from '../../../../tests/helpers/fixtures.js';
import { collectProject } from './tar.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

describe.skipIf(process.platform === 'win32')('collectProject', () => {
  it('produces a tar that system tar extracts, with exclusions, safe symlinks and long paths', async () => {
    const longDir = 'deep/' + 'segment-with-a-long-name/'.repeat(6);
    const project = await makeProject({
      'package.json': '{"name":"x"}',
      'src/index.js': 'console.log(1)',
      [`${longDir}file.txt`]: 'long path content',
      '.env': 'SECRET=1',
      'config/.env.production': 'SECRET=2',
      '.env.example': 'SECRET=',
      'certs/server.pem': 'x',
      'apps/api/.dev.vars': 'SESSION_SIGNING_SECRET=x',
      'apps/api/.dev.vars.example': 'SESSION_SIGNING_SECRET=',
      'node_modules/dep/index.js': 'x',
      '.git/HEAD': 'x',
    });
    cleanups.push(project.cleanup);
    await symlink('src/index.js', join(project.dir, 'inside-link'));
    await symlink('/etc/hosts', join(project.dir, 'outside-link'));
    await writeFile(join(project.dir, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });

    const archive = await collectProject(project.dir, { prefix: 'app', uid: 1000, gid: 1000 });
    expect(archive.excluded.map((e) => e.path).sort()).toEqual(
      [
        '.env',
        'apps/api/.dev.vars',
        '.git/',
        'certs/server.pem',
        'config/.env.production',
        'node_modules/',
        'outside-link',
      ].sort(),
    );

    const out = await mkdtemp(join(tmpdir(), 'demopilot-tar-'));
    cleanups.push(() => rm(out, { recursive: true, force: true }));
    const tarFile = join(out, 'project.tar');
    await pipeline(archive.stream(), createWriteStream(tarFile));
    execFileSync('tar', ['-xf', tarFile, '-C', out]);

    const app = join(out, 'app');
    expect(await readFile(join(app, 'src/index.js'), 'utf8')).toBe('console.log(1)');
    expect(await readFile(join(app, longDir, 'file.txt'), 'utf8')).toBe('long path content');
    expect(await readFile(join(app, '.env.example'), 'utf8')).toBe('SECRET=');
    expect(await readlink(join(app, 'inside-link'))).toBe('src/index.js');
    expect((await stat(join(app, 'run.sh'))).mode & 0o111).not.toBe(0);
    expect(await readFile(join(app, 'apps/api/.dev.vars.example'), 'utf8')).toBe(
      'SESSION_SIGNING_SECRET=',
    );
    for (const missing of [
      '.env',
      'apps/api/.dev.vars',
      'config/.env.production',
      'certs/server.pem',
      'node_modules',
      '.git',
      'outside-link',
    ]) {
      await expect(stat(join(app, missing))).rejects.toThrow();
    }

    // Every entry is owned by the sandbox user, regardless of the host user.
    const listing = execFileSync('tar', ['--numeric-owner', '-tvf', tarFile], { encoding: 'utf8' });
    const lines = listing.trim().split('\n');
    expect(lines.length).toBe(archive.entries.length);
    for (const line of lines) expect(line).toMatch(/\b1000[ /]+1000\b/);
  });

  it('refuses projects over the size limit', async () => {
    const project = await makeProject({ 'big.bin': 'x'.repeat(2048) });
    cleanups.push(project.cleanup);
    await expect(
      collectProject(project.dir, { prefix: 'app', uid: 1000, gid: 1000, maxTotalBytes: 1024 }),
    ).rejects.toMatchObject({
      code: 'PLAN_INVALID_OPTION',
    });
  });
});
