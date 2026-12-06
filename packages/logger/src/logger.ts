import { redactString, redactValue } from './redact.js';

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export type LogFields = Readonly<Record<string, unknown>>;

export interface LogRecord {
  readonly time: string;
  readonly level: LogLevel;
  readonly msg: string;
  readonly [field: string]: unknown;
}

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  child(bindings: LogFields): Logger;
}

export interface LoggerOptions {
  readonly level?: LogLevel;
  /** "json": one JSON object per line. "pretty": compact human-readable lines. */
  readonly format?: 'json' | 'pretty';
  /** Where lines go. Defaults to process.stderr so stdout stays clean for command output. */
  readonly sink?: (line: string) => void;
  readonly bindings?: LogFields;
  readonly now?: () => Date;
}

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && (LOG_LEVELS as readonly string[]).includes(value);
}

/**
 * Structured logger. Every message and field is passed through secret redaction
 * before it reaches the sink; there is no way to log an unredacted value.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? 'info';
  const format = options.format ?? 'pretty';
  const sink = options.sink ?? ((line: string) => void process.stderr.write(line + '\n'));
  const now = options.now ?? (() => new Date());
  const threshold = LOG_LEVELS.indexOf(level);
  const bindings = options.bindings ?? {};

  const emit = (lvl: LogLevel, msg: string, fields?: LogFields): void => {
    if (LOG_LEVELS.indexOf(lvl) < threshold) return;
    const merged = redactValue({ ...bindings, ...fields }) as Record<string, unknown>;
    const record: LogRecord = {
      time: now().toISOString(),
      level: lvl,
      msg: redactString(msg),
      ...merged,
    };
    sink(format === 'json' ? JSON.stringify(record) : formatPretty(record));
  };

  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    child: (more) => createLogger({ ...options, bindings: { ...bindings, ...more } }),
  };
}

function formatPretty(record: LogRecord): string {
  const { time, level, msg, ...rest } = record;
  const extras = Object.entries(rest)
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' ');
  return `${time.slice(11, 23)} ${level.toUpperCase().padEnd(5)} ${msg}${extras ? ' ' + extras : ''}`;
}

/** A logger that discards everything. Useful in tests and library defaults. */
export const silentLogger: Logger = createLogger({ sink: () => undefined });
