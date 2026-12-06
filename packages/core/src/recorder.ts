import type { CaptureStep } from '@demopilot/contracts';
import type { Logger } from '@demopilot/logger';

/**
 * Recorder port. Core depends on this interface only; @demopilot/recorder provides the
 * Playwright implementation. Future recorders (mobile via Maestro, terminal via a PTY)
 * implement the same contract.
 */
export interface Recorder {
  readonly name: string;
  capture(request: CaptureRequest): Promise<CaptureResult>;
  /** Optional: find same-origin routes by following links. Recorders without it cannot explore. */
  discover?(request: CaptureRequest): Promise<DiscoveryResult>;
}

export interface DiscoveryResult {
  /** Newly discovered routes, in discovery order, excluding the step's configured routes. */
  readonly routes: readonly string[];
  readonly pagesVisited: number;
  /** Links seen but not followed, with the reason (e.g. external, unsafe-looking, limit). */
  readonly skipped: ReadonlyArray<{ readonly url: string; readonly reason: string }>;
}

export interface CaptureRequest {
  readonly step: CaptureStep;
  /** Absolute directory the recorder writes into (screenshots/, recordings/). */
  readonly outputDir: string;
  readonly log: Logger;
  readonly signal?: AbortSignal;
}

export interface CapturedFile {
  readonly kind: 'screenshot' | 'video';
  /** Absolute path. */
  readonly path: string;
}

export interface CapturedPage {
  readonly route: string;
  readonly status: number | null;
  readonly title: string;
}

/** When a route or flow was on screen, in ms since the session recording started. */
export interface CapturedSegment {
  readonly kind: 'route' | 'flow';
  readonly label: string;
  readonly route: string;
  readonly title: string;
  readonly startMs: number;
  readonly endMs: number;
  /** Absolute paths of screenshots taken during the segment. */
  readonly screenshots: readonly string[];
}

export interface CaptureResult {
  readonly files: readonly CapturedFile[];
  /** Optional: recorders that record video should report segment timings for composition. */
  readonly timeline?: readonly CapturedSegment[];
  readonly pages: readonly CapturedPage[];
  /** Requests the browser aborted because they targeted non-loopback hosts. */
  readonly blockedRequests: number;
}
