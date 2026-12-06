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

**What DemoPilot does NOT do (yet)**

- ❌ **No sandbox.** The launched script runs as your user, with full access to your files and network. **Only run projects you trust.**
- ❌ No CPU/memory limits on launched processes.
- ❌ No network restriction for the launched process (only for the browser).
- ❌ Redaction is pattern-based and best-effort. Screenshots and video are not redacted: if the app displays a secret, it will be recorded.
- ❌ If DemoPilot is killed with SIGKILL, the launched process group may survive. Stop it manually.
- ❌ Windows launching is unsupported.
