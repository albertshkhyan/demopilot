import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CaptureStep } from '@demopilot/contracts';
import { silentLogger } from '@demopilot/logger';
import {
  PlaywrightRecorder,
  classifyLink,
  getBrowserStatus,
  routeSlug,
} from './playwright-recorder.js';

describe('routeSlug', () => {
  it.each([
    ['/', 'home'],
    ['/app', 'app'],
    ['/app/settings?tab=1', 'app-settings'],
    ['/../../etc/passwd', 'etc-passwd'],
  ])('%s -> %s', (route, slug) => expect(routeSlug(route)).toBe(slug));
});

describe('classifyLink', () => {
  const base = 'http://localhost:3000';
  it.each([
    ['/pricing', { route: '/pricing' }],
    ['http://localhost:3000/docs?page=2#intro', { route: '/docs?page=2' }],
    ['https://example.com/', { reason: 'other origin' }],
    ['http://localhost:3001/', { reason: 'other origin' }],
    ['mailto:a@example.com', { reason: 'mailto: link' }],
    ['/logout', { reason: 'looks state-changing (logout/delete/…)' }],
    ['/account/delete', { reason: 'looks state-changing (logout/delete/…)' }],
    ['/users/sign-out', { reason: 'looks state-changing (logout/delete/…)' }],
    ['/report.pdf', { reason: 'file download' }],
    ['/deleted-items', { route: '/deleted-items' }],
  ])('%s', (href, expected) => expect(classifyLink(href, base)).toEqual(expected));
});

/** Link graph for discovery: / → /a, /b ; /a → /c ; /c → /d. Plus traps that must be skipped. */
const LINKS: Record<string, string[]> = {
  '/': ['/a', '/b', '/logout', 'https://example.com/', '/file.pdf', '#top', '/a#again'],
  '/a': ['/c', '/'],
  '/b': [],
  '/c': ['/d'],
};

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
    let loggedOut = false;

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
      discover: null,
      timeoutMs: 60_000,
      ...overrides,
    });

    beforeAll(async () => {
      server = createServer((req, res) => {
        const path = req.url ?? '/';
        if (path === '/hang.png') return; // never answers: the page's load event never fires
        if (path === '/logout') loggedOut = true;
        if (path === '/stuck') {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<title>Stuck</title><h1>Almost there</h1><img src="/hang.png">');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html' });
        const links = (LINKS[path] ?? []).map((href) => `<a href="${href}">${href}</a>`).join(' ');
        res.end(PAGE(path) + links);
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
      dir = await mkdtemp(join(tmpdir(), 'demopilot-rec-'));
    });

    afterAll(async () => {
      server.closeAllConnections();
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

    it('records a page whose load event never fires instead of failing the capture', async () => {
      const warnings: string[] = [];
      const log = { ...silentLogger, warn: (message: string) => void warnings.push(message) };
      const result = await new PlaywrightRecorder().capture({
        outputDir: join(dir, 'stuck'),
        log,
        step: step({ routes: ['/stuck', '/'] }),
      });
      expect(result.pages.map((p) => [p.route, p.status, p.title])).toEqual([
        ['/stuck', 200, 'Stuck'],
        ['/', 200, 'Test /'],
      ]);
      expect(warnings).toContain('page did not finish loading; recording it as it is');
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

    it('discovers same-origin routes breadth-first within limits and skips unsafe links', async () => {
      const recorder = new PlaywrightRecorder();
      const deep = await recorder.discover({
        outputDir: dir,
        log: silentLogger,
        step: step({ discover: { maxRoutes: 10, maxDepth: 2 } }),
      });
      expect(deep.routes).toEqual(['/a', '/b', '/c']); // /d is depth 3
      expect(
        Object.fromEntries(deep.skipped.map((s) => [s.url.replace(baseUrl, ''), s.reason])),
      ).toMatchObject({
        '/logout': 'looks state-changing (logout/delete/…)',
        'https://example.com/': 'other origin',
        '/file.pdf': 'file download',
      });
      expect(loggedOut).toBe(false);

      const limited = await recorder.discover({
        outputDir: dir,
        log: silentLogger,
        step: step({ discover: { maxRoutes: 1, maxDepth: 3 } }),
      });
      expect(limited.routes).toEqual(['/a']);
    }, 60_000);
  },
);
