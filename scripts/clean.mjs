// Remove build output and run artifacts. Portable replacement for `rm -rf`.
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const targets = ['demopilot-output', 'coverage'];
for (const group of ['apps', 'packages']) {
  for (const name of await readdir(join(root, group))) {
    targets.push(join(group, name, 'dist'), join(group, name, 'tsconfig.build.tsbuildinfo'));
  }
}
await Promise.all(targets.map((t) => rm(join(root, t), { recursive: true, force: true })));
console.log(`Removed ${targets.length} build/output paths.`);
