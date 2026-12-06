import type { AiProviderId } from '@demopilot/contracts';
import { DemoPilotError } from '@demopilot/core';
import { redactString } from '@demopilot/logger';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Node's web streams are async iterable; leaving the loop cancels the stream.
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > MAX_RESPONSE_BYTES)
      throw new Error(`response larger than ${MAX_RESPONSE_BYTES} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * POST JSON and parse the JSON reply. Redirects are refused so an API key is never
 * forwarded to another host. Error bodies are redacted and shortened.
 */
export async function postJson(options: {
  readonly provider: AiProviderId;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}): Promise<unknown> {
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let res: Response;
  let text: string;
  try {
    res = await fetch(options.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...options.headers },
      body: JSON.stringify(options.body),
      redirect: 'error',
      signal,
    });
    text = await readCapped(res);
  } catch (error) {
    const reason = timeout.aborted
      ? `no answer within ${options.timeoutMs / 1000}s`
      : error instanceof Error
        ? (error.cause instanceof Error ? error.cause.message : '') || error.message
        : String(error);
    throw new DemoPilotError(
      'AI_PROVIDER_FAILED',
      `${options.provider} request failed: ${redactString(reason)}`,
      { cause: error },
    );
  }
  if (!res.ok) {
    throw new DemoPilotError(
      'AI_PROVIDER_FAILED',
      `${options.provider} returned HTTP ${res.status}: ${redactString(text.slice(0, 500)) || res.statusText}`,
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DemoPilotError('AI_PROVIDER_FAILED', `${options.provider} returned non-JSON data.`);
  }
}

type Json = Record<string, unknown>;

export function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Read a nested property without trusting the response shape. */
export function at(value: unknown, ...path: Array<string | number>): unknown {
  let cur = value;
  for (const key of path) {
    if (typeof key === 'number') cur = Array.isArray(cur) ? (cur[key] as unknown) : undefined;
    else cur = isObject(cur) ? cur[key] : undefined;
  }
  return cur;
}

const CONSTRAINT_KEYWORDS = new Set([
  'minLength',
  'maxLength',
  'pattern',
  'minItems',
  'maxItems',
  'format',
]);

/**
 * Adapt a draft 2020-12 schema to provider structured-output modes, which support only
 * a subset of keywords. Dropped constraints are still enforced by Zod afterwards.
 */
export function providerSchema(schema: Json, dropConstraints: boolean): Json {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!isObject(node)) return node;
    const out: Json = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === '$schema') continue;
      if (dropConstraints && CONSTRAINT_KEYWORDS.has(key)) continue;
      out[key] =
        key === 'properties' && isObject(value)
          ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]))
          : walk(value);
    }
    return out;
  };
  return walk(schema) as Json;
}
