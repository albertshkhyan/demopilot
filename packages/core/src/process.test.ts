import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { buildChildEnv } from './env.js';
import { isLoopbackHost, isPortInUse, waitForUrl } from './network.js';
import { findExecutable, startProcess } from './process.js';

const node = process.execPath;
const isWindows = process.platform === 'win32';

describe('buildChildEnv', () => {
  it('passes only allowlisted variables plus explicit extras', () => {
    const env = buildChildEnv(
      { PORT: '3000' },
      {
        PATH: '/bin',
        HOME: '/h',
        OPENAI_API_KEY: 'x',
        AWS_SECRET_ACCESS_KEY: 'y',
        GITHUB_TOKEN: 'z',
      },
    );
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', PORT: '3000' });
  });
});

describe('findExecutable', () => {
  it('finds node by absolute path and returns undefined for unknown names', async () => {
    expect(await findExecutable(node)).toBe(node);
    expect(await findExecutable('definitely-not-a-real-binary-xyz')).toBeUndefined();
  });
});

describe.skipIf(isWindows)('startProcess', () => {
  it('runs without a shell, redacts output, and reports exit', async () => {
    const out = new PassThrough();
    let text = '';
    out.on('data', (c: Buffer) => (text += c.toString()));
    const secret = 'ghp' + '_' + 'x'.repeat(36);
    const handle = startProcess({
      argv: [
        node,
        '-e',
        `console.log('token ${secret}'); console.log(process.env.LEAK ?? 'no-leak'); console.log('$HOME')`,
      ],
      cwd: process.cwd(),
      env: buildChildEnv({}, { PATH: process.env['PATH'] ?? '', LEAK: 'should-not-pass' }),
      output: out,
    });
    const info = await handle.exited;
    expect(info.code).toBe(0);
    expect(text).not.toContain(secret);
    expect(text).toContain('[REDACTED]');
    expect(text).toContain('no-leak');
    expect(text).toContain('$HOME'); // no shell expansion
  });

  it('stops the whole process group, including grandchildren', async () => {
    const grandchild = `require('http').createServer((q,s)=>s.end('ok')).listen(0,'127.0.0.1',function(){console.log('PORT '+this.address().port)})`;
    const parent = `const c=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'inherit'});setInterval(()=>{},1000)`;
    const out = new PassThrough();
    const port = await new Promise<number>((resolve) => {
      let buf = '';
      out.on('data', (c: Buffer) => {
        buf += c.toString();
        const m = /PORT (\d+)/.exec(buf);
        if (m) resolve(Number(m[1]));
      });
      startProcessForTest(parent, out);
    });
    expect(await isPortInUse(port)).toBe(true);
    await handles.pop()?.stop(1_000);
    await new Promise((r) => setTimeout(r, 200));
    expect(await isPortInUse(port)).toBe(false);
  });

  it('escalates to SIGKILL when SIGTERM is ignored', async () => {
    startProcessForTest(`process.on('SIGTERM',()=>{});setInterval(()=>{},1000)`);
    const handle = handles.pop();
    await new Promise((r) => setTimeout(r, 200));
    const info = await handle?.stop(300);
    expect(info?.signal).toBe('SIGKILL');
  });
});

const handles: Array<ReturnType<typeof startProcess>> = [];
function startProcessForTest(code: string, output?: PassThrough): void {
  handles.push(
    startProcess({
      argv: [node, '-e', code],
      cwd: process.cwd(),
      env: buildChildEnv({}),
      ...(output ? { output } : {}),
    }),
  );
}

describe('network helpers', () => {
  it('waits for a loopback URL and rejects remote hosts', async () => {
    const server = createServer((_, res) => res.end('ok'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    try {
      expect(await isPortInUse(port)).toBe(true);
      expect(await waitForUrl(`http://localhost:${port}/`, { timeoutMs: 5_000 })).toBe(200);
    } finally {
      server.close();
    }
    await expect(waitForUrl('https://example.com/', { timeoutMs: 100 })).rejects.toThrow(
      /non-loopback/,
    );
  });

  it('times out with STARTUP_TIMEOUT and aborts early when asked', async () => {
    await expect(
      waitForUrl('http://localhost:1/', { timeoutMs: 300, intervalMs: 50 }),
    ).rejects.toMatchObject({ code: 'STARTUP_TIMEOUT' });
    await expect(
      waitForUrl('http://localhost:1/', { timeoutMs: 5_000, checkAbort: () => 'exited' }),
    ).rejects.toMatchObject({ code: 'PROCESS_EXITED' });
  });

  it.each([
    ['localhost', true],
    ['127.0.0.1', true],
    ['[::1]', true],
    ['app.localhost', true],
    ['example.com', false],
    ['127.0.0.1.evil.com', false],
    ['10.0.0.1', false],
  ])('isLoopbackHost(%s) = %s', (host, expected) => expect(isLoopbackHost(host)).toBe(expected));
});
