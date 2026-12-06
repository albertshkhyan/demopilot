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

export interface CaptureResult {
  readonly files: readonly CapturedFile[];
  readonly pages: readonly CapturedPage[];
  /** Requests the browser aborted because they targeted non-loopback hosts. */
  readonly blockedRequests: number;
}
