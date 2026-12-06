import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { forwarderScript } from './docker.js';

async function listen(host: string): Promise<{ port: number; close: () => void }> {
  const server = createServer((_, res) => res.end(`hello from ${host}`));
  await new Promise<void>((r) => server.listen(0, host, r));
  return { port: (server.address() as AddressInfo).port, close: () => server.close() };
}

describe('sandbox TCP forwarder', () => {
  it.each(['127.0.0.1', '::1'])('reaches an app bound only to %s', async (host) => {
    const app = await listen(host);
    const fwdPort = 20_000 + Math.floor(Math.random() * 20_000);
    const fwd = spawn(process.execPath, ['-e', forwarderScript(app.port, fwdPort)], {
      stdio: 'ignore',
    });
    try {
      let body = '';
      for (let i = 0; i < 40 && !body; i++) {
        body = await fetch(`http://127.0.0.1:${fwdPort}/`)
          .then((r) => r.text())
          .catch(() => '');
        if (!body) await delay(50);
      }
      expect(body).toBe(`hello from ${host}`);
    } finally {
      fwd.kill();
      app.close();
    }
  });
});
