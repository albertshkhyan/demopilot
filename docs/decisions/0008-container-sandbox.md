# ADR-0008: Opt-in Docker container sandbox

- Status: Accepted
- Date: 2026-12-07
- Extends: ADR-0006

## Context

ADR-0006 shipped consent and containment without isolation. Running untrusted repositories requires an actual boundary for files, secrets, privileges and resources.

## Decision

Add `--isolation container` (Docker), keeping `host` as the default for now.

- **Copy, don't mount.** The project is streamed into the container as a tar that DemoPilot builds itself. This applies exclusions (sensitive files by name, `node_modules`, VCS, caches), keeps only symlinks that stay inside the project, sets ownership to uid/gid 1000, and adds no host extended attributes. macOS `tar` adds xattrs that `docker cp` rejects, which is why we write our own. Host `node_modules` are excluded anyway because their native binaries do not match Linux.
- **Hardening:** `--read-only` root fs, tmpfs `/tmp`, anonymous volume for `/home/node`, `--user 1000:1000`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--memory` (no swap), `--cpus`, `--pids-limit`, ports published on `127.0.0.1` only.
- **Image:** `node:22-bookworm-slim` pinned by its multi-arch index digest (replaced by the full `node:22-bookworm` in amendment 1). pnpm/yarn via corepack. Bun is unsupported in the sandbox for now.
- **Environment:** only the plan's variables reach the container. The docker CLI gets the user's `DOCKER_*` settings, which never reach the container.
- **Dependencies** are installed inside the sandbox, with network access, as an explicit plan step with a timeout.
- **Reachability:** a small in-container TCP forwarder (`0.0.0.0:47123` → `127.0.0.1`/`::1`) lets dev servers that bind only to localhost (e.g. Vite on `::1`) be reached through the published port, without changing the project's scripts.
- **Lifecycle:** one container per run, labelled `dev.demopilot.run=<runId>`, removed with its volume (`docker rm -f -v`) on success, failure, abort and process exit.
- **Verification:** an integration test probes from inside the container (no `.env`/key files, no host env, uid 1000, `CapEff` 0, read-only root, pids limit, no host write) and checks for leftover containers. CI requires it to run.

## Consequences

- Strong file/secret isolation for opt-in users. Docker is required only for this mode.
- Egress is **not** restricted yet (see threat model). Install needs the network, and published ports do not work on internal networks.
- Slower runs: image pull on first use, dependency install every run (no cache yet).
- The default stays `host` until the sandbox is proven on more real projects. Changing the default will be a separate decision.

## Amendment 1 (2026-12-07): full `node:22-bookworm` image

Recording a real Astro + Cloudflare project failed in the sandbox. Its dev server starts the `workerd` runtime, which loads the system CA store, and `node:22-bookworm-slim` has none ("No CA certificates were loaded from the system"). Node and pnpm worked only because Node bundles its own CA list. The slim image also lacks git, python3, make and g++, which git dependencies and native modules need.

The default image is now `node:22-bookworm`, pinned by its multi-arch index digest.

- **Cost:** a larger first pull (about 400 MB compressed instead of about 75 MB).
- **Tooling:** more tools inside the container (git, curl, compilers).
- **Unchanged:** every hardening control (non-root, no capabilities, read-only root, limits, no host mounts or env). The extra tools run under the same restrictions.
