# ADR-0003: Monorepo tooling — pnpm + tsc project references, no Turborepo yet

- Status: Accepted
- Date: 2026-12-06

## Context

The project has several packages with a strict dependency order. Options: npm/yarn/pnpm workspaces, with or without Turborepo/Nx, with or without a bundler.

## Decision

- **pnpm workspaces** (pinned through `packageManager` and corepack): strict dependency isolation, and dependency build scripts blocked by default, which matters for a security-sensitive tool.
- **TypeScript project references** (`tsc -b tsconfig.build.json`) for builds. Plain `tsc` output, no bundler.
- **No Turborepo yet.** With six packages, `tsc -b` already builds incrementally in dependency order, and Vitest runs from sources. Turborepo would add configuration and a cache layer without measurable benefit. We revisit when CI time or package count makes it worthwhile.
- **TypeScript 6.0**, not 7.x, because typescript-eslint does not support TS ≥ 6.1 yet.
- Examples are **outside** the workspace so they behave like foreign projects.

## Consequences

Simple, transparent tooling. Adding Turborepo later is additive.
