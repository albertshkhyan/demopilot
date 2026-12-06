import { existsSync } from 'node:fs';
import { chromium, type Browser } from 'playwright';
import { DemoPilotError } from '@demopilot/core';
import type { FormatSpec } from './layout.js';

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const FONT = `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", "Noto Sans", "DejaVu Sans", Arial, sans-serif`;

function page(spec: FormatSpec, body: string, background: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;width:${spec.width}px;height:${spec.height}px;overflow:hidden;background:${background};font-family:${FONT};-webkit-font-smoothing:antialiased}
.box{position:absolute;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center}
</style></head><body>${body}</body></html>`;
}

/** Full-frame title/end card. Text is escaped and only ever rendered, never executed. */
export function cardHtml(spec: FormatSpec, title: string, subtitle: string): string {
  const vertical = spec.height > spec.width;
  const b = spec.card;
  return page(
    spec,
    `<div class="box" style="left:${b.x}px;top:${b.y}px;width:${b.width}px;height:${b.height}px;gap:${vertical ? 40 : 36}px">
<div style="width:96px;height:8px;border-radius:4px;background:linear-gradient(90deg,#7c9cff,#b388ff)"></div>
<div style="color:#fff;font-weight:800;font-size:${vertical ? 104 : 112}px;line-height:1.05;letter-spacing:-0.02em">${escapeHtml(title)}</div>
<div style="color:#c9d1e6;font-weight:500;font-size:${vertical ? 50 : 46}px;line-height:1.3;max-width:${vertical ? 900 : 1400}px">${escapeHtml(subtitle)}</div>
</div>`,
    BACKGROUND,
  );
}

const BACKGROUND = 'radial-gradient(120% 80% at 50% 20%, #1d2440 0%, #0b0d12 70%)';

/**
 * Branded frame laid over the content: the card background everywhere except a
 * rounded window where the recording shows through.
 */
export function frameHtml(spec: FormatSpec): string {
  const c = spec.content;
  const W = spec.width;
  const H = spec.height;
  return page(
    spec,
    `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" style="position:absolute;inset:0">
<defs>
<radialGradient id="g" cx="50%" cy="20%" r="85%"><stop offset="0%" stop-color="#1d2440"/><stop offset="70%" stop-color="#0b0d12"/></radialGradient>
<mask id="m"><rect width="${W}" height="${H}" fill="#fff"/><rect x="${c.x}" y="${c.y}" width="${c.width}" height="${c.height}" rx="28" fill="#000"/></mask>
</defs>
<rect width="${W}" height="${H}" fill="url(#g)" mask="url(#m)"/>
<rect x="${c.x - 1}" y="${c.y - 1}" width="${c.width + 2}" height="${c.height + 2}" rx="29" fill="none" stroke="rgba(255,255,255,0.14)" stroke-width="2"/>
</svg>`,
    'transparent',
  );
}

/** Transparent overlay with one caption inside the format's caption box. */
export function captionHtml(spec: FormatSpec, caption: string): string {
  const vertical = spec.height > spec.width;
  const b = spec.caption;
  return page(
    spec,
    `<div class="box" style="left:${b.x}px;top:${b.y}px;width:${b.width}px;height:${b.height}px;justify-content:${vertical ? 'flex-end' : 'center'}">
<div style="display:inline-block;padding:${vertical ? '22px 36px' : '18px 34px'};border-radius:22px;background:rgba(11,13,18,0.82);color:#fff;font-weight:700;font-size:${vertical ? 60 : 50}px;line-height:1.2;box-shadow:0 8px 32px rgba(0,0,0,0.35)">${escapeHtml(caption)}</div>
</div>`,
    'transparent',
  );
}

/** Renders overlay PNGs with headless Chromium: JavaScript off, every network request refused. */
export class OverlayRenderer {
  private browser: Browser | undefined;

  static available(): boolean {
    return existsSync(chromium.executablePath());
  }

  async render(spec: FormatSpec, html: string, path: string, transparent: boolean): Promise<void> {
    if (!OverlayRenderer.available()) {
      throw new DemoPilotError(
        'COMPOSE_UNAVAILABLE',
        'Chromium for Playwright is not installed. Run: pnpm browsers:install',
      );
    }
    this.browser ??= await chromium.launch({ headless: true });
    const context = await this.browser.newContext({
      viewport: { width: spec.width, height: spec.height },
      deviceScaleFactor: 1,
      javaScriptEnabled: false,
      serviceWorkers: 'block',
    });
    try {
      await context.route('**/*', (route) => route.abort());
      const p = await context.newPage();
      await p.setContent(html, { waitUntil: 'load' });
      await p.screenshot({ path, omitBackground: transparent, type: 'png' });
    } finally {
      await context.close();
    }
  }

  async close(): Promise<void> {
    await this.browser?.close();
    this.browser = undefined;
  }
}
