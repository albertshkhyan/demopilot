# ADR-0006: Untrusted execution model

- Status: Accepted
- Date: 2026-12-06

## Context

DemoPilot must run projects in order to record them. Those projects and their content are untrusted. Real sandboxing (containers/VMs) is significant work and platform-dependent.

## Decision

v0.1 ships **consent and containment**, explicitly without claiming isolation:

1. Analysis and planning are static.
2. Execution only via `ExecutionPlan` → explicit approval → runner. The plan shows exact argv, script body, lifecycle hooks, env and risks. The `planId` (sha256 over canonical content) detects changes, and `--expect-plan-id` enforces it.
3. `spawn` without a shell. Argv restricted to `<pm> run <script>`.
4. Environment allowlist. Secrets are not inherited.
5. Process group, timeouts, SIGTERM→SIGKILL, exit hook.
6. Browser restricted to loopback by default.
7. All logs and app output redacted.

Every plan states in plain words that the process is **not sandboxed**.

Sandboxing (rootless container with read-only mount and egress policy) is the top Phase 2 item. It will be added as a different runner behind the same plan/approval model.

## Consequences

Users must only run trusted projects for now. This is stated in the README, SECURITY.md, the threat model and every plan.
