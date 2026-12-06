# Contributing to DemoPilot

Thanks for helping. DemoPilot is early, so focused, well-tested contributions matter more than large ones.

## Ground rules

- Be kind. This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).
- **Never present planned functionality as implemented**, in code, CLI output, or docs. A command or stage that does not work must say so.
- Security issues go through [SECURITY.md](SECURITY.md), never public issues.
- By contributing you agree your work is licensed under [Apache-2.0](LICENSE) (section 5 of the licence).

## Setup

```bash
corepack enable
pnpm install
pnpm build
pnpm browsers:install   # optional: enables browser tests and `capture`
```

## Workflow

1. Open or pick an issue. For anything non-trivial, describe the approach first.
2. Branch from `main`: `feat/…`, `fix/…`, `docs/…`.
3. Make the change **with tests**.
4. Run `pnpm check` (lint, format, type-check, build, tests, secret scan). It must pass.
5. Update docs: README feature table, ROADMAP.md statuses, CHANGELOG.md `[Unreleased]`, and an ADR for any architectural decision.
6. Open a PR using the template. Keep PRs small and single-purpose.

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`). They feed the changelog.

## Code standards

- Strict TypeScript. No `any`, no non-null assertions to silence the compiler, no `@ts-ignore`.
- Data crossing package boundaries or written to disk must have a Zod schema in `@demopilot/contracts`.
- Expected failures throw `DemoPilotError` with a stable code.
- Log through `@demopilot/logger`, never `console` (ESLint enforces this).
- No new runtime dependency without justification in the PR (licence, maintenance, size, alternatives). Pin exact versions.
- Code that executes anything from an analyzed project must go through the execution plan and approval. No exceptions.

## Tests

- Unit tests live next to the code (`*.test.ts`). End-to-end tests live in `tests/e2e`.
- Tests must not touch the network beyond localhost, and must not depend on the developer's machine state.
- Browser tests skip automatically when Chromium is missing. CI always installs it, so they always run there.
- Use unique ports per test that launches a server, and always clean up processes.

## Adding a framework detector

1. Add a detector to `packages/project-analyzer/src/detectors.ts` (use `byDependency` when possible).
2. Add a test in `analyze.test.ts` with a minimal fixture.
3. Add the framework to the README table if user-visible.
