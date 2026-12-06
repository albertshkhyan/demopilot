# Pulseboard (DemoPilot web demo)

A tiny, dependency-free web app used as a **controlled, trusted target** for DemoPilot's
capture pipeline. Pulseboard is fictional.

- `/` — landing page
- `/app` — interactive team board (in-memory state, no network calls)

Run it on its own:

```bash
node server.mjs --port 4173
```

Capture it with DemoPilot (from the repository root, after `pnpm build`):

```bash
pnpm demopilot capture examples/web-demo --route / --route /app
```

The server binds to `127.0.0.1` only and serves files from `public/` with path-traversal
protection.
