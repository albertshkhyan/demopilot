# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/) (see [ADR-0007](docs/decisions/0007-versioning-and-releases.md)).

## [Unreleased]

### Added

- Expo apps that depend on `react-native-web` are detected as web apps too (`expo-web`, port 8081), so they can be captured through their web build while native mobile capture is planned.
- Storyboard clips take an optional `focus` (`scroll`, `top`, `center`, `bottom`): in a 9:16 video a phone recording can hold on one part of the screen instead of always scrolling from top to bottom.
- Phone recordings compose well: capture with a portrait viewport (e.g. `--viewport 540x1170`).
  - In 9:16 the phone screen fills the width, holds on the top of the page, then scrolls down.
  - In 16:9 it sits whole in a phone-shaped window inside the frame.
- `--sandbox-memory <MB>` for `plan`/`capture` with `--isolation container` (default 2048, shown in the plan).
- When the app dies during recording, the error now says so ("The app stopped while it was being recorded …", pointing at memory limits), instead of reporting only the browser's timeout.
- A navigation timeout lists the request paths the page was still waiting for. Query strings are dropped.

- Narration for `compose` (ADR-0011, `docs/narration.md`). Videos are now narrated with a local speech engine.
  - Each storyboard beat has an editable `narration` line.
  - Speech engines: Kokoro through `kokoro-onnx` (preferred), macOS `say` or `espeak-ng`. Nothing is sent over the network.
  - Lines are fitted to their beats: cards and stills are lengthened, clips slowed (≥ 0.75×), lines sped up (≤ 1.2×).
  - The mix is normalised to −14 LUFS and muxed as AAC.
  - New `script` and `voice-over` stages, and new artifacts `narration.json` and `audio/narration.wav`.
  - QA checks the loudness of the final video.
- Richer narration lines: pages are signposted ("Next: …", "Then: …"), flows announced ("Watch: …"), the payoff flagged ("And finally: …"). Features with a short user value speak it. A line that repeats the previous one becomes "Here's <name>." instead of silence.
- Subtitles: `video/demo.srt` and `video/demo.vtt` from the spoken lines (markup and cue arrows neutralised).
- `--music generated|<file>`: a music bed ducked under the voice with sidechain compression. `generated` is a pad synthesised by FFmpeg, with no samples and no licence to track.
- `--transition-sounds`: a synthesised whoosh peaking at each transition's midpoint.
- The final mix is written to `audio/soundtrack.wav`. The voice stem stays in `audio/narration.wav`. The mix ceiling is −2 dBTP, so the AAC file meets ≤ −1 dBTP.
- QA failures name the failing checks.
- `compose` options: `--voice-engine`, `--voice` and `--no-narration`. `doctor` reports speech engines. Without an engine the video stays silent and the output says why.

- Shader transitions for `compose`: `--transitions noise-dissolve|zoom-warp|lens`.
  - These are Curio Thread Studio's original GLSL shaders, rendered in headless Chromium with WebGL (SwiftShader, no GPU needed) over the moving frames of both shots.
  - Without WebGL, or with `--no-webgl`, they fall back to FFmpeg `xfade` (`dissolve`, `zoomin`, `circleopen`) with identical timing.
  - `qa-report.json` gains a `transitions` check naming the path used. See ADR-0010, amendment 1.
- Storyboard review warns when a video mixes transition styles.

### Changed

- Captions are hidden while a transition plays.
- Transition overlaps are rounded to whole frames.

- The container sandbox now uses the full `node:22-bookworm` image (pinned by digest) instead of `-slim`. Real projects need system CA certificates and build tools: an Astro + Cloudflare `workerd` app failed in the slim image with "No CA certificates were loaded". Hardening is unchanged. See ADR-0008, amendment 1.
- Storyboards take the video title from a site name shared across page titles (e.g. "Leaderboard · Acme" → "Acme"). They use the home page's tagline as the promise and drop the site name from captions.
- On a workspace root, `analyze` suggests a web-app package first.

### Fixed

- A page whose `load` event never fires (a stuck image, a long poll) no longer fails the whole capture. The recorder waits for the HTML (30 s), gives `load` 10 s, then records the page as it is with a warning.

- **Security:** more secrets files are flagged as sensitive and left out of sandbox copies: Wrangler `.dev.vars` (and variants other than templates), direnv `.envrc`, `secrets.{json,yaml,toml,env,txt}`, Terraform `*.tfvars` and `*.tfstate`. Before this fix, `--isolation container` copied a project's `.dev.vars` into the (temporary, removed-after-run) container.

