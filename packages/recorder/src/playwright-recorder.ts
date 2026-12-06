import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import type { FlowAction } from '@demopilot/contracts';
import {
  DemoPilotError,
  isLoopbackHost,
  type CaptureRequest,
  type CaptureResult,
  type CapturedFile,
  type CapturedPage,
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
      if (step.blockExternalRequests) {
        await context.route('**/*', async (route) => {
          const url = new URL(route.request().url());
          const local =
            url.protocol === 'data:' || url.protocol === 'blob:' || isLoopbackHost(url.hostname);
          if (local) return route.continue();
          blockedRequests++;
          log.debug('blocked external request', { host: url.hostname });
          return route.abort('blockedbyclient');
        });
      }

      const page = await context.newPage();
      for (const [index, route] of step.routes.entries()) {
        const url = new URL(route, step.baseUrl).toString();
        log.info('capturing route', { route });
        const response = await page.goto(url, { waitUntil: 'load', timeout: 30_000 });
        await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
        const shot = join(
          screenshotDir,
          `${String(index + 1).padStart(2, '0')}-${routeSlug(route)}.png`,
        );
        await page.screenshot({ path: shot, fullPage: false });
        files.push({ kind: 'screenshot', path: shot });
        pages.push({ route, status: response?.status() ?? null, title: await page.title() });
        if (step.video) await smoothScroll(page);
      }

      let shotIndex = step.routes.length;
      for (const flow of step.flows) {
        log.info('running flow', { flow: flow.name, steps: flow.steps.length });
        await page.goto(new URL(flow.route, step.baseUrl).toString(), {
          waitUntil: 'load',
          timeout: 30_000,
        });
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
            }
          } catch (error) {
            const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
            throw new DemoPilotError(
              'CAPTURE_FAILED',
              `Flow "${flow.name}" step ${i + 1} (${action.action}) failed: ${message}`,
            );
          }
        }
        pages.push({
          route: `${flow.route} [flow: ${flow.name}]`,
          status: null,
          title: await page.title(),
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
      return { files, pages, blockedRequests };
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
      await page.goto(new URL(action.route, baseUrl).toString(), {
        waitUntil: 'load',
        timeout: 30_000,
      });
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
