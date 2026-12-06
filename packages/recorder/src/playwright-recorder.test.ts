import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { silentLogger } from '@demopilot/logger';
import { PlaywrightRecorder, getBrowserStatus, routeSlug } from './playwright-recorder.js';

describe('routeSlug', () => {
  it.each([
    ['/', 'home'],
    ['/app', 'app'],
    ['/app/settings?tab=1', 'app-settings'],
    ['/../../etc/passwd', 'etc-passwd'],
  ])('%s -> %s', (route, slug) => expect(routeSlug(route)).toBe(slug));
});

const browser = getBrowserStatus();

describe.skipIf(!browser.installed)(
  'PlaywrightRecorder (requires Chromium: pnpm browsers:install)',
  () => {
    let server: Server;
    let baseUrl = '';
    let dir = '';

    beforeAll(async () => {
      server = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(
          `<title>Test ${req.url}</title><h1>Hello</h1><img src="https://example.com/x.png"><div style="height:2000px"></div>`,
        );
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
      dir = await mkdtemp(join(tmpdir(), 'demopilot-rec-'));
    });

    afterAll(async () => {
      server.close();
      await rm(dir, { recursive: true, force: true });
    });

    it('captures screenshots and a video, and blocks external requests', async () => {
      const result = await new PlaywrightRecorder().capture({
        outputDir: dir,
        log: silentLogger,
        step: {
          kind: 'capture',
          id: 'capture',
          description: 'test',
          baseUrl,
          routes: ['/', '/second'],
          viewport: { width: 800, height: 600 },
          screenshots: true,
          video: true,
          blockExternalRequests: true,
          timeoutMs: 60_000,
        },
      });
      expect(result.pages.map((p) => [p.route, p.status, p.title])).toEqual([
        ['/', 200, 'Test /'],
        ['/second', 200, 'Test /second'],
      ]);
      expect(result.blockedRequests).toBeGreaterThanOrEqual(2);
      const kinds = result.files.map((f) => f.kind).sort();
      expect(kinds).toEqual(['screenshot', 'screenshot', 'video']);
      for (const file of result.files) expect((await stat(file.path)).size).toBeGreaterThan(0);
    }, 60_000);
  },
);
