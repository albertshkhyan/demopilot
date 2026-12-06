import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunManifestSchema } from '@demopilot/contracts';
import { silentLogger } from '@demopilot/logger';
import {
  EXAMPLE_WEB_DEMO,
  NPM_MONOREPO_FILES,
  makeProject,
} from '../../../tests/helpers/fixtures.js';
import { readLatestRun } from './artifacts.js';
import { runCapture } from './capture-run.js';
import type { Recorder } from './recorder.js';

/** Fake recorder: proves the app is really serving, without needing a browser. */
const fetchingRecorder: Recorder = {
  name: 'fetch',
  async capture({ step }) {
    const pages = [];
    for (const route of step.routes) {
      const res = await fetch(new URL(route, step.baseUrl));
      const html = await res.text();
      pages.push({
        route,
        status: res.status,
        title: /<title>(.*?)<\/title>/.exec(html)?.[1] ?? '',
      });
    }
    return { files: [], pages, blockedRequests: 0 };
  },
};

let out = '';
beforeEach(async () => {
  out = await mkdtemp(join(tmpdir(), 'demopilot-out-'));
});
afterEach(async () => {
  await rm(out, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('runCapture', () => {
  it('launches the example app, records, stops it, and writes an honest manifest', async () => {
    const result = await runCapture({
      projectDir: EXAMPLE_WEB_DEMO,
      outputRoot: out,
      toolVersion: 'test',
      planOptions: { script: 'start', routes: ['/', '/app'], port: 4391 },
      recorder: fetchingRecorder,
      approve: () => Promise.resolve(true),
      log: silentLogger,
    });
    expect(result.manifest.status).toBe('succeeded');
    expect(result.capture?.pages.map((p) => [p.status, p.title])).toEqual([
      [200, 'Pulseboard — Async standups for focused teams'],
      [200, 'Pulseboard — Team board'],
    ]);
    const byStatus = (s: string) =>
      result.manifest.stages.filter((x) => x.status === s).map((x) => x.id);
    expect(byStatus('succeeded')).toEqual([
      'discovery',
      'analysis',
      'environment-detection',
      'launch',
      'recording',
      'export',
    ]);
    expect(byStatus('skipped')).toEqual([
      'exploration',
      'storyboard',
      'script',
      'voice-over',
      'composition',
      'quality-validation',
    ]);
    expect(byStatus('not_implemented')).toEqual([
      'feature-identification',
      'marketing-strategy',
      'interaction-planning',
    ]);

    // Persisted manifest is valid and matches; the app was stopped.
    const persisted = RunManifestSchema.parse(
      JSON.parse(await readFile(join(result.runDir, 'run-manifest.json'), 'utf8')),
    );
    expect(persisted.status).toBe('succeeded');
    expect((await readLatestRun(out))?.manifest.runId).toBe(result.manifest.runId);
    await expect(fetch('http://localhost:4391/')).rejects.toThrow();
    expect(await readFile(join(result.runDir, 'app.log'), 'utf8')).toContain('Pulseboard running');
  });

  it('runs the exploration stage when discovery is requested and records the routes', async () => {
    const recorded: string[][] = [];
    const exploring: Recorder = {
      name: 'exploring',
      discover: () =>
        Promise.resolve({
          routes: ['/app'],
          pagesVisited: 1,
          skipped: [{ url: 'https://example.com/', reason: 'other origin' }],
        }),
      capture: ({ step }) => {
        recorded.push([...step.routes]);
        return fetchingRecorder.capture({ step, outputDir: out, log: silentLogger });
      },
    };
    const result = await runCapture({
      projectDir: EXAMPLE_WEB_DEMO,
      outputRoot: out,
      toolVersion: 'test',
      planOptions: {
        script: 'start',
        port: 4397,
        routes: ['/'],
        discover: { maxRoutes: 3, maxDepth: 1 },
      },
      recorder: exploring,
      approve: () => Promise.resolve(true),
      log: silentLogger,
    });
    expect(result.manifest.stages.find((s) => s.id === 'exploration')).toMatchObject({
      status: 'succeeded',
      message: expect.stringContaining('/app') as unknown,
    });
    expect(recorded).toEqual([['/', '/app']]);
    const saved = JSON.parse(
      await readFile(join(result.runDir, 'discovered-routes.json'), 'utf8'),
    ) as { discovered: string[] };
    expect(saved.discovered).toEqual(['/app']);
    expect(result.manifest.artifacts.some((a) => a.kind === 'discovered-routes')).toBe(true);
  });

  it('launches one package of a monorepo in its own directory', async () => {
    const mono = await makeProject(NPM_MONOREPO_FILES);
    try {
      const result = await runCapture({
        projectDir: mono.dir,
        outputRoot: out,
        toolVersion: 'test',
        workspacePackage: '@mono/web',
        planOptions: { port: 4401 },
        recorder: fetchingRecorder,
        approve: () => Promise.resolve(true),
        log: silentLogger,
      });
      expect(result.manifest.status).toBe('succeeded');
      expect(result.capture?.pages.map((p) => p.title)).toEqual(['cwd web']);
    } finally {
      await mono.cleanup();
    }
  });

  it('executes nothing when the plan is rejected', async () => {
    const { dir, cleanup } = await makeProject({
      'package.json': {
        scripts: { dev: "node -e \"require('fs').writeFileSync('ran','1')\" --port 4392" },
      },
    });
    try {
      const result = await runCapture({
        projectDir: dir,
        outputRoot: out,
        toolVersion: 'test',
        recorder: fetchingRecorder,
        approve: () => Promise.resolve(false),
        log: silentLogger,
      });
      expect(result.manifest.status).toBe('rejected');
      expect(result.manifest.stages.find((s) => s.id === 'launch')?.status).toBe('skipped');
      await expect(readFile(join(dir, 'ran'))).rejects.toThrow();
    } finally {
      await cleanup();
    }
  });

  it('fails with PLAN_CHANGED when the reviewed plan id does not match', async () => {
    await expect(
      runCapture({
        projectDir: EXAMPLE_WEB_DEMO,
        outputRoot: out,
        toolVersion: 'test',
        recorder: fetchingRecorder,
        planOptions: { script: 'start', port: 4395 },
        expectedPlanId: '0'.repeat(64),
        approve: () => Promise.resolve(true),
        log: silentLogger,
      }),
    ).rejects.toMatchObject({ code: 'PLAN_CHANGED' });
    expect((await readLatestRun(out))?.manifest.status).toBe('failed');
  });

  it('says the app stopped when it dies during recording, instead of blaming the browser', async () => {
    const { dir, cleanup } = await makeProject({
      'package.json': { scripts: { start: 'node server.js' } },
      // Answers /, and exits like an out-of-memory kill when /die is requested.
      'server.js': `require('node:http').createServer((q, r) => {
        if (q.url === '/die') process.exit(137);
        r.end('<title>ok</title>');
      }).listen(Number(process.env.PORT), '127.0.0.1');`,
    });
    const dyingRecorder: Recorder = {
      name: 'dying',
      async capture({ step }) {
        await fetch(new URL('/die', step.baseUrl)).catch(() => undefined);
        for (let i = 0; i < 50; i++) {
          if (
            !(await fetch(step.baseUrl).then(
              () => true,
              () => false,
            ))
          )
            break;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error('page.goto: net::ERR_EMPTY_RESPONSE');
      },
    };
    try {
      await expect(
        runCapture({
          projectDir: dir,
          outputRoot: out,
          toolVersion: 'test',
          planOptions: { script: 'start', port: 4404 },
          recorder: dyingRecorder,
          approve: () => Promise.resolve(true),
          log: silentLogger,
        }),
      ).rejects.toMatchObject({
        code: 'CAPTURE_FAILED',
        message: expect.stringMatching(
          /^The app stopped while it was being recorded \(page\.goto: net::ERR_EMPTY_RESPONSE\)\. See app\.log\..*out of memory\.$/,
        ) as unknown,
      });
    } finally {
      await cleanup();
    }
  });

  it('reports a launch that exits early instead of hanging', async () => {
    const { dir, cleanup } = await makeProject({
      'package.json': { scripts: { dev: 'node -e "process.exit(1)" --port 4393' } },
    });
    try {
      await expect(
        runCapture({
          projectDir: dir,
          outputRoot: out,
          toolVersion: 'test',
          recorder: fetchingRecorder,
          approve: () => Promise.resolve(true),
          log: silentLogger,
        }),
      ).rejects.toMatchObject({ code: 'PROCESS_EXITED' });
      const latest = await readLatestRun(out);
      expect(latest?.manifest.stages.find((s) => s.id === 'launch')?.status).toBe('failed');
      expect(latest?.manifest.stages.find((s) => s.id === 'recording')?.status).toBe('skipped');
    } finally {
      await cleanup();
    }
  });
});
