import { homedir } from 'node:os';

export const REDACTED = '[REDACTED]';

/**
 * Patterns for well-known credential formats. Matching is best-effort: it reduces the
 * chance of leaking a secret into logs and artifacts, it does not guarantee it.
 */
export const SECRET_PATTERNS: ReadonlyArray<{ readonly name: string; readonly pattern: RegExp }> = [
  {
    name: 'private-key-block',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  { name: 'aws-access-key-id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g },
  { name: 'github-fine-grained-token', pattern: /\bgithub_pat_[A-Za-z0-9_]{60,}\b/g },
  { name: 'anthropic-api-key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: 'openai-style-api-key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { name: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'slack-token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g },
  { name: 'stripe-key', pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { name: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  {
    name: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  { name: 'bearer-token', pattern: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi },
];

/** user:password@ in URLs. */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s:@/]+):([^\s@/]+)@/gi;

/** KEY=value or "key": "value" assignments where the key name looks sensitive. */
const SENSITIVE_ASSIGNMENT =
  /\b([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL)[A-Za-z0-9_]*)(["']?\s*[=:]\s*)(["']?)([^\s"']{4,})\3/gi;

const SENSITIVE_KEY =
  /(secret|token|password|passwd|api[-_]?key|private[-_]?key|credential|authorization|cookie|session)/i;

export interface RedactOptions {
  /** Replace the user's home directory with "~". Default: true. */
  readonly maskHomeDir?: boolean;
}

let cachedHome: string | undefined;
function home(): string {
  cachedHome ??= homedir();
  return cachedHome;
}

/** Redact known secret formats (and the home directory) from a string. */
export function redactString(input: string, options: RedactOptions = {}): string {
  let out = input;
  for (const { name, pattern } of SECRET_PATTERNS) {
    out = out.replace(pattern, (match: string, prefix?: string) =>
      name === 'bearer-token' && typeof prefix === 'string' ? `${prefix} ${REDACTED}` : REDACTED,
    );
  }
  out = out.replace(URL_CREDENTIALS, `$1$2:${REDACTED}@`);
  out = out.replace(SENSITIVE_ASSIGNMENT, `$1$2$3${REDACTED}$3`);
  if (options.maskHomeDir !== false) {
    const h = home();
    if (h.length > 1) out = out.split(h).join('~');
  }
  return out;
}

/** Deeply redact a JSON-like value. Values under sensitive-looking keys are fully replaced. */
export function redactValue(value: unknown, options: RedactOptions = {}, depth = 0): unknown {
  if (depth > 20) return '[MAX_DEPTH]';
  if (typeof value === 'string') return redactString(value, options);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, options, depth + 1));
  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message, options) };
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY.test(k) && v != null ? REDACTED : redactValue(v, options, depth + 1);
    }
    return out;
  }
  return value;
}

export interface SecretFinding {
  readonly name: string;
  readonly index: number;
}

/** Report (but do not return) secrets found in a string. Used by the repository secret scan. */
export function findSecrets(input: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const { name, pattern } of SECRET_PATTERNS) {
    for (const m of input.matchAll(new RegExp(pattern.source, pattern.flags))) {
      findings.push({ name, index: m.index });
    }
  }
  return findings;
}
