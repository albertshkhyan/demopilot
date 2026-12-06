import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ExecutionPlanSchema,
  FeatureReportSchema,
  ProjectAnalysisSchema,
} from '@demopilot/contracts';
import { EXAMPLE_WEB_DEMO, MONOREPO_FILES, makeProject } from '../../../tests/helpers/fixtures.js';
import { runCli, type CliDeps } from './cli.js';
import type { CliIO } from './io.js';

interface TestIO extends CliIO {
  stdout: string;
  stderr: string;
}

function testIO(cwd: string, interactive = false, answer = false): TestIO {
  const io: TestIO = {
    stdout: '',
    stderr: '',
    out: (t) => void (io.stdout += t + '\n'),
    err: (t) => void (io.stderr += t + '\n'),
    interactive,
    confirm: () => Promise.resolve(answer),
    env: {},
    cwd,
  };
  return io;
}

const noBrowserDeps: CliDeps = {
  createRecorder: () => Promise.reject(new Error('recorder must not be created in this test')),
  browserStatus: () => Promise.resolve({ installed: false, executablePath: '/nowhere' }),
  ffmpegStatus: () => Promise.resolve({ available: false, missing: ['test'] }),
  voiceStatus: () => Promise.resolve([]),
  // Every package manager on PATH, corepack too: plans do not depend on this machine.
  findExecutable: (name) => Promise.resolve(`/usr/bin/${name}`),
  dockerStatus: () => Promise.resolve({ available: false, reason: 'test' }),
};

let cwd = '';
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'demopilot-cli-'));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

