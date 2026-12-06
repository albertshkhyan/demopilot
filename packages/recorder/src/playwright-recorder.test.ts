import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CaptureStep } from '@demopilot/contracts';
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

const PAGE = (url: string): string =>
  `<title>Test ${url}</title><h1>Hello</h1><img src="https://example.com/x.png">` +
  `<input id="q"><button id="go" onclick="document.getElementById('out').textContent='You typed: '+document.getElementById('q').value">Go</button>` +
  `<p id="out"></p><div style="height:2000px"></div>`;

describe.skipIf(!getBrowserStatus().installed)(
  'PlaywrightRecorder (requires Chromium: pnpm browsers:install)',
  () => {
    let server: Server;
    let baseUrl = '';
    let dir = '';

    const step = (overrides: Partial<CaptureStep>): CaptureStep => ({
      kind: 'capture',
      id: 'capture',
      description: 'test',
      baseUrl,
      routes: ['/'],
      viewport: { width: 800, height: 600 },
      screenshots: true,
      video: false,
      blockExternalRequests: true,
      flows: [],
      timeoutMs: 60_000,
      ...overrides,
    });

    beforeAll(async () => {
      server = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(PAGE(req.url ?? '/'));
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
      dir = await mkdtemp(join(tmpdir(), 'demopilot-rec-'));
    });

    afterAll(async () => {
      server.close();
      await rm(dir, { recursive: true, force: true });
    });

    it('captures routes, runs flows, records video, and blocks external requests', async () => {
      const result = await new PlaywrightRecorder().capture({
        outputDir: dir,
        log: silentLogger,
        step: step({
          routes: ['/', '/second'],
          video: true,
          flows: [
            {
              name: 'search',
              route: '/',
              steps: [
                { action: 'type', selector: '#q', text: 'demo', delayMs: 0 },
                { action: 'click', selector: '#go' },
                { action: 'waitFor', selector: 'text=You typed: demo' },
                { action: 'screenshot', name: 'result' },
              ],
            },
          ],
        }),
      });
      expect(result.pages.map((p) => [p.route, p.status, p.title])).toEqual([
        ['/', 200, 'Test /'],
        ['/second', 200, 'Test /second'],
        ['/ [flow: search]', null, 'Test /'],
      ]);
      expect(result.blockedRequests).toBeGreaterThanOrEqual(2);
      expect(result.files.map((f) => basename(f.path))).toEqual([
        '01-home.png',
        '02-second.png',
        '03-search-result.png',
        'session.webm',
      ]);
      for (const file of result.files) expect((await stat(file.path)).size).toBeGreaterThan(0);
    }, 60_000);

    it('reports which flow step failed', async () => {
      await expect(
        new PlaywrightRecorder().capture({
          outputDir: dir,
          log: silentLogger,
          step: step({
            flows: [
              {
                name: 'broken',
                route: '/',
                steps: [
                  { action: 'wait', ms: 1 },
                  { action: 'click', selector: '#does-not-exist' },
                ],
              },
            ],
          }),
        }),
      ).rejects.toThrow(/Flow "broken" step 2 \(click\) failed/);
    }, 60_000);
  },
);
