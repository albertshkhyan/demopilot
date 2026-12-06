import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (pkg: string): string =>
  fileURLToPath(new URL(`./packages/${pkg}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@demopilot/contracts': src('contracts'),
      '@demopilot/logger': src('logger'),
      '@demopilot/project-analyzer': src('project-analyzer'),
      '@demopilot/core': src('core'),
      '@demopilot/recorder': src('recorder'),
      '@demopilot/models': src('models'),
      '@demopilot/video': src('video'),
    },
  },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts', 'tests/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
