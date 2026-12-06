# Threat model

DemoPilot's core job is to **run software it did not write** and record it. This document lists what we defend against, how, and the gaps that remain.

## Assets

1. The user's machine: files, credentials (`~/.ssh`, cloud CLIs, browser profiles), network position.
2. Secrets in the user's environment (API keys, tokens).
3. Secrets inside the analyzed project (`.env`, keys).
4. Published output: recordings, logs and reports that may be shared publicly.
5. Future: AI provider keys and the agent's decision-making.

## Adversaries

- **Malicious repository**: crafted `package.json` scripts, lifecycle hooks, symlinks, huge files, or text aimed at prompt injection.
- **Malicious running app**: a page that tries to exfiltrate data through the browser, or prints content meant to manipulate logs or the agent.
- **Accidental exposure**: an honest project whose UI or logs display secrets.

## Controls (implemented in v0.1)

| Threat                                                   | Control                                                                                                                                                                                  | Where                                               |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Code runs without the user's consent                     | Static analysis only. Explicit approval of a displayed plan. Non-TTY requires `--yes`.                                                                                                   | `core/capture-run.ts`, CLI                          |
| Plan swapped after review                                | sha256 `planId` over canonical plan content. `--expect-plan-id` enforcement.                                                                                                             | `core/plan.ts`                                      |
| Shell injection via script names/args                    | `spawn` with `shell:false`. Argv fixed to `<pm> run <script>`. Script names validated.                                                                                                   | `core/process.ts`, `core/plan.ts`                   |
| Secrets leaking into the launched app                    | Environment allowlist (PATH, HOME, locale, …). Everything else withheld.                                                                                                                 | `core/env.ts`                                       |
| Runaway or orphaned processes                            | Own process group. Startup/capture timeouts. SIGTERM→SIGKILL. Exit hook.                                                                                                                 | `core/process.ts`                                   |
| Recording a different app on a busy port                 | Refuse if the port is already in use. Refuse a `--port` that conflicts with the script.                                                                                                  | `core/capture-run.ts`, `core/plan.ts`               |
| Browser exfiltration / tracking                          | Non-loopback requests aborted by default. Service workers blocked. Downloads refused.                                                                                                    | `recorder/`                                         |
| Symlink / oversized file tricks during analysis          | `lstat`, no symlink following, 1 MiB read limit, bounded directory walk.                                                                                                                 | `project-analyzer/fs-utils.ts`                      |
| Reading project secrets                                  | Sensitive files detected by name only. Contents never read.                                                                                                                              | `project-analyzer/sensitive.ts`                     |
| Secrets in logs/app output                               | Pattern-based redaction of all log records and app output. Home directory masked.                                                                                                        | `logger/redact.ts`                                  |
| Untrusted code reading/modifying host files (opt-in)     | `--isolation container`: project copied, not mounted. Read-only root fs. Writable volume only inside the container.                                                                      | `core/sandbox/`, `core/launcher.ts`                 |
| Project secrets reaching the code (opt-in)               | Sensitive files, `.git` and `node_modules` excluded from the copy. No host env in the container.                                                                                         | `core/sandbox/tar.ts`                               |
| Privilege escalation / resource exhaustion (opt-in)      | Non-root uid 1000, `--cap-drop ALL`, `no-new-privileges`, memory/CPU/PID limits, digest-pinned image                                                                                     | `core/sandbox/docker.ts`                            |
| Malicious project config weakening security              | `demopilot.config.json` cannot set isolation, network or env (rejected by name). Strict schema. No arbitrary-JS action. Symlinks and >256 KiB refused.                                   | `core/config.ts`, `contracts`                       |
| Running on the wrong directory                           | Refuses `/` and the home directory.                                                                                                                                                      | `core/capture-run.ts`                               |
| Monorepo `--package` pointing outside the project        | Only packages listed by the workspace globs are accepted (no `..`, symlinks not followed). `cwd` is schema-checked, and resolved with `realpath` at launch.                              | `project-analyzer/workspace.ts`, `core/launcher.ts` |
| Project text steering an AI model                        | Untrusted text only inside nonce-tagged `<untrusted-…>` elements, never in the system prompt. No tools. Zod-validated output.                                                            | `core/ai/model.ts`, `core/features.ts`              |
| Secrets or API keys reaching an AI provider or output    | Inputs redacted and size-capped. Consent shows exactly what is sent. Keys from the user's env only, https enforced, redirects refused, error bodies and outputs redacted.                | `core/features.ts`, `models/`                       |
| Project text in video overlays executing as markup       | Text is HTML-escaped. Overlay pages run with JavaScript disabled and every request refused.                                                                                              | `video/overlays.ts`                                 |
| Project text reaching a speech engine as options or code | Engines run with argv arrays (no shell) and a minimal environment. Text is passed in files. The Kokoro helper runs with `python -I` and only speaks the text. No network.                | `video/narration.ts`, `video/python/kokoro_tts.py`  |
| Project text breaking or injecting into subtitle files   | Cue text has `<`/`>` removed and `-->` replaced; one cue per spoken line.                                                                                                                | `video/soundtrack.ts`                               |
| A user's `--music` file                                  | Read only by FFmpeg as audio input; it must be an existing file; its licence is the user's responsibility (documented).                                                                  | `cli.ts`, `video/soundtrack.ts`                     |
| Project content reaching the shader page's JavaScript    | The page runs only DemoPilot's fixed code, loads no URL and refuses every request. Its only project-derived input is decoded video frames passed as image data, never as markup or code. | `video/shaders.ts`                                  |
| Edited storyboard pointing outside the run               | Paths are schema-checked relative paths and must `realpath` to a file inside the run directory. FFmpeg gets argv only.                                                                   | `video/compose.ts`, `contracts`                     |
| Secrets committed to this repository                     | `pnpm scan:secrets` in CI. `.gitignore` for env files and outputs.                                                                                                                       | `scripts/scan-secrets.mjs`                          |

