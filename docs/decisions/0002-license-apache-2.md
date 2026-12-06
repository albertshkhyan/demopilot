# ADR-0002: License — Apache-2.0

- Status: Accepted
- Date: 2026-12-06

## Context

DemoPilot should be easy for individuals and companies to adopt and contribute to. The two common permissive options are MIT and Apache-2.0.

| Criterion                                   | MIT        | Apache-2.0                                                                     |
| ------------------------------------------- | ---------- | ------------------------------------------------------------------------------ |
| Permissive, commercial use                  | Yes        | Yes                                                                            |
| Length / simplicity                         | Very short | Long                                                                           |
| **Explicit patent grant** from contributors | No         | **Yes** (§3), with patent-retaliation clause                                   |
| Contribution licensing defined              | Implicit   | **Explicit** (§5: contributions are under the licence unless stated otherwise) |
| Trademark                                   | Silent     | Explicitly not granted (§6), which protects the project name                   |
| Change notices                              | No         | Modified files must carry notices                                              |
| GPLv2 compatibility                         | Yes        | No (GPLv3 yes)                                                                 |

## Decision

**Apache-2.0.** DemoPilot is AI/automation tooling likely to attract corporate users and contributors. The patent grant and explicit contribution terms reduce legal risk for everyone without needing a CLA. The trademark clause helps keep "DemoPilot" from being used to brand forks. Our runtime dependencies (MIT/Apache-2.0) are compatible.

## Consequences

- Contributors license their contributions under Apache-2.0 (stated in CONTRIBUTING.md).
- GPLv2-only code cannot be incorporated.
- Dependencies with non-OSI licences (e.g. Remotion) cannot be mandatory (ADR-0005).
