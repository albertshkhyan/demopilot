/**
 * End-to-end: the real CLI, the real example app, real headless Chromium.
 * Skipped (visibly) when Chromium is not installed: run `pnpm browsers:install`.
 */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RunManifestSchema } from '@demopilot/contracts';
import { getBrowserStatus } from '@demopilot/recorder';
import { runCli } from '../../apps/cli/src/cli.js';
import type { CliIO } from '../../apps/cli/src/io.js';
import { EXAMPLE_WEB_DEMO } from '../helpers/fixtures.js';

describe.skipIf(!getBrowserStatus().installed || process.platform === 'win32')(
  'e2e: capture examples/web-demo',
  () => {
    let cwd = '';
    beforeAll(async () => {
      cwd = await mkdtemp(join(tmpdir(), 'demopilot-e2e-'));
    });
    afterAll(async () => {
      await rm(cwd, { recursive: true, force: true });
    });

    it('captures screenshots and a video, then reports status', async () => {
      let stdout = '';
      const io: CliIO = {
        out: (t) => void (stdout += t + '\n'),
        err: () => undefined,
        interactive: false,
        confirm: () => Promise.resolve(false),
        env: {},
        cwd,
      };
      const code = await runCli(
        [
          'capture',
          EXAMPLE_WEB_DEMO,
          '--route',
          '/',
          '--route',
          '/app',
          '--script',
          'start',
          '--port',
          '4394',
          '--yes',
          '--json',
        ],
        io,
      );
      expect(code).toBe(0);
      const manifest = RunManifestSchema.parse(JSON.parse(stdout));
      expect(manifest.status).toBe('succeeded');
      // Two routes + two screenshots from the example's "post-update" flow (demopilot.config.json).
      expect(manifest.artifacts.filter((a) => a.kind === 'screenshot').map((a) => a.path)).toEqual([
        'screenshots/01-home.png',
        'screenshots/02-app.png',
        'screenshots/03-post-update-update-posted.png',
        'screenshots/04-post-update-task-shipped.png',
      ]);
      expect(
        manifest.artifacts
          .filter((a) => a.kind !== 'screenshot')
          .map((a) => a.kind)
          .sort(),
      ).toEqual(['app-log', 'execution-plan', 'project-analysis', 'video']);
      const runDir = join(cwd, 'demopilot-output', 'runs', manifest.runId);
      for (const artifact of manifest.artifacts) {
        expect((await stat(join(runDir, artifact.path))).size).toBe(artifact.bytes);
      }

      stdout = '';
      expect(await runCli(['status', '--json'], io)).toBe(0);
      expect(RunManifestSchema.parse(JSON.parse(stdout)).runId).toBe(manifest.runId);
    }, 120_000);
  },
);