describe('demopilot CLI', () => {
  it('analyze prints a summary and writes a schema-valid report', async () => {
    const io = testIO(cwd);
    expect(await runCli(['analyze', EXAMPLE_WEB_DEMO], io, noBrowserDeps)).toBe(0);
    expect(io.stdout).toContain('pulseboard-web-demo');
    const written = JSON.parse(
      await readFile(join(cwd, 'demopilot-output', 'project-analysis.json'), 'utf8'),
    ) as unknown;
    expect(ProjectAnalysisSchema.parse(written).kinds).toEqual(['web-app']);
  });

  it('analyze --json --no-write prints JSON and writes nothing', async () => {
    const io = testIO(cwd);
    expect(
      await runCli(['analyze', EXAMPLE_WEB_DEMO, '--json', '--no-write'], io, noBrowserDeps),
    ).toBe(0);
    expect(ProjectAnalysisSchema.parse(JSON.parse(io.stdout)).project.name).toBe(
      'pulseboard-web-demo',
    );
    await expect(
      readFile(join(cwd, 'demopilot-output', 'project-analysis.json')),
    ).rejects.toThrow();
  });

  it('plan writes a schema-valid plan and states that nothing ran', async () => {
    const io = testIO(cwd);
    expect(
      await runCli(
        ['plan', EXAMPLE_WEB_DEMO, '--route', '/', '--route', '/app', '--viewport', '1024x768'],
        io,
        noBrowserDeps,
      ),
    ).toBe(0);
    const plan = ExecutionPlanSchema.parse(
      JSON.parse(await readFile(join(cwd, 'demopilot-output', 'execution-plan.json'), 'utf8')),
    );
    expect(plan.steps[2]).toMatchObject({
      routes: ['/', '/app'],
      viewport: { width: 1024, height: 768 },
    });
    expect(io.stderr).toContain('Nothing was executed');
  });

  it('init writes a config from the analysis and refuses to overwrite it', async () => {
    const { dir, cleanup } = await makeProject({
      'package.json': { scripts: { dev: 'vite --port 3100' }, devDependencies: { vite: '7' } },
    });
    try {
      const io = testIO(cwd);
      expect(await runCli(['init', dir], io, noBrowserDeps)).toBe(0);
      const written = JSON.parse(
        await readFile(join(dir, 'demopilot.config.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(written).toMatchObject({ script: 'dev', port: 3100, routes: ['/'], flows: [] });
      const again = testIO(cwd);
      expect(await runCli(['init', dir], again, noBrowserDeps)).toBe(1);
      expect(again.stderr).toMatch(/already exists/);
      expect(await runCli(['init', dir, '--force'], testIO(cwd), noBrowserDeps)).toBe(0);
    } finally {
      await cleanup();
    }
  });

  it('plan takes a sandbox memory limit and shows it', async () => {
    const io = testIO(cwd);
    const args = ['plan', EXAMPLE_WEB_DEMO, '--isolation', 'container', '--json', '--no-write'];
    expect(await runCli([...args, '--sandbox-memory', '4096'], io, noBrowserDeps)).toBe(0);
    expect(ExecutionPlanSchema.parse(JSON.parse(io.stdout)).isolation).toMatchObject({
      mode: 'container',
      limits: { memoryMb: 4096 },
    });
    const bad = testIO(cwd);
    expect(await runCli([...args, '--sandbox-memory', '100'], bad, noBrowserDeps)).toBe(2);
    expect(bad.stderr).toContain('between 256 and 65536');
  });

  it('plan uses the project config, and command-line options override it', async () => {
    const io = testIO(cwd);
    expect(
      await runCli(['plan', EXAMPLE_WEB_DEMO, '--json', '--no-write'], io, noBrowserDeps),
    ).toBe(0);
    const plan = ExecutionPlanSchema.parse(JSON.parse(io.stdout));
    expect(plan.steps.find((s) => s.kind === 'capture')).toMatchObject({
      routes: ['/', '/app'],
      flows: [{ name: 'post-update' }],
    });
    expect(io.stderr).toMatch(/Using config/);

    const override = testIO(cwd);
    expect(
      await runCli(
        ['plan', EXAMPLE_WEB_DEMO, '--json', '--no-write', '--route', '/app', '--no-video'],
        override,
        noBrowserDeps,
      ),
    ).toBe(0);
    expect(
      ExecutionPlanSchema.parse(JSON.parse(override.stdout)).steps.find(
        (s) => s.kind === 'capture',
      ),
    ).toMatchObject({ routes: ['/app'], video: false });

    const ignored = testIO(cwd);
    expect(
      await runCli(
        ['plan', EXAMPLE_WEB_DEMO, '--json', '--no-write', '--no-config'],
        ignored,
        noBrowserDeps,
      ),
    ).toBe(0);
    expect(
      ExecutionPlanSchema.parse(JSON.parse(ignored.stdout)).steps.find((s) => s.kind === 'capture'),
    ).toMatchObject({ routes: ['/'], flows: [] });
  });

  it('rejects a project config that tries to set security options', async () => {
    const { dir, cleanup } = await makeProject({
      'package.json': { scripts: { dev: 'vite' }, devDependencies: { vite: '7' } },
      'demopilot.config.json': { isolation: 'host' },
    });
    try {
      const io = testIO(cwd);
      expect(await runCli(['plan', dir, '--no-write'], io, noBrowserDeps)).toBe(1);
      expect(io.stderr).toMatch(/CONFIG_INVALID.*command line only/);
    } finally {
      await cleanup();
    }
  });

  it('analyze lists workspace packages, and plan --package targets one of them', async () => {
    const mono = await makeProject(MONOREPO_FILES);
    try {
      const io = testIO(cwd);
      expect(await runCli(['analyze', mono.dir, '--no-write'], io, noBrowserDeps)).toBe(0);
      expect(io.stdout).toContain('Workspace packages (from pnpm-workspace.yaml)');
      expect(io.stdout).toContain(
        '• apps/web (@mono/web) — Node.js server script (heuristic); launch: start',
      );
      expect(io.stdout).toContain('--package apps/web');

      const planIO = testIO(cwd);
      const args = ['plan', mono.dir, '--package', 'apps/web', '--port', '4402', '--json'];
      expect(await runCli([...args, '--no-write'], planIO, noBrowserDeps)).toBe(0);
      const plan = ExecutionPlanSchema.parse(JSON.parse(planIO.stdout));
      expect(plan.steps.find((s) => s.kind === 'run-script')).toMatchObject({
        cwd: 'apps/web',
        argv: ['pnpm', 'run', 'start'],
      });

      const bad = testIO(cwd);
      expect(await runCli(['plan', mono.dir, '--package', 'nope'], bad, noBrowserDeps)).toBe(1);
      expect(bad.stderr).toContain('No workspace package "nope"');
    } finally {
      await mono.cleanup();
    }
  });

  it('features shows what would be sent and sends nothing without approval', async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        requests.push(body);
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                audience: 'Small teams',
                features: [
                  {
                    name: 'Async standups',
                    summary: 'Post updates without meetings.',
                    userValue: 'Fewer meetings',
                    evidence: ['README: intro'],
                    suggestedRoutes: ['/app'],
                    confidence: 'high',
                  },
                ],
              }),
            },
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const args = [
      'features',
      EXAMPLE_WEB_DEMO,
      '--provider',
      'ollama',
      '--model',
      'local-model',
      '--base-url',
      baseUrl,
    ];
    try {
      const refused = testIO(cwd);
      expect(await runCli(args, refused, noBrowserDeps)).toBe(3);
      expect(refused.stderr).toContain(
        `About to send to ollama (${baseUrl}), model local-model — on this machine:`,
      );
      expect(refused.stderr).toMatch(/• project-analysis\.json \(/);
      expect(refused.stderr).toContain('Nothing was sent.');
      expect(requests).toHaveLength(0);

      const io = testIO(cwd);
      expect(await runCli([...args, '--yes', '--json'], io, noBrowserDeps)).toBe(0);
      expect(requests).toHaveLength(1);
      const report = FeatureReportSchema.parse(JSON.parse(io.stdout));
      expect(report.features.map((f) => f.name)).toEqual(['Async standups']);
      expect(report.model).toMatchObject({
        provider: 'ollama',
        model: 'local-model',
        endpoint: baseUrl,
      });
      const written = FeatureReportSchema.parse(
        JSON.parse(await readFile(join(cwd, 'demopilot-output', 'features.json'), 'utf8')),
      );
      expect(written).toEqual(report);

      const text = testIO(cwd);
      expect(await runCli([...args, '--yes', '--no-write'], text, noBrowserDeps)).toBe(0);
      expect(text.stdout).toContain('1. Async standups [high]');
      expect(text.stdout).toContain('AI-generated, review before use');
    } finally {
      server.close();
    }
  });

  it('features refuses to run without an API key and never reads the project env', async () => {
    const dir = await makeProject({
      'package.json': { name: 'x' },
      '.env': 'ANTHROPIC_API_KEY=from-project',
    });
    try {
      const io = testIO(cwd);
      const code = await runCli(
        ['features', dir.dir, '--provider', 'anthropic', '--model', 'm', '--yes'],
        io,
        noBrowserDeps,
      );
      expect(code).toBe(1);
      expect(io.stderr).toContain('Set ANTHROPIC_API_KEY in your environment');
      await expect(stat(join(cwd, 'demopilot-output', 'features.json'))).rejects.toThrow();
    } finally {
      await dir.cleanup();
    }
  });

  it('returns usage errors for bad options and missing projects', async () => {
    expect(
      await runCli(['plan', EXAMPLE_WEB_DEMO, '--port', 'abc'], testIO(cwd), noBrowserDeps),
    ).toBe(2);
    expect(
      await runCli(['plan', EXAMPLE_WEB_DEMO, '--viewport', 'big'], testIO(cwd), noBrowserDeps),
    ).toBe(2);
    const io = testIO(cwd);
    expect(await runCli(['analyze', join(cwd, 'missing')], io, noBrowserDeps)).toBe(1);
    expect(io.stderr).toMatch(/Not a directory/);
  });

  it('planned commands say so and exit non-zero', async () => {
    for (const argv of [['generate', '.', '--mode', 'marketing']]) {
      const io = testIO(cwd);
      expect(await runCli(argv, io, noBrowserDeps)).toBe(2);
      expect(io.stderr).toMatch(/NOT implemented yet\. Nothing was done\./);
    }
  });

  it('status reports when there are no runs', async () => {
    const io = testIO(cwd);
    expect(await runCli(['status'], io, noBrowserDeps)).toBe(1);
    expect(io.stderr).toMatch(/No runs found/);
  });

  it('doctor fails when Chromium is missing', async () => {
    const io = testIO(cwd);
    expect(await runCli(['doctor'], io, noBrowserDeps)).toBe(1);
    expect(io.stdout).toMatch(/✗ Playwright Chromium/);
    expect(io.stdout).toMatch(/! FFmpeg \(optional\)\s+test — needed only for demopilot compose/);
  });

  it('plan uses corepack on the host only for package managers missing from PATH', async () => {
    const mono = await makeProject(MONOREPO_FILES);
    try {
      const io = testIO(cwd);
      const deps: CliDeps = {
        ...noBrowserDeps,
        findExecutable: (name) => Promise.resolve(name === 'pnpm' ? undefined : `/usr/bin/${name}`),
      };
      const args = [
        'plan',
        mono.dir,
        '--package',
        'apps/web',
        '--port',
        '4403',
        '--json',
        '--no-write',
      ];
      expect(await runCli(args, io, deps)).toBe(0);
      const plan = ExecutionPlanSchema.parse(JSON.parse(io.stdout));
      expect(plan.steps.find((s) => s.kind === 'run-script')).toMatchObject({
        argv: ['corepack', 'pnpm', 'run', 'start'],
      });
    } finally {
      await mono.cleanup();
    }
  });

  it('compose explains how to get FFmpeg, and needs a run', async () => {
    const io = testIO(cwd);
    expect(await runCli(['compose'], io, noBrowserDeps)).toBe(1);
    expect(io.stderr).toContain('FFmpeg is required for compose');
    const withFfmpeg: CliDeps = {
      ...noBrowserDeps,
      ffmpegStatus: () => Promise.resolve({ available: true, missing: [] }),
    };
    const none = testIO(cwd);
    expect(await runCli(['compose'], none, withFfmpeg)).toBe(1);
    expect(none.stderr).toContain('No runs found. Run demopilot capture first.');
    const bad = testIO(cwd);
    expect(await runCli(['compose', '--transitions', 'wobble'], bad, withFfmpeg)).toBe(2);
    expect(bad.stderr).toMatch(/Allowed choices are .*noise-dissolve, zoom-warp, lens/);
    const noMusic = testIO(cwd);
    expect(await runCli(['compose', '--music', 'missing.mp3'], noMusic, withFfmpeg)).toBe(1);
    expect(noMusic.stderr).toContain('--music must be none, generated, or an audio file');
  });

  it('--help and --version succeed', async () => {
    const io = testIO(cwd);
    expect(await runCli(['--help'], io, noBrowserDeps)).toBe(0);
    expect(io.stdout).toMatch(/\[planned/);
    expect(await runCli(['--version'], testIO(cwd), noBrowserDeps)).toBe(0);
  });
});
