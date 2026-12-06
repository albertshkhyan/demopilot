import type { AiProviderId } from '@demopilot/contracts';
import {
  DemoPilotError,
  isLoopbackHost,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from '@demopilot/core';
import { at, postJson, providerSchema } from './http.js';

export interface ProviderConfig {
  readonly provider: AiProviderId;
  readonly model: string;
  /** The user's own environment (never the analyzed project's). */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Override the API base URL, e.g. a proxy or an OpenAI-compatible server. */
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
}

interface ProviderInfo {
  readonly defaultBaseUrl: string;
  /** Environment variables that may hold the API key, in order. None for local providers. */
  readonly keyVars: readonly string[];
  readonly baseUrlVar?: string;
}

export const PROVIDERS: Readonly<Record<AiProviderId, ProviderInfo>> = {
  anthropic: { defaultBaseUrl: 'https://api.anthropic.com', keyVars: ['ANTHROPIC_API_KEY'] },
  openai: { defaultBaseUrl: 'https://api.openai.com', keyVars: ['OPENAI_API_KEY'] },
  gemini: {
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    keyVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  },
  ollama: { defaultBaseUrl: 'http://127.0.0.1:11434', keyVars: [], baseUrlVar: 'OLLAMA_HOST' },
};

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

function resolveBaseUrl(config: ProviderConfig, info: ProviderInfo): URL {
  const raw =
    config.baseUrl ??
    (info.baseUrlVar ? config.env[info.baseUrlVar] : undefined) ??
    info.defaultBaseUrl;
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    throw new DemoPilotError('AI_NOT_CONFIGURED', `Invalid ${config.provider} base URL: ${raw}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new DemoPilotError('AI_NOT_CONFIGURED', `${config.provider} base URL must use http(s).`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new DemoPilotError(
      'AI_NOT_CONFIGURED',
      `${config.provider} base URL must not contain credentials, a query or a fragment.`,
    );
  }
  // An API key must never travel in clear text to another machine.
  if (info.keyVars.length > 0 && url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw new DemoPilotError(
      'AI_NOT_CONFIGURED',
      `${config.provider} base URL must use https unless it is on this machine.`,
    );
  }
  return url;
}

function apiKey(config: ProviderConfig, info: ProviderInfo): string {
  for (const name of info.keyVars) {
    const value = config.env[name]?.trim();
    if (value) return value;
  }
  throw new DemoPilotError(
    'AI_NOT_CONFIGURED',
    `Set ${info.keyVars.join(' or ')} in your environment to use ${config.provider}.`,
  );
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Create a provider from command-line settings. Nothing is sent until generate(). */
export function createModelProvider(config: ProviderConfig): ModelProvider {
  const info = PROVIDERS[config.provider];
  if (!MODEL_NAME.test(config.model)) {
    throw new DemoPilotError(
      'AI_NOT_CONFIGURED',
      `Invalid model name: ${JSON.stringify(config.model)}`,
    );
  }
  const base = resolveBaseUrl(config, info);
  const key = info.keyVars.length > 0 ? apiKey(config, info) : undefined;
  const endpoint = base.origin + base.pathname.replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? 120_000;
  const post = (path: string, headers: Record<string, string>, body: unknown, req: ModelRequest) =>
    postJson({
      provider: config.provider,
      url: endpoint + path,
      headers,
      body,
      timeoutMs,
      ...(req.signal ? { signal: req.signal } : {}),
    });

  const generate: Record<AiProviderId, (req: ModelRequest) => Promise<ModelResponse>> = {
    // Messages API; a forced tool call carries the structured output.
    async anthropic(req) {
      const res = await post(
        '/v1/messages',
        { 'x-api-key': key ?? '', 'anthropic-version': '2023-06-01' },
        {
          model: config.model,
          max_tokens: req.maxOutputTokens,
          system: req.system,
          messages: [{ role: 'user', content: req.prompt }],
          tools: [
            {
              name: req.schemaName,
              description: 'Submit the result. The input must match the schema.',
              input_schema: providerSchema(req.schema, false),
            },
          ],
          tool_choice: { type: 'tool', name: req.schemaName },
        },
        req,
      );
      const content = at(res, 'content');
      const tool = Array.isArray(content)
        ? (content as unknown[]).find((c) => at(c, 'type') === 'tool_use')
        : undefined;
      return {
        output: at(tool, 'input'),
        usage: {
          inputTokens: num(at(res, 'usage', 'input_tokens')),
          outputTokens: num(at(res, 'usage', 'output_tokens')),
        },
      };
    },
    // Chat Completions with a strict JSON schema response format.
    async openai(req) {
      const res = await post(
        // Accept OpenAI-compatible base URLs given with or without the conventional /v1.
        endpoint.endsWith('/v1') ? '/chat/completions' : '/v1/chat/completions',
        { authorization: `Bearer ${key ?? ''}` },
        {
          model: config.model,
          max_completion_tokens: req.maxOutputTokens,
          messages: [
            { role: 'system', content: req.system },
            { role: 'user', content: req.prompt },
          ],
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: req.schemaName,
              strict: true,
              schema: providerSchema(req.schema, true),
            },
          },
        },
        req,
      );
      const refusal = at(res, 'choices', 0, 'message', 'refusal');
      if (typeof refusal === 'string' && refusal) {
        throw new DemoPilotError('AI_PROVIDER_FAILED', `openai refused: ${refusal.slice(0, 300)}`);
      }
      return {
        output: at(res, 'choices', 0, 'message', 'content'),
        usage: {
          inputTokens: num(at(res, 'usage', 'prompt_tokens')),
          outputTokens: num(at(res, 'usage', 'completion_tokens')),
        },
      };
    },
    // generateContent with a JSON response schema.
    async gemini(req) {
      const res = await post(
        `/v1beta/models/${encodeURIComponent(config.model)}:generateContent`,
        { 'x-goog-api-key': key ?? '' },
        {
          systemInstruction: { parts: [{ text: req.system }] },
          contents: [{ role: 'user', parts: [{ text: req.prompt }] }],
          generationConfig: {
            maxOutputTokens: req.maxOutputTokens,
            responseMimeType: 'application/json',
            responseJsonSchema: providerSchema(req.schema, true),
          },
        },
        req,
      );
      const parts = at(res, 'candidates', 0, 'content', 'parts');
      const text = Array.isArray(parts)
        ? (parts as unknown[])
            .map((p) => at(p, 'text'))
            .filter((t) => typeof t === 'string')
            .join('')
        : '';
      if (!text) {
        const reason = [
          at(res, 'candidates', 0, 'finishReason'),
          at(res, 'promptFeedback', 'blockReason'),
        ].find((r): r is string => typeof r === 'string');
        throw new DemoPilotError(
          'AI_PROVIDER_FAILED',
          `gemini returned no content (${reason ?? 'unknown reason'}).`,
        );
      }
      return {
        output: text,
        usage: {
          inputTokens: num(at(res, 'usageMetadata', 'promptTokenCount')),
          outputTokens: num(at(res, 'usageMetadata', 'candidatesTokenCount')),
        },
      };
    },
    // Local models: /api/chat with a JSON schema "format".
    async ollama(req) {
      const res = await post(
        '/api/chat',
        {},
        {
          model: config.model,
          stream: false,
          format: providerSchema(req.schema, false),
          options: { temperature: 0, num_predict: req.maxOutputTokens },
          messages: [
            { role: 'system', content: req.system },
            { role: 'user', content: req.prompt },
          ],
        },
        req,
      );
      return {
        output: at(res, 'message', 'content'),
        usage: {
          inputTokens: num(at(res, 'prompt_eval_count')),
          outputTokens: num(at(res, 'eval_count')),
        },
      };
    },
  };

  return {
    id: config.provider,
    model: config.model,
    endpoint,
    generate: generate[config.provider],
  };
}
