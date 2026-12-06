import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page, type Response } from 'playwright';
import type { FlowAction } from '@demopilot/contracts';
import {
  DemoPilotError,
  isLoopbackHost,
  type CaptureRequest,
  type CaptureResult,
  type DiscoveryResult,
  type CapturedFile,
  type CapturedPage,
  type CapturedSegment,
  type Recorder,
} from '@demopilot/core';

export interface BrowserStatus {
  readonly installed: boolean;
  readonly executablePath: string;
}

/** Whether Playwright's Chromium build is installed. Never downloads anything. */
export function getBrowserStatus(): BrowserStatus {
  const executablePath = chromium.executablePath();
  return { installed: existsSync(executablePath), executablePath };
}

/** File-name-safe slug for a route: "/" -> "home", "/app/settings" -> "app-settings". */
export function routeSlug(route: string): string {
  const slug = route
    .replace(/[?#].*$/, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 60);
  return slug || 'home';
}

/**
 * Captures screenshots and a video of a running web app with headless Chromium.
 *
 * The browser context: blocks requests to non-loopback hosts (when the plan says so),
 * blocks service workers, refuses downloads, and grants no permissions.
 * Interaction is deterministic: each route is loaded, screenshotted, then scrolled.
 */
export class PlaywrightRecorder implements Recorder {
  readonly name = 'playwright-chromium';

  /**
   * Breadth-first crawl of same-origin links, starting from the step's routes. Uses its own
   * context (no video) with the same network policy. GET navigations only; links that look
   * state-changing are never followed.
   */
  async discover(request: CaptureRequest): Promise<DiscoveryResult> {
    const { step, log } = request;
    const limits = step.discover;
    if (!limits) return { routes: [], pagesVisited: 0, skipped: [] };
    if (!getBrowserStatus().installed) {
      throw new DemoPilotError(
        'CAPTURE_FAILED',
        'Chromium for Playwright is not installed. Run: pnpm browsers:install',
      );
    }
    const known = new Set(step.routes);
    const discovered: string[] = [];
    const skipped = new Map<string, string>();
    let queue = step.routes.map((route) => ({ route, depth: 0 }));
    let pagesVisited = 0;
    const browser = await chromium.launch({ headless: true });
    const abort = (): void => void browser.close();
    request.signal?.addEventListener('abort', abort, { once: true });
    try {
      const context = await browser.newContext({
        viewport: step.viewport,
        acceptDownloads: false,
        serviceWorkers: 'block',
        permissions: [],
      });
      await applyNetworkPolicy(context, step.blockExternalRequests, log, () => undefined);
      const page = await context.newPage();
      while (queue.length > 0 && discovered.length < limits.maxRoutes) {
        const next: typeof queue = [];
        for (const { route, depth } of queue) {
          if (discovered.length >= limits.maxRoutes) break;
          const response = await navigate(page, new URL(route, step.baseUrl).toString(), log).catch(
            () => null,
          );
          pagesVisited++;
          if (!response || response.status() >= 400) continue;
          await page.waitForLoadState('networkidle', { timeout: 3_000 }).catch(() => undefined);
          const hrefs: unknown = await page.evaluate(
            "Array.from(document.querySelectorAll('a[href]'), (a) => a.href)",
          );
          for (const href of Array.isArray(hrefs) ? hrefs : []) {
            if (typeof href !== 'string') continue;
            const verdict = classifyLink(href, step.baseUrl);
            if ('reason' in verdict) {
              if (skipped.size < 200) skipped.set(href, verdict.reason);
              continue;
            }
            if (known.has(verdict.route)) continue;
            known.add(verdict.route);
            if (discovered.length >= limits.maxRoutes) {
              skipped.set(href, 'route limit reached');
              continue;
            }
            discovered.push(verdict.route);
            log.info('discovered route', { route: verdict.route, depth: depth + 1 });
            if (depth + 1 < limits.maxDepth) next.push({ route: verdict.route, depth: depth + 1 });
          }
        }
        queue = next;
      }
      return {
        routes: discovered,
        pagesVisited,
        skipped: [...skipped].map(([url, reason]) => ({ url, reason })),
      };
    } finally {
      request.signal?.removeEventListener('abort', abort);
      await browser.close().catch(() => undefined);
    }
  }

  async capture(request: CaptureRequest): Promise<CaptureResult> {
    const { step, outputDir, log } = request;
    if (!getBrowserStatus().installed) {
      throw new DemoPilotError(
        'CAPTURE_FAILED',
        'Chromium for Playwright is not installed. Run: pnpm browsers:install',
      );
    }
    const screenshotDir = join(outputDir, 'screenshots');
    const videoDir = join(outputDir, 'recordings');
    await mkdir(screenshotDir, { recursive: true });
    if (step.video) await mkdir(videoDir, { recursive: true });

    let browser: Browser | undefined;
    const files: CapturedFile[] = [];
    const pages: CapturedPage[] = [];
    const timeline: CapturedSegment[] = [];
    let blockedRequests = 0;
    const abort = (): void => void browser?.close();
    request.signal?.addEventListener('abort', abort, { once: true });

    try {
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext({
        viewport: step.viewport,
        acceptDownloads: false,
        serviceWorkers: 'block',
        permissions: [],
        ...(step.video ? { recordVideo: { dir: videoDir, size: step.viewport } } : {}),
      });
      await applyNetworkPolicy(context, step.blockExternalRequests, log, () => blockedRequests++);

      const page = await context.newPage();
      // Playwright starts the page's video when the page is created.
      const t0 = performance.now();
      const elapsed = (): number => Math.round(performance.now() - t0);
      for (const [index, route] of step.routes.entries()) {
        const url = new URL(route, step.baseUrl).toString();
        log.info('capturing route', { route });
        const response = await navigate(page, url, log);
        await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
        const shot = join(
          screenshotDir,
          `${String(index + 1).padStart(2, '0')}-${routeSlug(route)}.png`,
        );
        const startMs = elapsed();
        await page.screenshot({ path: shot, fullPage: false });
        files.push({ kind: 'screenshot', path: shot });
        const title = await page.title();
        pages.push({ route, status: response?.status() ?? null, title });
        if (step.video) await smoothScroll(page);
        timeline.push({
          kind: 'route',
          label: route,
          route,
          title,
          startMs,
          endMs: elapsed(),
          screenshots: [shot],
        });
      }

      let shotIndex = step.routes.length;
      for (const flow of step.flows) {
        log.info('running flow', { flow: flow.name, steps: flow.steps.length });
        await navigate(page, new URL(flow.route, step.baseUrl).toString(), log);
        const startMs = elapsed();
        const flowShots: string[] = [];
        for (const [i, action] of flow.steps.entries()) {
          try {
            const shot = await runAction(page, action, step.baseUrl);
            if (shot) {
              const path = join(
                screenshotDir,
                `${String(++shotIndex).padStart(2, '0')}-${flow.name}-${shot}.png`,
              );
              await page.screenshot({ path, fullPage: false });
              files.push({ kind: 'screenshot', path });
              flowShots.push(path);
            }
          } catch (error) {
            const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
            throw new DemoPilotError(
              'CAPTURE_FAILED',
              `Flow "${flow.name}" step ${i + 1} (${action.action}) failed: ${message}`,
            );
          }
        }
        const title = await page.title();
        pages.push({ route: `${flow.route} [flow: ${flow.name}]`, status: null, title });
        if (step.video) await page.waitForTimeout(800); // let the result settle on screen
        timeline.push({
          kind: 'flow',
          label: flow.name,
          route: flow.route,
          title,
          startMs,
          endMs: elapsed(),
          screenshots: flowShots,
        });
      }

      const video = page.video();
      await context.close(); // finalises the video file
      if (video) {
        const target = join(videoDir, 'session.webm');
        await video.saveAs(target);
        await video.delete();
        files.push({ kind: 'video', path: target });
      }
      return { files, pages, blockedRequests, timeline };
    } catch (error) {
      if (error instanceof DemoPilotError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new DemoPilotError('CAPTURE_FAILED', `Browser capture failed: ${message}`, {
        cause: error,
      });
    } finally {
      request.signal?.removeEventListener('abort', abort);
      await browser?.close().catch(() => undefined);
    }
  }
}

/** Abort non-loopback requests when the plan says so. */
async function applyNetworkPolicy(
  context: BrowserContext,
  block: boolean,
  log: CaptureRequest['log'],
  onBlocked: () => void,
): Promise<void> {
  if (!block) return;
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    const local =
      url.protocol === 'data:' || url.protocol === 'blob:' || isLoopbackHost(url.hostname);
    if (local) return route.continue();
    onBlocked();
    log.debug('blocked external request', { host: url.hostname });
    return route.abort('blockedbyclient');
  });
}

/** Links that could change server state or download files are never followed during discovery. */
const UNSAFE_PATH =
  /(^|[/_-])(log-?out|sign-?out|delete|destroy|remove|unsubscribe|reset)([/_.-]|$)/i;
const FILE_EXTENSION =
  /\.(pdf|zip|gz|tgz|dmg|exe|pkg|msi|png|jpe?g|gif|svg|webp|mp4|webm|mp3|csv|xlsx?|docx?|json|xml|txt)$/i;

/**
 * Decide whether a link found on a page becomes a route to capture. Returns the route
 * (path + query, no fragment) or the reason it was skipped.
 */
export function classifyLink(
  href: string,
  baseUrl: string,
): { route: string } | { reason: string } {
  let url: URL;
  try {
    url = new URL(href, baseUrl);
  } catch {
    return { reason: 'invalid URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return { reason: `${url.protocol} link` };
  if (url.origin !== new URL(baseUrl).origin) return { reason: 'other origin' };
  if (UNSAFE_PATH.test(url.pathname)) return { reason: 'looks state-changing (logout/delete/…)' };
  if (FILE_EXTENSION.test(url.pathname)) return { reason: 'file download' };
  return { route: `${url.pathname}${url.search}` };
}

const ACTION_TIMEOUT_MS = 10_000;

/** Execute one flow action. Returns a screenshot name when the action asks for one. */
async function runAction(
  page: Page,
  action: FlowAction,
  baseUrl: string,
): Promise<string | undefined> {
  const opts = { timeout: ACTION_TIMEOUT_MS };
  switch (action.action) {
    case 'click':
      await page.locator(action.selector).first().click(opts);
      break;
    case 'hover':
      await page.locator(action.selector).first().hover(opts);
      break;
    case 'type':
      await page
        .locator(action.selector)
        .first()
        .pressSequentially(action.text, { ...opts, delay: action.delayMs ?? 45 });
      break;
    case 'press':
      await page.keyboard.press(action.key);
      break;
    case 'wait':
      await page.waitForTimeout(action.ms);
      break;
    case 'waitFor':
      await page
        .locator(action.selector)
        .first()
        .waitFor({ state: 'visible', ...opts });
      break;
    case 'scroll':
      await page.mouse.wheel(0, action.y);
      await page.waitForTimeout(300);
      break;
    case 'goto':
      await navigate(page, new URL(action.route, baseUrl).toString());
      break;
    case 'screenshot':
      return action.name;
  }
  // Short pause so each action is visible in the recording.
  await page.waitForTimeout(250);
  return undefined;
}

/** Scroll down the page and back so the recording shows more than the first viewport. */
async function smoothScroll(page: Page): Promise<void> {
  await page.waitForTimeout(600);
  // Expressions are evaluated in the page; strings keep DOM types out of this Node package.
  const height = Number(
    await page.evaluate('document.documentElement.scrollHeight - window.innerHeight'),
  );
  const steps = Math.min(10, Math.ceil(Math.max(0, height) / 120));
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(80);
  }
  if (steps > 0) {
    await page.waitForTimeout(400);
    await page.evaluate("window.scrollTo({ top: 0, behavior: 'smooth' })");
  }
  await page.waitForTimeout(600);
}

/**
 * Open a URL. The HTML must arrive within 30 s. A page whose \`load\` event never fires
 * (a stuck image, a long poll) is recorded as it is after \`loadTimeoutMs\`, with a
 * warning, instead of failing the whole capture.
 */
export async function navigate(
  page: Page,
  url: string,
  log?: CaptureRequest['log'],
  loadTimeoutMs = 10_000,
): Promise<Response | null> {
  // Track what is still in flight, so a timeout can say what the page was waiting for.
  const pending = new Set<string>();
  const key = (r: { url(): string }) => {
    try {
      return new URL(r.url()).pathname; // path only: query strings may carry tokens
    } catch {
      return '?';
    }
  };
  const started = (r: { url(): string }) => pending.add(key(r));
  const done = (r: { url(): string }) => pending.delete(key(r));
  page.on('request', started);
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  let response: Response | null;
  try {
    response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  } catch (error) {
    const waiting = [...pending].slice(0, 5);
    throw new Error(
      `${error instanceof Error ? error.message.split('\n')[0] : String(error)} (opening ${new URL(url).pathname}${waiting.length ? `; still waiting for: ${waiting.join(', ')}` : ''})`,
      { cause: error },
    );
  } finally {
    page.off('request', started);
    page.off('requestfinished', done);
    page.off('requestfailed', done);
  }
  await page.waitForLoadState('load', { timeout: loadTimeoutMs }).catch(() => {
    log?.warn('page did not finish loading; recording it as it is', {
      route: new URL(url).pathname,
    });
  });
  return response;
}
