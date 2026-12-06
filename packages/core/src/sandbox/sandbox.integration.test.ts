/**
 * Real Docker sandbox test. Skipped (visibly) when Docker is unavailable; CI runs it.
 * Proves isolation claims from INSIDE the container rather than trusting configuration.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { silentLogger } from '@demopilot/logger';
import { NPM_MONOREPO_FILES, makeProject } from '../../../../tests/helpers/fixtures.js';
import { runCapture } from '../capture-run.js';
import type { Recorder } from '../recorder.js';
import { CONTAINER_LABEL, docker, getDockerStatus } from './docker.js';

const dockerStatus = await getDockerStatus();
if (process.env['DEMOPILOT_REQUIRE_DOCKER'] === '1' && !dockerStatus.available) {
  throw new Error(
    `DEMOPILOT_REQUIRE_DOCKER=1 but Docker is unavailable: ${dockerStatus.reason ?? ''}`,
  );
}
const PORT = 4396;

const probeServer = (hostMarker: string): string => `
const fs = require('fs');
const http = require('http');
let hostWrite = 'blocked';
try { fs.mkdirSync(require('path').dirname(${JSON.stringify(hostMarker)}), { recursive: true }); fs.writeFileSync(${JSON.stringify(hostMarker)}, 'x'); hostWrite = 'wrote-inside-container-only'; } catch {}
const report = {
  envFilePresent: fs.existsSync('.env'),
  keyFilePresent: fs.existsSync('certs/dev.key'),
  hostSecretVisible: Object.keys(process.env).includes('DEMOPILOT_TEST_HOST_SECRET'),
  uid: process.getuid(),
  hostWrite,
  rootFsWritable: (() => { try { fs.writeFileSync('/etc/demopilot-probe', 'x'); return true; } catch { return false; } })(),
  capEff: fs.readFileSync('/proc/self/status', 'utf8').match(/CapEff:\\s*(\\w+)/)[1],
  pidsMax: fs.readFileSync('/sys/fs/cgroup/pids.max', 'utf8').trim(),
};
http.createServer((q, s) => s.end(JSON.stringify(report))).listen(Number(process.env.PORT), '127.0.0.1');
`;

describe.skipIf(!dockerStatus.available)('container sandbox (requires Docker)', () => {
  let out = '';
  beforeAll(async () => {
    out = await mkdtemp(join(tmpdir(), 'demopilot-sbx-'));
  });
  afterAll(async () => {
    await rm(out, { recursive: true, force: true });
  });

  it('isolates files, secrets, privileges and cleans up after itself', async () => {
    const hostMarker = join(out, 'host-marker');
    const project = await makeProject({
      'package.json': { name: 'probe', scripts: { start: 'node probe.js' } },
      'probe.js': probeServer(hostMarker),
      '.env': 'SECRET=never-copied',
      'certs/dev.key': 'never-copied',
    });
    process.env['DEMOPILOT_TEST_HOST_SECRET'] = 'host-only';
    let body = '';
    const recorder: Recorder = {
      name: 'probe',
      async capture({ step }) {
        body = await (await fetch(step.baseUrl)).text();
        return { files: [], pages: [{ route: '/', status: 200, title: '' }], blockedRequests: 0 };
      },
    };
    try {
      const result = await runCapture({
        projectDir: project.dir,
        outputRoot: out,
        toolVersion: 'test',
        planOptions: { isolation: 'container', script: 'start', port: PORT },
        recorder,
        approve: () => Promise.resolve(true),
        log: silentLogger,
      });
      expect(result.manifest.status).toBe('succeeded');
      // The probe writes to the real host path; it can only land in the container's own filesystem.
      const report = JSON.parse(body) as Record<string, unknown>;
      expect(report).toMatchObject({
        envFilePresent: false,
        keyFilePresent: false,
        hostSecretVisible: false,
        uid: 1000,
        rootFsWritable: false,
        capEff: '0000000000000000',
        pidsMax: '512',
      });
      expect(['blocked', 'wrote-inside-container-only']).toContain(report['hostWrite']);
      await expect(readFile(hostMarker)).rejects.toThrow();

      const leftovers = await docker([
        'ps',
        '-a',
        '--filter',
        `label=${CONTAINER_LABEL}=${result.manifest.runId}`,
        '-q',
      ]);
      expect(leftovers.stdout.trim()).toBe('');
      const appLog = await readFile(join(result.runDir, 'app.log'), 'utf8');
      expect(appLog).toContain('not copied: .env');
      expect(appLog).toContain('not copied: certs/dev.key');
    } finally {
      delete process.env['DEMOPILOT_TEST_HOST_SECRET'];
      await project.cleanup();
    }
  }, 300_000);

  it('runs a monorepo package in its own directory inside the container', async () => {
    const project = await makeProject(NPM_MONOREPO_FILES);
    let title = '';
    const recorder: Recorder = {
      name: 'cwd',
      async capture({ step }) {
        title = await (await fetch(step.baseUrl)).text();
        return { files: [], pages: [{ route: '/', status: 200, title }], blockedRequests: 0 };
      },
    };
    try {
      const result = await runCapture({
        projectDir: project.dir,
        outputRoot: out,
        toolVersion: 'test',
        workspacePackage: 'apps/web',
        planOptions: { isolation: 'container', port: PORT + 7 },
        recorder,
        approve: () => Promise.resolve(true),
        log: silentLogger,
      });
      expect(result.manifest.status).toBe('succeeded');
      expect(title).toBe('<title>cwd web</title>');
    } finally {
      await project.cleanup();
    }
  }, 300_000);
});
