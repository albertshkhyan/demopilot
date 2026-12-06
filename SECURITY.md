# Security Policy

## Reporting a vulnerability

**Please do not open public issues for security problems.**

Report privately through GitHub's **[private vulnerability reporting](https://github.com/albertshkhyan/demopilot/security/advisories/new)** (repository → _Security_ → _Report a vulnerability_). Include steps to reproduce, impact, and affected version/commit.

We aim to acknowledge reports within 5 business days. This is a volunteer project without a formal SLA. Fixes are released as soon as practical and credited unless you prefer otherwise.

## Supported versions

| Version | Supported                        |
| ------- | -------------------------------- |
| 0.x     | Latest `main` only (pre-release) |

## Security model (summary)

DemoPilot **executes code from the projects it analyzes**. Read the full [threat model](docs/security/threat-model.md). In short:

**What DemoPilot does today**

- Analysis and planning are static: no project code runs.
- Nothing executes without explicit approval of a displayed plan. The plan id (sha256) changes if anything executable changes, and `--expect-plan-id` enforces it in automation.
- Launch uses `spawn` without a shell, with argv limited to `<package-manager> run <script>`.
- The child gets only allowlisted environment variables. Secrets in your shell environment are not passed.
- Startup and capture timeouts. The whole process group is terminated (SIGTERM → SIGKILL) and an exit hook kills it if DemoPilot exits.
- The recorder's browser blocks non-loopback requests by default, blocks service workers and refuses downloads.
- Logs and app output are redacted for known credential formats, and the home directory is masked.
- Sensitive files (`.env`, keys, …) are detected by name and never read.

- **Opt-in container sandbox** (`--isolation container`, Docker): the project is copied in (no bind mounts), with sensitive files, `node_modules` and VCS data excluded. It runs as a non-root user (uid 1000) with all capabilities dropped, `no-new-privileges`, a read-only root filesystem, memory/CPU/PID limits, and no host environment variables, on a digest-pinned image. The container and its volume are removed after the run. These properties are verified by an integration test that runs inside the container in CI.

**What DemoPilot does NOT do (yet)**

- ❌ **No isolation by default.** Without `--isolation container`, the launched script runs as your user, with full access to your files and network. **Only run trusted projects on the host.**
- ❌ No network egress restriction, either on the host or in the container. Sandboxed code can reach the internet and your local network.
- ❌ No CPU/memory limits in host mode.
- ❌ The container sandbox is only as strong as Docker and your kernel. It is not a defence against container-escape exploits.
- ❌ Redaction is pattern-based and best-effort. Screenshots and video are not redacted: if the app displays a secret, it will be recorded.
- ❌ If DemoPilot is killed with SIGKILL, the launched process group may survive. Stop it manually.
- ❌ Windows launching is unsupported.