## Known gaps (not yet mitigated)

1. **Host mode (the default) has no sandbox.** The approved script runs as the user. Use `--isolation container` for untrusted projects. Making the container the default is under consideration once it is proven on more projects.
2. **No resource limits in host mode.** In container mode there is no disk quota beyond Docker's own storage.
3. **Network egress is unrestricted** in both modes. In the container this is needed for dependency installs. _Planned:_ an install-only network phase followed by an egress-blocked run phase, which needs a different way to expose the app port (published ports do not work on `--internal` networks).
4. **Container escapes.** Docker shares the host kernel. Rootless Docker/Podman or gVisor would strengthen this.
5. **Pixels are not redacted.** Anything the app renders is recorded.
6. **Redaction is heuristic.** Unknown secret formats pass through.
7. **SIGKILL of DemoPilot** can orphan the launched process group (host) or container. Containers carry the label `dev.demopilot.run` for manual cleanup: `docker rm -f -v $(docker ps -aq --filter label=dev.demopilot.run)`.
8. **Package-manager behaviour**: `npm run` runs `pre<script>`/`post<script>` hooks. The plan lists them as risks, and they are covered by the plan id. Other package-manager features (e.g. `.npmrc` settings, Yarn plugins) can still change what runs and are not analyzed.
9. **Prompt injection** (`demopilot features`) is reduced structurally, not prevented. A README can still bias what a model writes. The output is data only (no tools, strict schema, routes must be plain paths), it is redacted, and it is labelled "AI-generated, review before use". Tool calling does not exist yet. See [ADR-0009](../decisions/0009-model-provider-interface.md).
10. **Data sent to AI providers** leaves the machine unless Ollama runs locally. Only the analysis summary and README are sent, after redaction and the user's approval. The provider's own retention policy applies.
11. **Live AI API compatibility** is tested only against local wire-format fakes in CI.

## Rules for contributors

Any change touching execution, environment, the browser context, redaction or approval must update this document and include tests demonstrating the control.
