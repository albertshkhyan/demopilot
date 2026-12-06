# Architecture

This document describes the architecture **as built** (v0.1) and the planned extensions. Decisions are recorded as ADRs in [`docs/decisions/`](docs/decisions/).

## Overview

DemoPilot is a TypeScript monorepo (pnpm workspaces, strict TypeScript, ESM, Node ≥ 22.13). The CLI is the only interface today.

```mermaid
flowchart TD
  CLI["apps/cli<br/>demopilot command"] --> CORE
  CLI --> REC
  CLI --> AN
  CLI --> MOD
  CLI --> VID
  VID["packages/video<br/>composition: FFmpeg + Chromium overlays"] --> CORE
  MOD["packages/models<br/>AI providers: Anthropic · OpenAI · Gemini · Ollama"] --> CORE
  REC["packages/recorder<br/>Playwright implementation of Recorder"] --> CORE
  CORE["packages/core<br/>planning · process runner · run tracking · orchestration"] --> AN
  CORE --> LOG
  AN["packages/project-analyzer<br/>static analysis · framework detectors"] --> CON
  CORE --> CON
  REC --> CON
  LOG["packages/logger<br/>structured logs · redaction"]
  CON["packages/contracts<br/>Zod schemas"]
```

Dependency rules:

- `contracts` and `logger` depend on nothing internal.
- `core` defines **ports** (e.g. `Recorder`, `ModelProvider`) and never imports implementations. `models` implements `ModelProvider` over plain `fetch` (no SDKs, see [ADR-0009](docs/decisions/0009-model-provider-interface.md)).
- `recorder` implements the port, and the CLI wires them together. This keeps Playwright out of `core` and allows future recorders (mobile via Maestro, terminal via PTY) to be added without touching it.
- Nothing imports `apps/*`.

## The pipeline

Fifteen stages, each with a typed input/output and an observable status (`pending`, `running`, `succeeded`, `failed`, `skipped`, `not_implemented`). Full table: [docs/architecture/pipeline-stages.md](docs/architecture/pipeline-stages.md).

The v0.1 vertical slice (`runCapture` in `packages/core/src/capture-run.ts`):

```mermaid
sequenceDiagram
  actor U as User
  participant CLI
  participant Core as core/runCapture
  participant An as project-analyzer
  participant P as Launched app (process group)
  participant R as Recorder (Chromium)
  U->>CLI: demopilot capture ./app
  CLI->>Core: runCapture(options, approve)
  Core->>Core: discovery (directory checks)
  Core->>An: analyzeProject (static, no execution)
  Core->>Core: environment detection: build plan, find executable, port free?
  Core->>CLI: approve(plan)?
  CLI->>U: print plan + risks, ask y/N
  U-->>CLI: y
  Core->>P: spawn argv (no shell, allowlisted env, detached group)
  Core->>P: poll http://localhost:port until ready (timeout)
  Core->>R: capture(routes)
  R->>P: HTTP via headless Chromium (external hosts blocked)
  R-->>Core: screenshots, video
  Core->>P: SIGTERM group → SIGKILL after grace
  Core->>Core: export: run-manifest.json
```

Every transition is persisted to `run-manifest.json` immediately, so `demopilot status` can follow a run from another terminal.

## Isolation

`core/src/launcher.ts` hides where the project runs:

- **HostLauncher**: `startProcess` with no shell, allowlisted env, and process-group kill. No isolation.
- **ContainerLauncher** (`--isolation container`): `core/src/sandbox/` pulls a digest-pinned image, creates a hardened container (non-root, `--cap-drop ALL`, read-only root fs, limits, labelled `dev.demopilot.run`), streams the project in as a tar built by DemoPilot (exclusions applied, ownership set to the container user, no host xattrs), installs dependencies, runs the script through `docker exec`, and starts a small in-container TCP forwarder so servers bound to `localhost`/`::1` are reachable through the published port. Stopping removes the container and its volume.

See [ADR-0008](docs/decisions/0008-container-sandbox.md).

## Contracts

All persisted artifacts are validated with Zod schemas in `packages/contracts`:

| Artifact                | Schema                  |
| ----------------------- | ----------------------- |
| `project-analysis.json` | `ProjectAnalysisSchema` |
| `execution-plan.json`   | `ExecutionPlanSchema`   |
| `run-manifest.json`     | `RunManifestSchema`     |

Producers validate their own output (`.parse` before returning), and consumers validate on read. Every artifact carries `schemaVersion`.

## Adapters (extensibility model)

- **Framework detectors** (`project-analyzer/src/detectors.ts`): small objects that recognise one technology from static evidence. Adding a framework means adding a detector and a test.
- **Recorder port** (`core/src/recorder.ts`): today one implementation (`PlaywrightRecorder`). Planned: Maestro (mobile), PTY/asciinema-style (CLI), MCP client (MCP servers).
- **Execution steps** are a discriminated union (`run-script`, `wait-for-url`, `capture`, `terminate`). New capabilities add new step kinds, and every step kind has to be shown to the user before approval.

`models` exists since Phase 3 started and `video` since Phase 5 started. Planned packages, created only when real code needs them: `agent` (AI director with tool calling), `narration` (script + TTS), `adapters` (mobile/MCP/CLI targets), and `apps/studio` (dashboard). See [docs/architecture/ai-agent.md](docs/architecture/ai-agent.md) for the provider-independent AI design.

## Error handling

Expected failures throw `DemoPilotError` with a stable `code` (e.g. `PLAN_NO_PORT`, `PORT_IN_USE`, `PROCESS_EXITED`). The CLI maps them to exit code `1` with a one-line message. Unexpected errors print a stack trace. A failed stage is recorded as `failed` with its message, and later stages are marked `skipped`.

## Logging

`@demopilot/logger` writes structured records to **stderr** (`--log-format json` for JSON lines), keeping stdout for command output. Every message and field is redacted before it is written. Output from launched apps is redacted line by line into `app.log`.

## Build & tooling

- `tsc -b` with project references (`tsconfig.build.json` per package). No bundler.
- Root `tsconfig.json` (no emit) covers sources and tests for the editor, ESLint and `pnpm typecheck`.
- Vitest resolves workspace packages to their `src/` via aliases, so tests need no build.
- No Turborepo yet (see [ADR-0003](docs/decisions/0003-monorepo-tooling.md)).
