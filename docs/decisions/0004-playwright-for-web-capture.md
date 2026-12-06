# ADR-0004: Playwright for web capture

- Status: Accepted
- Date: 2026-12-06

## Context

Web capture needs reliable automation, screenshots, video, and network control. Candidates: Playwright, Puppeteer, raw CDP, Selenium.

## Decision

Use **Playwright** (Apache-2.0) with Chromium, behind the `Recorder` port defined in `core`:

- Built-in per-context video recording and screenshots.
- `context.route` lets us block non-loopback requests (a security control).
- Mature auto-waiting APIs for the future autonomous exploration.
- Supports Firefox and WebKit later if needed.

Browsers are downloaded explicitly (`pnpm browsers:install`), never silently.

## Consequences

- About 100 MB browser download for capture. `doctor` checks for it, and tests skip visibly without it.
- Playwright video is WebM (VP8). Conversion to MP4 belongs to composition (Phase 5).
- Core stays independent of Playwright.
