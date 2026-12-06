# Technology evaluation — December 2026

Verified on 2026-12-06 against the npm registry and upstream repositories. Versions are pinned exactly in `package.json` files. Re-verify before upgrading.

| Technology                 | Version evaluated     | Licence                             | Decision         | Notes                                                                                                                                                                        |
| -------------------------- | --------------------- | ----------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js                    | 22.13+ (tested 22.23) | MIT                                 | ✅ Adopt         | ESLint 10, Vitest 5 and Zod 4 require ≥ 22.12/22.13. CI tests 22 and 24.                                                                                                     |
| pnpm                       | 12.26.0               | MIT                                 | ✅ Adopt         | Workspaces, strict node_modules, blocks dependency build scripts by default. Pinned via `packageManager` (corepack).                                                         |
| TypeScript                 | 6.0.3                 | Apache-2.0                          | ✅ Adopt         | **Not 7.x**: typescript-eslint 8.74 supports `<6.1.0`. TS 6 defaults `types: []`, so we set `types: ["node"]`.                                                               |
| typescript-eslint / ESLint | 8.74.0 / 10.16.0      | MIT                                 | ✅ Adopt         | Flat config with type-aware rules.                                                                                                                                           |
| Prettier                   | 3.10.2                | MIT                                 | ✅ Adopt         |                                                                                                                                                                              |
| Vitest                     | 5.1.2                 | MIT                                 | ✅ Adopt         | Runs TS sources directly via aliases.                                                                                                                                        |
| Zod                        | 4.6.7                 | MIT                                 | ✅ Adopt         | Runtime validation for all persisted artifacts.                                                                                                                              |
| commander                  | 15.1.0                | MIT                                 | ✅ Adopt         | Zero-dependency CLI parsing with subcommands and help. `node:util.parseArgs` lacks subcommand help.                                                                          |
| Playwright                 | 1.65.2                | Apache-2.0                          | ✅ Adopt         | Chromium automation, built-in video recording, request routing (used to block external hosts).                                                                               |
| Turborepo                  | 2.11.14               | MIT                                 | ⏸ Defer          | Unneeded for six packages. `tsc -b` handles build order (ADR-0003).                                                                                                          |
| tsup / bundlers            | 9.0.0                 | MIT                                 | ⏸ Defer          | Plain `tsc` output suffices until npm publishing.                                                                                                                            |
| FFmpeg                     | system binary         | LGPL/GPL (build-dependent)          | 🗓 Phase 5        | Invoke as an external binary (no linking). `doctor` reports presence.                                                                                                        |
| Remotion                   | 4.0.548               | Remotion License (source-available) | ⚠️ Optional only | Free for individuals and orgs ≤ 3 employees; company licence required above that. Not OSI-approved, so it cannot be a mandatory dependency of an Apache-2.0 tool (ADR-0005). |
| Maestro                    | —                     | Apache-2.0                          | 🗓 Phase 6        | To be re-evaluated against platform-native tools when mobile work starts.                                                                                                    |
| Next.js / React (Studio)   | —                     | MIT                                 | 🗓 Phase 8        | Not installed. No dashboard yet.                                                                                                                                             |

## Method

- `npm view <pkg> version license engines peerDependencies` for every candidate.
- Peer compatibility checked explicitly (this is how the TS 7 / typescript-eslint conflict was found).
- Licence texts read for non-standard licences (Remotion).
- GitHub Actions pinned to commit SHAs of the latest releases (checkout v7.0.1, setup-node v7.2.0, pnpm/action-setup v6.1.1, upload-artifact v7.0.2).
