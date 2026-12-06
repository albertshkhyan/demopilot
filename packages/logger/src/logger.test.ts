import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';

describe('createLogger', () => {
  const fixed = () => new Date('2026-01-01T00:00:00.000Z');

  it('emits structured JSON lines with bindings and redaction', () => {
    const lines: string[] = [];
    const log = createLogger({ format: 'json', sink: (l) => lines.push(l), now: fixed });
    log.child({ stage: 'launch' }).info('started', { token: 'abc', port: 3000 });
    expect(JSON.parse(lines[0] ?? '')).toEqual({
      time: '2026-01-01T00:00:00.000Z',
      level: 'info',
      msg: 'started',
      stage: 'launch',
      token: '[REDACTED]',
      port: 3000,
    });
  });

  it('respects the level threshold', () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'warn', sink: (l) => lines.push(l), now: fixed });
    log.debug('d');
    log.info('i');
    log.warn('w');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('WARN  w');
  });
});
