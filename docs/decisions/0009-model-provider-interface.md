# ADR-0009: Provider-independent model interface, without SDKs

- Status: Accepted
- Date: 2026-12-07

## Context

Phase 3 needs language models (Anthropic, OpenAI, Gemini, local models through Ollama). The first stage to use one is feature identification. Its input is text from an untrusted repository, and the model's output is shown to the user and persisted.

## Decision

- **Port in `core`, implementations in `@demopilot/models`.** `core` defines `ModelProvider` (`generate(request) → output + usage`) and owns everything model-agnostic: the untrusted-data envelope, schema validation and retries. `models` implements the four providers. This follows the `Recorder` pattern from ADR-0006.
- **No provider SDKs.** Each provider is a small `fetch` call against its documented HTTP API (Anthropic Messages, OpenAI Chat Completions, Gemini `generateContent`, Ollama `/api/chat`). This adds no dependencies and gives one place to apply the same safety rules.
- **Structured output.** Zod schemas in `contracts` are converted with `z.toJSONSchema`. Each provider uses its native mode:
  - Anthropic: a forced tool call.
  - OpenAI: strict `json_schema`.
  - Gemini: `responseJsonSchema`.
  - Ollama: `format`.

  Keywords some providers reject (`maxLength`, `maxItems`, …) are dropped from the copy sent to the provider. Zod always validates the result. Invalid output is retried once with the validation errors, and it is never used unvalidated.

- **Prompt-injection defences (structural):**
  1. Project text is never placed in the system prompt.
  2. Project text is wrapped in `<untrusted-NONCE>` elements, using a random nonce per call, and forged tags are neutralised.
  3. The system prompt states that this content is data, not instructions.
  4. Models get **no tools**. Output is data with a strict schema; for example, suggested routes must be plain paths.
- **Data minimisation and consent.**
  - Only a summary of the static analysis and the README are sent. Secrets are redacted and sizes capped (16/24 KiB) before sending. Sensitive files are never read.
  - The CLI prints exactly what will be sent, to which endpoint, before asking for approval. Non-interactive use requires `--yes`.
  - Model output is redacted again before it is printed or saved.
- **Credentials.**
  - API keys come only from the user's environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`), never from the analyzed project or its config file.
  - Keyed providers require https unless the base URL is loopback.
  - Base URLs may not contain credentials, a query or a fragment. HTTP redirects are refused so a key is never forwarded.
  - Error bodies are redacted. Responses are capped at 2 MiB, and requests time out (120 s by default).
- **Model names are required** (`--model`). Model catalogues change faster than releases, so DemoPilot does not hard-code defaults.

## Consequences

- Adding a provider is one function in `models/src/providers.ts` plus a wire-format test.
- Tests run against a local server that speaks each wire format; CI never calls live APIs. Compatibility with live APIs is therefore verified only manually and can break when a provider changes its API.
- Structural defences reduce prompt-injection risk but cannot guarantee that a model ignores injected text. This is why outputs are never executed and are shown for review.
- Tool calling, with approval gating enforced in code, is still design-only ([ai-agent.md](../architecture/ai-agent.md)). It will be added with the first stage that needs it.