- The lockfile is recorded even when `package.json` has a `packageManager` field, so sandbox installs use `--frozen-lockfile`.
- Host mode runs `corepack pnpm`/`corepack yarn`, shown in the plan, when pnpm or yarn is reachable only through corepack. Previously the launch failed with "pnpm was not found on PATH".

### Added

- `--isolation container` for `plan`/`capture`: runs the project in a hardened Docker container. The project is copied in through a built-in tar writer that excludes sensitive files, `node_modules` and VCS data. The container runs as a non-root user with all capabilities dropped, `no-new-privileges`, a read-only root filesystem and memory/CPU/PID limits on a digest-pinned `node:22-bookworm-slim` image. Dependencies are installed inside it, and a loopback forwarder (IPv4/IPv6) exposes dev servers bound to `localhost`. The container is removed after the run.
- New plan steps `prepare-sandbox` and `install-dependencies`, and a top-level `isolation` field in execution plans.
- `doctor` reports Docker availability.
- `demopilot init [dir]` writes `demopilot.config.json` from the project analysis (no longer a planned stub).
- `demopilot.config.json`: script, port, routes, viewport, video, startup timeout and **interaction flows** (click, hover, type, press, wait, waitFor, scroll, goto, screenshot). Strictly validated. Security settings are rejected (command-line only). `--config <path>` and `--no-config` added.
- Route discovery: `--discover-routes [max]`, `--discover-depth <n>` and a config `discover` field. The new **exploration** stage crawls same-origin links breadth-first (logout/delete-like links and downloads are never followed) and writes `discovered-routes.json`. The discovered routes are then recorded.
- The example app ships a config with a flow that posts an update and ships a task.
- `demopilot compose [run]`: turns a capture run into edited videos. See ADR-0010 and `docs/composition.md`.
  - Output: `storyboard.json` (beat map), `video/demo-landscape.mp4` (1920×1080), `video/demo-vertical.mp4` (1080×1920), contact sheets and `qa-report.json`.
  - Editorial rules contributed by Curio Thread Studio: hook on frame 0, a purpose per beat, re-hooks, hard cuts by default, at most 3 transitions on reveals only, payoff in the last third, loop ending, vertical safe zone.
  - Captions and cards are rendered by headless Chromium (escaped text, JavaScript off, network blocked).
  - `--storyboard` re-renders an edited storyboard; `--features` uses AI feature names for captions.
- Captures now write `capture-timeline.json` (when each route and flow is on screen in `session.webm`). The `storyboard`, `composition` and `quality-validation` stages are implemented and shown as skipped in `capture` runs.
- `doctor` checks FFmpeg's required filters and encoder. CI installs FFmpeg and composes the smoke-test run.
- `demopilot features <dir> --provider anthropic|openai|gemini|ollama --model <id>`: AI feature identification → `features.json` (new `FeatureReport` schema).
  - Before anything is sent, it prints exactly what will go to which endpoint: an analysis summary and the README, both redacted and size-capped. Then it asks for approval (`--yes` for scripts).
  - New `ModelProvider` port in `core` and a `@demopilot/models` package that implements the four providers over `fetch`, without SDKs.
  - Untrusted project text is wrapped in nonce-tagged elements. Output is Zod-validated with one retry, then redacted.
  - Keys come from the user's environment only. https is enforced for keyed providers and redirects are refused.
  - See ADR-0009.
- Monorepo awareness: `analyze` on a workspace root lists its packages (from `pnpm-workspace.yaml` or `package.json` `workspaces`, with `*`, `**` and `!` patterns) with their frameworks and launch scripts. `--package <name|path>` on `analyze`, `plan` and `capture` targets one listed package. Its script runs in the package directory (on the host or inside the container), using the root's package manager and install. The plan's `run-script` step now records that directory in `cwd`.

## [0.1.0] — 2026-12-06 (not published to npm)

### Added

- `demopilot analyze`: static project analysis (framework, project type, package manager, scripts, launch candidates, config files, sensitive files) → `project-analysis.json`.
- `demopilot plan`: reviewable execution plan with exact argv, environment, risks and a sha256 plan id → `execution-plan.json`.
- `demopilot capture`: approval checkpoint, controlled launch (no shell, allowlisted env, timeouts, process-group termination), port-in-use guard, Playwright screenshots and video with external requests blocked, run manifest.
- `demopilot status` and `demopilot doctor`.
- `init` and `generate` registered as planned commands that exit with code 2.
- Structured logger with secret redaction, and a repository secret scan.
- Example app `examples/web-demo` (Pulseboard).
- Documentation, ADRs, threat model, CI.
