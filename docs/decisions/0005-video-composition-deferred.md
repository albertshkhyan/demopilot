# ADR-0005: Video composition — FFmpeg baseline, Remotion optional

- Status: Accepted
- Date: 2026-12-06

## Context

Phase 5 needs programmatic video composition. Remotion is excellent for React-based video, but it uses the **Remotion License**: free for individuals, non-profits and for-profit organisations with up to 3 employees, and a paid company licence above that. It is not OSI-approved.

## Decision

- No composition code in v0.1.
- The baseline composition path will use **FFmpeg as an external binary** (not linked), keeping DemoPilot's Apache-2.0 licence clean.
- Remotion may be offered later as an **optional** composition adapter, installed by the user, with its licence terms clearly displayed. It will never be a mandatory dependency.

## Consequences

Users in larger companies can use DemoPilot without buying a third-party licence. The FFmpeg path will need more effort for rich motion graphics.
