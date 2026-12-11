# Roadmap

Status legend: ✅ done · 🚧 in progress · 🗓 planned. **This file is the source of truth for progress.** Update it in the same PR that changes the status of an item, and never mark an item done unless it is implemented, tested and documented.

## Phase 0 — Foundation ✅

- ✅ Monorepo: pnpm workspaces, strict TypeScript, ESLint, Prettier, Vitest
- ✅ Contracts for analysis, plan and run manifest (Zod)
- ✅ Security model and threat model documented
- ✅ CI (lint, format, type-check, build, tests incl. real browser e2e, secret scan)
- ✅ ADRs, contribution guides, AGENTS.md / CLAUDE.md
- ✅ Public repository, topics, private vulnerability reporting enabled
- ✅ Branch protection: required CI checks, PRs required, linear history

## Phase 1 — Project Intelligence 🚧

- ✅ Framework/project-type detection for the JS ecosystem (static, no execution)
- ✅ Package manager, scripts, launch candidates, port inference
- ✅ Sensitive-file detection by name
- ✅ Reviewable execution plan with tamper-evident plan id
- ✅ Monorepo awareness: list workspace packages (pnpm-workspace.yaml, package.json workspaces) and pick one with `--package`
- 🗓 Deeper dependency analysis (versions, engines vs local Node)
- 🗓 Non-JS ecosystems (Python, Go, Rust, Ruby) beyond marker detection
- ✅ `demopilot init` and `demopilot.config.json` (script, port, routes, viewport, flows). Security settings are command-line only

## Phase 2 — Web Automation 🚧

- ✅ Controlled launch: no shell, allowlisted env, startup timeout, process-group termination
- ✅ Port-in-use guard (avoid recording the wrong app)
- ✅ Playwright capture: screenshots and video of given routes, external requests blocked
- ✅ Opt-in Docker sandbox (`--isolation container`): copied project, secrets excluded, non-root, no capabilities, read-only root fs, CPU/memory/PID limits, in-container dependency install, verified by an integration test
- 🚧 Network egress restriction for sandboxed apps (install phase needs network; run phase should not)
- 🗓 Make the sandbox the default once proven; rootless runtime / gVisor support
- ✅ Scripted interaction flows (click, hover, type, press, wait, waitFor, scroll, goto, screenshot) defined in config
- ✅ Route discovery by crawling same-origin links (`--discover-routes`), the first part of the exploration stage
- 🗓 Windows support for launching

## Phase 3 — AI Director 🚧

- ✅ Provider-independent model interface (OpenAI, Anthropic, Gemini, Ollama) over plain HTTP, with Zod-validated structured output ([ADR-0009](docs/decisions/0009-model-provider-interface.md)). Tested against wire-format fakes; live APIs are not exercised in CI
- 🚧 Feature discovery: `demopilot features` uses the analysis + README. Live exploration input and integration into `capture` are missing
- ✅ Storyboard (`storyboard.json`) built deterministically from the capture with editorial rules (see Phase 5); AI-written storyboards and marketing strategy are still planned
- Autonomous interaction planning with human approval checkpoints
- 🚧 Prompt-injection defences: implemented for data-only model calls (nonce-fenced untrusted data, no tools, strict schemas, redaction, consent before sending). Tool-call gating and budgets come with the first tool-using stage

## Phase 4 — Narration 🚧

- ✅ Script from the storyboard (one `narration` line per beat, editable) ([ADR-0011](docs/decisions/0011-local-narration.md), [docs/narration.md](docs/narration.md))
- ✅ Local TTS: Kokoro (`kokoro-onnx`), macOS `say`, `espeak-ng`; silent with a stated reason when none is available
- ✅ Timing sync: lines fitted to beats (lengthen cards/stills, slow clips ≥ 0.75×, speed lines ≤ 1.2×), two-pass loudness to −14 LUFS / ≤ −1 dBTP, checked in QA
- ✅ Signposted script lines ("Next: …", "Watch: …", "And finally: …", feature values), repeated lines replaced with an introduction
- ✅ Subtitles (`video/demo.srt`, `video/demo.vtt`) from the spoken lines
- ✅ Music bed ducked under the voice: `--music generated` (synthesised pad, no licence to track) or `--music <your file>`
- 🗓 AI-written scripts, cloud TTS providers (with consent), non-English voices

## Phase 5 — Video Production 🚧

- ✅ `demopilot compose`: storyboard → FFmpeg composition → automated QA ([ADR-0010](docs/decisions/0010-composition-pipeline.md), [docs/composition.md](docs/composition.md)). Editorial rules contributed by Curio Thread Studio
- ✅ Captions and title/end cards (drawn by Chromium), branded frame, push-in on stills, eased pan for vertical, `xfade` transitions on reveals only
- ✅ Exports: 16:9 and 9:16 with the short-form safe zone; contact sheets and `qa-report.json`
- ✅ Shader transitions: `--transitions noise-dissolve|zoom-warp|lens`, Curio Thread Studio GLSL originals rendered with headless WebGL (SwiftShader), `xfade` fallback, captions kept out of transitions (ADR-0010 amendment 1)
- ✅ Transition sounds (`--transition-sounds`): synthesised whoosh peaking on each transition's midpoint
- 🗓 Zoom-to-click, cursor highlights, device frames; 1:1 export; thumbnail; social post copy
- 🗓 Remotion as an optional adapter, subject to its licence (ADR-0005)

## Phase 6 — Mobile Support 🗓

- React Native / Expo, iOS simulators, Android emulators (Maestro or equivalent)
- ✅ Interim: Expo apps with `react-native-web` are captured through their web build

## Phase 7 — MCP and Developer Tools 🗓

- MCP server discovery and tool demonstrations, API visualisation, terminal recording

## Phase 8 — DemoPilot Studio 🗓

- Dashboard: projects, storyboard editor, recording timeline, preview, export controls

## Phase 9 — Production Readiness 🗓

- Security hardening and external review, performance, plugin ecosystem, npm packaging and distribution, GitHub-repo input
