# ADR-0007: Versioning and releases

- Status: Accepted
- Date: 2026-12-06

## Decision

- **Semantic Versioning.** During `0.x`, minor versions may break compatibility, and breaking changes are listed in CHANGELOG.md. `1.0.0` will be declared when the CLI and artifact schemas are stable.
- All workspace packages share one version (they are private and released together).
- Artifact schemas carry an independent integer `schemaVersion`. It is incremented on any breaking schema change.
- CHANGELOG.md follows Keep a Changelog. Commits follow Conventional Commits.
- Releases are git tags `vX.Y.Z` with GitHub Releases. npm publishing will be decided before the first public release (the `demopilot` name was unclaimed on npm on 2026-12-06).
