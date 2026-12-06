# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/) (see [ADR-0007](docs/decisions/0007-versioning-and-releases.md)).

## [Unreleased]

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
