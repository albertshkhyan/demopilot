import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeProject } from '../../../tests/helpers/fixtures.js';
import { resolveRunDirectory } from './launcher.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

describe('resolveRunDirectory', () => {
  it('resolves package directories inside the project and refuses links that leave it', async () => {
    const project = await makeProject({ 'apps/web/package.json': {} });
    const outside = await makeProject({ 'x/package.json': {} });
    cleanups.push(project.cleanup, outside.cleanup);
    await mkdir(join(project.dir, 'apps', 'empty'));
    await symlink(join(outside.dir, 'x'), join(project.dir, 'apps', 'link'));

    const root = await resolveRunDirectory(project.dir, '.');
    expect(await resolveRunDirectory(project.dir, 'apps/web')).toBe(join(root, 'apps', 'web'));
    expect(await resolveRunDirectory(project.dir, 'apps/empty')).toBe(join(root, 'apps', 'empty'));
    await expect(resolveRunDirectory(project.dir, 'apps/link')).rejects.toThrow(
      /does not exist inside the project/,
    );
    await expect(resolveRunDirectory(project.dir, 'apps/missing')).rejects.toThrow(
      /does not exist inside the project/,
    );
  });
});
