# Configuration: `demopilot.config.json`

An optional file in the **analyzed project's root** that describes _what_ to record. Create one with:

```bash
pnpm demopilot init path/to/project
```

In a monorepo the file is read from the directory you pass (the workspace root), also when you use `--package`.

Command-line options always override the file. `--config <path>` uses another file, and `--no-config` ignores it.

## Security rule

The analyzed project is **untrusted**, and so is its config file. The file therefore **cannot** contain security settings. `isolation`, `allowExternalRequests`, `sandbox`, `sandboxLimits`, `network` and `env` are rejected with an error and can only be set on the command line. Unknown keys are errors too, so a typo never silently does nothing. Symlinked config files and files over 256 KiB are refused.

Everything the file contributes (script, port, routes, flows) appears in the execution plan you approve, and changes the plan id.

## Fields

| Field                   | Type                                          | Default               |
| ----------------------- | --------------------------------------------- | --------------------- |
| `script`                | package.json script name                      | best launch candidate |
| `port`                  | 1–65535                                       | inferred              |
| `routes`                | paths starting with `/` (≤ 50)                | `["/"]`               |
| `viewport`              | `{ "width", "height" }`                       | 1280×720              |
| `video`                 | boolean                                       | `true`                |
| `startupTimeoutSeconds` | number                                        | 60                    |
| `flows`                 | interaction flows (≤ 20)                      | `[]`                  |
| `discover`              | `{ \"maxRoutes\": 1–100, \"maxDepth\": 1–5 }` | off                   |

## Route discovery

With `discover` (or `--discover-routes [max]` / `--discover-depth <n>`), DemoPilot crawls the running app before recording. It starts from `routes` and follows `<a href>` links breadth-first, then records the routes it finds after the configured ones. Rules:

- same origin only (other hosts, `mailto:` etc. are skipped)
- links whose path looks state-changing (`logout`, `sign-out`, `delete`, `destroy`, `remove`, `unsubscribe`, `reset`) are **never** followed
- file downloads (`.pdf`, `.zip`, images, …) are skipped
- fragments are ignored and query strings are kept
- the crawl uses a separate browser context (no video) with the same network policy

Results, including skipped links and reasons, are saved to `discovered-routes.json` in the run directory.

## Interaction flows

A flow starts on `route` and runs `steps` in order, after all routes have been captured. Selectors are [Playwright selectors](https://playwright.dev/docs/locators) (`#id`, CSS, `text=…`, `role=button[name="Save"]`). Each action times out after 10 s. A failure stops the run with the flow name and step number.

| Action       | Fields                                 | Notes                                                 |
| ------------ | -------------------------------------- | ----------------------------------------------------- |
| `click`      | `selector`                             | first match                                           |
| `hover`      | `selector`                             |                                                       |
| `type`       | `selector`, `text`, `delayMs?` (0–500) | typed key by key so it shows in video (default 45 ms) |
| `press`      | `key` (e.g. `Enter`)                   |                                                       |
| `wait`       | `ms` (≤ 30000)                         |                                                       |
| `waitFor`    | `selector`                             | waits until visible                                   |
| `scroll`     | `y` (pixels, may be negative)          |                                                       |
| `goto`       | `route`                                | same-origin path only                                 |
| `screenshot` | `name` (`a-z0-9-`)                     | saved as `NN-<flow>-<name>.png`                       |

There is deliberately no action for running arbitrary JavaScript.

## Example

[`examples/web-demo/demopilot.config.json`](../examples/web-demo/demopilot.config.json) posts an update on the Pulseboard board and moves a task to "Shipped".
