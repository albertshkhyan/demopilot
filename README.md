# DemoPilot

**You build it. We show it.**

DemoPilot is an open-source agent that will turn software projects into narrated, ready-to-publish product demo videos. You point it at a project. It works out what the project is, launches it safely, finds what is worth showing, records real interactions, and produces a polished video.

> [!IMPORTANT]
> **Status: early foundation (v0.1, pre-release).** Today DemoPilot can:
>
> - **analyze** a local JavaScript/TypeScript project and show you an **execution plan** for review;
> - after you approve it, **launch a web app and capture real screenshots and a browser video**;
> - **compose** the capture into edited, **narrated** 16:9 and 9:16 videos with a local voice.
>
> AI exploration is **not built yet**. The [feature table](#feature-availability) below shows exactly what works.

[![CI](https://github.com/albertshkhyan/demopilot/actions/workflows/ci.yml/badge.svg)](https://github.com/albertshkhyan/demopilot/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

---

## Why

Developers ship good software that nobody sees. A good demo video takes hours of scripting, recording, editing and voice-over. DemoPilot aims to make that a single command, built on **real** recordings of your **real** product, not mock-ups.

## How it works

DemoPilot is designed as a 15-stage pipeline. Each stage has a typed input, a typed output and an observable status. Stages in green work today. The rest are planned and are reported as `not_implemented` in every run manifest.

```mermaid
flowchart LR
  subgraph today["Implemented (v0.1)"]
    A[1 Discovery] --> B[2 Analysis] --> C[3 Environment detection]
    C --> P{{Human approval<br/>of execution plan}}
    P --> D[4 Launch]
    J[10 Recording]
    O[15 Export]
  end
  subgraph planned["Planned"]
    E[5 Exploration] --> F[6 Feature identification] --> G[7 Marketing strategy]
    G --> H[8 Storyboard] --> I[9 Interaction planning]
    K[11 Script] --> L[12 Voice-over] --> M[13 Composition] --> N[14 Quality validation]
  end
  D --> E
  I --> J
  J --> K
  N --> O
  D -. v0.1 shortcut: fixed routes .-> J
  J -. v0.1 shortcut .-> O
  classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#000;
  classDef todo fill:#f1f3f5,stroke:#adb5bd,color:#495057;
  class A,B,C,D,J,O done;
  class E,F,G,H,I,K,L,M,N todo;
```

## Feature availability

| Capability                                                                                                                                   | Status                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Detect project type & framework (Next.js, Vite, Nuxt, Astro, Expo, …)                                                                        | ✅ Implemented                                                                           |
| Detect package manager, scripts, launch candidates, ports                                                                                    | ✅ Implemented                                                                           |
| Flag sensitive files (`.env`, keys) without reading them                                                                                     | ✅ Implemented                                                                           |
| Reviewable execution plan with tamper-evident plan id                                                                                        | ✅ Implemented                                                                           |
| Explicit approval before running anything                                                                                                    | ✅ Implemented                                                                           |
| Launch a web app (no shell, allowlisted env, timeouts, group kill)                                                                           | ✅ Implemented                                                                           |
| Screenshots + browser video of chosen routes (Playwright/Chromium)                                                                           | ✅ Implemented                                                                           |
| Block browser requests to external hosts                                                                                                     | ✅ Implemented                                                                           |
| Scripted interaction flows (click, type, press, wait, screenshot) via `demopilot.config.json`                                                | ✅ Implemented                                                                           |
| Route discovery by following same-origin links (`--discover-routes`), skipping logout/delete-like links                                      | ✅ Implemented                                                                           |
| Monorepos: list workspace packages (pnpm / npm / yarn workspaces) and launch one with `--package`                                            | ✅ Implemented                                                                           |
| Run manifest with per-stage status (`demopilot status`)                                                                                      | ✅ Implemented                                                                           |
| Secret redaction in logs and app output                                                                                                      | ✅ Implemented                                                                           |
| Container sandbox (`--isolation container`, Docker): no host mounts, secrets excluded, non-root, no capabilities, resource limits            | ✅ Implemented (opt-in)                                                                  |
| Network egress restriction inside the sandbox                                                                                                | ❌ Not yet                                                                               |
| AI feature identification (`demopilot features`): Anthropic, OpenAI, Gemini or local Ollama; shows what is sent and asks first               | ✅ Implemented (opt-in; providers tested against wire-format fakes, not live APIs in CI) |
| Autonomous AI exploration, storyboards                                                                                                       | 🗓 Planned                                                                                |
| Narration (`compose`): script from the storyboard, local TTS (Kokoro, `say`, `espeak-ng`), fitted timing, −14 LUFS                           | ✅ Implemented                                                                           |
| Subtitles (`.srt`/`.vtt`), music bed with ducking (`--music generated\|<file>`), transition sounds (`--transition-sounds`)                   | ✅ Implemented                                                                           |
| AI-written scripts, cloud voices, non-English voices                                                                                         | 🗓 Planned                                                                                |
| Edited videos (`demopilot compose`): storyboard with editorial rules, captions, title/end cards, transitions, 16:9 + 9:16, QA contact sheets | ✅ Implemented                                                                           |
| Shader transitions (`compose --transitions noise-dissolve\|zoom-warp\|lens`): WebGL, with an FFmpeg fallback                                 | ✅ Implemented                                                                           |
| Zoom-to-click, cursor effects, device frames, 1:1                                                                                            | 🗓 Planned                                                                                |
| Expo apps with `react-native-web`: captured through their web build                                                                          | ✅ Implemented                                                                           |
| Mobile (React Native, Expo, iOS, Android), MCP servers, CLIs, APIs                                                                           | 🗓 Planned                                                                                |
| DemoPilot Studio (web dashboard)                                                                                                             | 🗓 Planned                                                                                |
| `demopilot generate`                                                                                                                         | 🗓 Planned                                                                                |

See [ROADMAP.md](ROADMAP.md) for phases and progress.

## Installation

DemoPilot is not published to npm yet. Run it from source.

**Requirements:** Node.js ≥ 22.13, [pnpm](https://pnpm.io) (via `corepack enable`), macOS or Linux. Analysis and planning also work on Windows. Launching and capturing do not yet.

```bash
git clone https://github.com/albertshkhyan/demopilot.git
cd demopilot
corepack enable          # provides the pinned pnpm version
pnpm install
pnpm build
pnpm browsers:install    # downloads Playwright's Chromium (~100 MB), needed for capture
pnpm demopilot doctor    # checks your machine
```

## Usage

Every example below works today against the bundled example app ([`examples/web-demo`](examples/web-demo), a small fictional product called _Pulseboard_).

### 1. Analyze a project (executes nothing)

```bash
pnpm demopilot analyze examples/web-demo
```

```text
Project analysis — pulseboard-web-demo@1.0.0
  Root               ~/demopilot/examples/web-demo
  Type               web-app
  Package manager    npm (default)
  Dependencies       0 runtime, 0 dev — installed

Frameworks
  • Node.js server script (heuristic) [web-app, low] — script "dev" runs a Node.js file directly; static HTML entry point found

Launch candidates
  • dev [high] — "dev" is a conventional dev script; port 4173 declared in the script.
  • start [medium] — "start" is a conventional start script; no port could be inferred.
```

Writes `demopilot-output/project-analysis.json`. Use `--json` for machine-readable output and `--no-write` to skip the file.

### 2. Review the execution plan (executes nothing)

```bash
pnpm demopilot plan examples/web-demo --route / --route /app
```

The plan shows the **exact argv** that will be spawned, the script body it runs, the environment it gets, what the browser will do, and the risks you are accepting. Each plan has a `planId` (sha256). Any change to what would execute produces a different id.

### 3. Capture (runs only after you approve)

```bash
pnpm demopilot capture examples/web-demo --route / --route /app
```

DemoPilot prints the plan and asks `Run this plan? [y/N]`. Then it launches the app, waits for it to respond, records each route in headless Chromium, and stops the whole process group:

```text
demopilot-output/runs/<run-id>/
├── run-manifest.json        # per-stage status, timings, artifact list
├── project-analysis.json
├── execution-plan.json
├── screenshots/01-home.png
├── screenshots/02-app.png
├── recordings/session.webm
└── app.log                  # the app's output, secrets redacted
```

In automation, approve a plan you have already reviewed by pinning its id:

```bash
pnpm demopilot capture examples/web-demo --yes --expect-plan-id <planId-from-plan>
```

### Run untrusted projects in the Docker sandbox

```bash
pnpm demopilot capture ../someone-elses-app --isolation container
```

This requires Docker (`pnpm demopilot doctor` checks it). The plan shows the pinned image digest, the limits, and exactly what is not copied. Dependencies are installed inside the container with network access, because host `node_modules` are never copied.

### Monorepos

```bash
pnpm demopilot analyze path/to/monorepo                     # lists workspace packages and their launch scripts
pnpm demopilot capture path/to/monorepo --package apps/web  # or the package name, e.g. --package @acme/web
```

`--package` only accepts a package listed by the workspace (`pnpm-workspace.yaml` or `package.json` `workspaces`), so it cannot point outside the repository. On the host the script runs in the package directory. With `--isolation container` the whole workspace is copied, dependencies are installed at the root, and the script runs in the package directory inside the container. `demopilot.config.json` is read from the directory you pass (the workspace root).

### Turn a capture into an edited video

```bash
pnpm demopilot compose            # latest run → storyboard.json + video/demo-landscape.mp4 + video/demo-vertical.mp4
pnpm demopilot compose --storyboard path/to/edited-storyboard.json
pnpm demopilot compose --transitions zoom-warp   # shader transitions: noise-dissolve, zoom-warp or lens
```

Needs FFmpeg. DemoPilot builds a beat map from the recording: a hook card, each route and flow as a captioned clip (long ones sped up, short ones as stills with a push-in), and an end card that loops. It checks the beat map against editorial rules contributed by Curio Thread Studio, then renders 16:9 and 9:16 versions in a branded frame. Vertical videos keep text in the short-form safe zone and pan across wide content. Each beat gets a spoken line from a local speech engine (Kokoro, macOS `say` or `espeak-ng`), fitted to the beat and mixed at −14 LUFS. Without an engine, the video is silent and the output says why. Check the contact sheets, and listen, before publishing. See [docs/composition.md](docs/composition.md) and [docs/narration.md](docs/narration.md).

### Identify demo-worthy features with AI (optional)

```bash
export ANTHROPIC_API_KEY=…   # or OPENAI_API_KEY / GEMINI_API_KEY; Ollama needs no key
pnpm demopilot features examples/web-demo --provider anthropic --model <model-id>
pnpm demopilot features examples/web-demo --provider ollama --model <local-model>   # nothing leaves your machine
```

Only a summary of the static analysis and the README are sent, after secrets are redacted. DemoPilot prints exactly that, and the endpoint, and asks before sending (`--yes` in scripts). The model gets no tools. Its answer is schema-validated, redacted, saved as `features.json`, and labelled AI-generated. Repository text is passed as fenced, untrusted data, which reduces prompt injection but cannot rule it out. See [docs/architecture/ai-agent.md](docs/architecture/ai-agent.md).

### Configure routes and interactions

```bash
pnpm demopilot init path/to/project   # writes demopilot.config.json from the analysis
```

Add routes and **interaction flows** (click, type, press, wait, screenshot). They are recorded in the video and can produce extra screenshots. The bundled example has a config with a flow that posts an update and ships a task. See [docs/configuration.md](docs/configuration.md). The config cannot change security settings: those are command-line only.

### 4. Check the latest run

```bash
pnpm demopilot status
```

### Commands

| Command                    | Status                                                |
| -------------------------- | ----------------------------------------------------- |
| `demopilot analyze <dir>`  | ✅ Static analysis → `project-analysis.json`          |
| `demopilot plan <dir>`     | ✅ Execution plan → `execution-plan.json`             |
| `demopilot capture <dir>`  | ✅ Approve → launch → screenshots + video             |
| `demopilot features <dir>` | ✅ AI feature list → `features.json` (after approval) |
| `demopilot compose [run]`  | ✅ Edited videos → `video/demo-*.mp4`                 |
| `demopilot status`         | ✅ Latest run and stage statuses                      |
| `demopilot doctor`         | ✅ Environment checks                                 |
| `demopilot init [dir]`     | ✅ Create `demopilot.config.json` from the analysis   |
| `demopilot generate <dir>` | 🗓 Planned: exits with code 2 and does nothing         |

Common options for `plan`/`capture`: `--package <name|path>`, `--isolation host|container`, `--discover-routes [max]`, `--discover-depth <n>`, `--config <path>`, `--no-config`, `--script <name>`, `--port <n>`, `--route <path>` (repeatable), `--viewport 1280x720`, `--no-video`, `--allow-external-requests`, `--startup-timeout <s>`, `--out <dir>`, `--json`. Run `pnpm demopilot <command> --help` for details.

Exit codes: `0` success, `1` error, `2` usage error or planned command, `3` plan not approved.

## Security

DemoPilot runs other people's code, so security is part of the design from day one. **Please read this before pointing it at a project you did not write.**

- **Nothing runs without your approval.** `analyze` and `plan` only read files.
- **No shell.** Only `<package-manager> run <script>` is spawned. **But that script is arbitrary code from `package.json`.**
- **Default (`--isolation host`): not sandboxed.** The script runs as your user and can read your files and use the network.
- **`--isolation container` (Docker):** the project is _copied_ into a hardened container (no host mounts). Secrets files (`.env`, Wrangler `.dev.vars`, `.envrc`, `secrets.*`, Terraform variables and state, keys), `node_modules` and `.git` are left out. It runs as a non-root user with no Linux capabilities, a read-only root filesystem, and memory/CPU/process limits. Dependencies are installed inside the container, and it is removed afterwards. Raise the 2048 MB memory limit with `--sandbox-memory <MB>` for heavy dev servers (Docker's own VM memory, e.g. Colima's, caps it too). **Outbound network is still allowed.** See the [threat model](docs/security/threat-model.md).
- **Secrets withheld.** The process receives only allowlisted environment variables (PATH, HOME, locale…), never your API keys or tokens.
- **Redaction.** Logs and app output are redacted for known credential formats. This is best-effort, and pixels in screenshots and video cannot be redacted.

Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## Development

```bash
pnpm install
pnpm check        # lint, format check, type-check, build, tests, secret scan
pnpm test         # Vitest (browser tests auto-skip if Chromium is missing)
```

| Path                        | Purpose                                          |
| --------------------------- | ------------------------------------------------ |
| `apps/cli`                  | The `demopilot` command                          |
| `packages/contracts`        | Zod schemas for every persisted artifact         |
| `packages/logger`           | Structured logging + secret redaction            |
| `packages/project-analyzer` | Static project analysis and framework detectors  |
| `packages/core`             | Planning, safe process runner, pipeline tracking |
| `packages/recorder`         | Playwright recorder                              |
| `examples/web-demo`         | Trusted, dependency-free example app             |
| `docs/`                     | Architecture, ADRs, security, research           |

Read [ARCHITECTURE.md](ARCHITECTURE.md), [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) (for AI-assisted contributions).

## Versioning

DemoPilot follows [Semantic Versioning](https://semver.org). While the version is `0.x`, minor releases may contain breaking changes, and they are called out in [CHANGELOG.md](CHANGELOG.md). See [ADR-0007](docs/decisions/0007-versioning-and-releases.md).

## Credits

- Editorial rules for composition (beat purposes, hook and re-hook timing, earned transitions, vertical safe zone) were contributed by **Curio Thread Studio** from its short-form video playbook.
- The shader transitions `noise-dissolve`, `zoom-warp` and `lens` (`packages/video/src/shaders.ts`) are original GLSL shaders by **Curio Thread Studio**, used with permission.

## License

[Apache License 2.0](LICENSE). The reasoning (MIT vs Apache-2.0) is in [ADR-0002](docs/decisions/0002-license-apache-2.md).
