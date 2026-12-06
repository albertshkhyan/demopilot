import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { generateStructured, type DemoPilotError, type ModelRequest } from '@demopilot/core';
import { createModelProvider } from './providers.js';

/**
 * A local server that speaks each provider's wire format. It checks the request shape we
 * send and replies like the real API. Live APIs are not called in tests.
 */
interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}
let server: Server;
let base = '';
let seen: Seen[] = [];
let reply: { status: number; body: unknown; headers?: Record<string, string> } = {
  status: 200,
  body: {},
};

beforeAll(async () => {
  server = createServer((req, res) => {
    let data = '';
    req.on('data', (c: Buffer) => (data += c.toString()));
    req.on('end', () => {
      seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: data ? (JSON.parse(data) as Record<string, unknown>) : {},
      });
      res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
      res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
});
beforeEach(() => {
  seen = [];
});

const key = 'sk-' + 'test-' + 'k'.repeat(30); // assembled at runtime for secret scanners
const env = { ANTHROPIC_API_KEY: key, OPENAI_API_KEY: key, GEMINI_API_KEY: key };
const schema = z.object({ title: z.string().max(20), tags: z.array(z.string()).max(3) });
const answer = { title: 'Hello', tags: ['a'] };
const run = (provider: Parameters<typeof createModelProvider>[0]['provider'], model = 'm-1') =>
  generateStructured({
    provider: createModelProvider({ provider, model, env, baseUrl: base }),
    system: 'SYSTEM',
    prompt: 'PROMPT',
    schema,
    schemaName: 'result',
  });

describe('provider wire formats', () => {
  it('anthropic: Messages API with a forced tool call', async () => {
    reply = {
      status: 200,
      body: {
        content: [
          { type: 'text', text: 'ignored' },
          { type: 'tool_use', name: 'result', input: answer },
        ],
        usage: { input_tokens: 12, output_tokens: 3 },
      },
    };
    expect(await run('anthropic')).toEqual({
      value: answer,
      attempts: 1,
      usage: { inputTokens: 12, outputTokens: 3 },
    });
    const req = seen[0];
    expect(req?.url).toBe('/v1/messages');
    expect(req?.headers['x-api-key']).toBe(key);
    expect(req?.headers['anthropic-version']).toBe('2023-06-01');
    expect(req?.body).toMatchObject({
      model: 'm-1',
      system: 'SYSTEM',
      messages: [{ role: 'user', content: 'PROMPT' }],
      tool_choice: { type: 'tool', name: 'result' },
      tools: [{ name: 'result', input_schema: { type: 'object', required: ['title', 'tags'] } }],
    });
    expect(JSON.stringify(req?.body)).not.toContain('$schema');
  });

  it('openai: Chat Completions with a strict json_schema response format', async () => {
    reply = {
      status: 200,
      body: {
        choices: [{ message: { content: JSON.stringify(answer), refusal: null } }],
        usage: { prompt_tokens: 7, completion_tokens: 2 },
      },
    };
    expect((await run('openai')).value).toEqual(answer);
    const req = seen[0];
    expect(req?.url).toBe('/v1/chat/completions');
    expect(req?.headers.authorization).toBe(`Bearer ${key}`);
    expect(req?.body).toMatchObject({
      model: 'm-1',
      messages: [
        { role: 'system', content: 'SYSTEM' },
        { role: 'user', content: 'PROMPT' },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'result', strict: true, schema: { additionalProperties: false } },
      },
    });
    // Unsupported constraint keywords are dropped for the provider (Zod still enforces them).
    expect(JSON.stringify(req?.body)).not.toMatch(/maxLength|maxItems/);
  });

  it('openai: a refusal is an error, not output', async () => {
    reply = { status: 200, body: { choices: [{ message: { content: null, refusal: 'No.' } }] } };
    await expect(run('openai')).rejects.toThrow('openai refused: No.');
  });

  it('gemini: generateContent with a JSON response schema', async () => {
    reply = {
      status: 200,
      body: {
        candidates: [
          { content: { parts: [{ text: '{"title":"Hello",' }, { text: '"tags":["a"]}' }] } },
        ],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4 },
      },
    };
    expect((await run('gemini', 'gemini-x')).value).toEqual(answer);
    const req = seen[0];
    expect(req?.url).toBe('/v1beta/models/gemini-x:generateContent');
    expect(req?.headers['x-goog-api-key']).toBe(key);
    expect(req?.body).toMatchObject({
      systemInstruction: { parts: [{ text: 'SYSTEM' }] },
      contents: [{ role: 'user', parts: [{ text: 'PROMPT' }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseJsonSchema: { type: 'object' },
      },
    });
    reply = { status: 200, body: { candidates: [{ finishReason: 'SAFETY' }] } };
    await expect(run('gemini')).rejects.toThrow('gemini returned no content (SAFETY)');
  });

  it('ollama: /api/chat with a schema format, no key, OLLAMA_HOST', async () => {
    reply = {
      status: 200,
      body: { message: { content: JSON.stringify(answer) }, prompt_eval_count: 9, eval_count: 6 },
    };
    const provider = createModelProvider({
      provider: 'ollama',
      model: 'llama3.2:3b',
      env: { OLLAMA_HOST: base.replace('http://', '') },
    });
    expect(provider.endpoint).toBe(base);
    const result = await generateStructured({
      provider,
      system: 'S',
      prompt: 'P',
      schema,
      schemaName: 'r',
    });
    expect(result.usage).toEqual({ inputTokens: 9, outputTokens: 6 });
    expect(seen[0]?.url).toBe('/api/chat');
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(seen[0]?.body).toMatchObject({
      model: 'llama3.2:3b',
      stream: false,
      format: { type: 'object' },
    });
  });
});

describe('provider safety', () => {
  const req: ModelRequest = {
    system: 's',
    prompt: 'p',
    schema: {},
    schemaName: 'r',
    maxOutputTokens: 10,
  };

  it('redacts error bodies that echo the key', async () => {
    reply = { status: 401, body: { error: `invalid x-api-key ${key}` } };
    const error = await createModelProvider({
      provider: 'anthropic',
      model: 'm',
      env,
      baseUrl: base,
    })
      .generate(req)
      .then(
        () => undefined,
        (e: unknown) => e as DemoPilotError,
      );
    expect(error).toMatchObject({ code: 'AI_PROVIDER_FAILED' });
    expect(error?.message).toContain('HTTP 401');
    expect(error?.message).not.toContain(key);
  });

  it('refuses redirects so the key is never forwarded', async () => {
    reply = { status: 307, body: '', headers: { location: 'http://127.0.0.2:9/steal' } };
    await expect(
      createModelProvider({ provider: 'openai', model: 'm', env, baseUrl: base }).generate(req),
    ).rejects.toMatchObject({ code: 'AI_PROVIDER_FAILED' });
    expect(seen).toHaveLength(1);
  });

  it('times out', async () => {
    const slow = createServer(() => undefined); // never answers
    await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
      await expect(
        createModelProvider({
          provider: 'ollama',
          model: 'm',
          env: {},
          baseUrl: url,
          timeoutMs: 200,
        }).generate(req),
      ).rejects.toThrow('no answer within 0.2s');
    } finally {
      slow.closeAllConnections();
      slow.close();
    }
  });

  it.each([
    [{ provider: 'anthropic', model: 'm', env: {} }, /Set ANTHROPIC_API_KEY/],
    [{ provider: 'gemini', model: 'm', env: {} }, /Set GEMINI_API_KEY or GOOGLE_API_KEY/],
    [{ provider: 'openai', model: 'm', env, baseUrl: 'http://api.example.test' }, /must use https/],
    [
      { provider: 'openai', model: 'm', env, baseUrl: 'https://u:p@api.example.test' },
      /credentials/,
    ],
    [{ provider: 'openai', model: 'm', env, baseUrl: 'file:///etc/passwd' }, /http\(s\)/],
    [{ provider: 'openai', model: '../../x?y', env }, /Invalid model name/],
  ] as const)('refuses unsafe configuration %#', (config, message) => {
    expect(() => createModelProvider(config)).toThrow(message);
  });

  it('accepts an OpenAI-compatible base URL that already ends in /v1', async () => {
    reply = { status: 200, body: { choices: [{ message: { content: JSON.stringify(answer) } }] } };
    await createModelProvider({
      provider: 'openai',
      model: 'm',
      env,
      baseUrl: `${base}/v1/`,
    }).generate(req);
    expect(seen[0]?.url).toBe('/v1/chat/completions');
  });

  it('allows plain http only for keyless providers or this machine', () => {
    expect(
      createModelProvider({
        provider: 'ollama',
        model: 'm',
        env: {},
        baseUrl: 'http://gpu-box.lan:11434',
      }).endpoint,
    ).toBe('http://gpu-box.lan:11434');
    expect(
      createModelProvider({
        provider: 'openai',
        model: 'm',
        env,
        baseUrl: 'http://localhost:8000/v1/',
      }).endpoint,
    ).toBe('http://localhost:8000/v1');
    expect(createModelProvider({ provider: 'anthropic', model: 'm', env }).endpoint).toBe(
      'https://api.anthropic.com',
    );
  });
});
