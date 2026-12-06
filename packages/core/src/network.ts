import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { DemoPilotError } from './errors.js';

/** True if something already accepts TCP connections on localhost:port (IPv4 or IPv6). */
export function isPortInUse(port: number, host = 'localhost', timeoutMs = 1_000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host, autoSelectFamily: true });
    const done = (inUse: boolean): void => {
      socket.destroy();
      resolve(inUse);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

export interface WaitForUrlOptions {
  readonly timeoutMs: number;
  readonly intervalMs?: number;
  /** Abort early (e.g. when the launched process exits). Return a reason to stop waiting. */
  readonly checkAbort?: () => string | undefined;
}

/**
 * Poll until the URL answers with any HTTP status below 500. Only loopback URLs are
 * accepted: DemoPilot never waits on (or probes) remote hosts.
 */
export async function waitForUrl(url: string, options: WaitForUrlOptions): Promise<number> {
  const parsed = new URL(url);
  if (!isLoopbackHost(parsed.hostname)) {
    throw new DemoPilotError('PLAN_INVALID_OPTION', `Refusing to wait on non-loopback URL: ${url}`);
  }
  const deadline = Date.now() + options.timeoutMs;
  const interval = options.intervalMs ?? 250;
  while (Date.now() < deadline) {
    const abortReason = options.checkAbort?.();
    if (abortReason) throw new DemoPilotError('PROCESS_EXITED', abortReason);
    try {
      const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(2_000) });
      await response.body?.cancel();
      if (response.status < 500) return response.status;
    } catch {
      // Not ready yet.
    }
    await delay(interval);
  }
  throw new DemoPilotError(
    'STARTUP_TIMEOUT',
    `${url} did not respond within ${options.timeoutMs} ms.`,
  );
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return (
    h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h)
  );
}
