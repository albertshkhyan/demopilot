# Composition: from a capture to an edited video

```bash
pnpm demopilot capture examples/web-demo --yes   # records screenshots, session.webm and capture-timeline.json
pnpm demopilot compose                           # latest run → storyboard.json, video/demo-landscape.mp4, video/demo-vertical.mp4
```

Requires FFmpeg (`pnpm demopilot doctor` checks it) and Playwright's Chromium.

| Option                | Meaning                                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `[run]`               | Run directory or run id. Default: latest run in `--out`.                                                          |
| `--format`            | `landscape` (1920×1080), `vertical` (1080×1920) or `both` (default).                                              |
| `--storyboard <file>` | Use an edited storyboard instead of generating one.                                                               |
| `--features <file>`   | `features.json` for captions and the promise. Default: `<out>/features.json` when it belongs to the same project. |

## What you get

In the run directory:

- `storyboard.json`: the beat map. Edit it and re-run `compose --storyboard storyboard.json`.
- `video/demo-landscape.mp4`, `video/demo-vertical.mp4`: silent H.264 (narration is not implemented yet).
- `video/contact-*.png`: 12 frames per video. Look at them before publishing.
- `qa-report.json`: automated checks and editorial warnings.

The run's `run-manifest.json` gains the `storyboard`, `composition` and `quality-validation` stages and the new artifacts.

## The storyboard

Each beat has:

- `purpose`
- `durationMs`
- `caption` (≤ 90 characters; keep it under 60)
- `transitionIn` (`cut`, `fade`, `zoomin`, `circleopen`, `dissolve`)
- a `visual`, one of:
  - `card`: a title card with a subtitle
  - `clip`: a span of the recording, optionally sped up (0.5–3×). `durationMs` must equal `(endMs - startMs) / speed`.
  - `still`: a screenshot from the run, with a slow push-in

The generated storyboard is: **HOOK** card (name and promise) → **SETUP** (first route) → **REHOOK** (further routes) → **REVEAL** (flows) → **PAYOFF** (the last flow) → **LOOP** end card.

- Long spans are sped up (at most 2.5×) and keep their end, which is where results appear.
- Spans under 2 s become stills.
- Captions come from `features.json` (a feature whose suggested routes match), the flow name, or the page title.

## Editorial rules

Contributed by **Curio Thread Studio** from its short-form video playbook. These are working heuristics, not platform facts.

| Rule                                                                  | Enforced as |
| --------------------------------------------------------------------- | ----------- |
| First beat is the HOOK, with text on frame 0                          | error       |
| Transitions only on REVEAL / PAYOFF / LOOP beats; hard cuts otherwise | error       |
| Clip durations match their span and speed                             | error       |
| Promise clear within ~2 s (hook ≤ 3 s)                                | warning     |
| A new hook, reveal or twist at least every 8 s                        | warning     |
| A still or card is held ≤ 3.5 s (change the picture every 2–3 s)      | warning     |
| At most 3 transitions                                                 | warning     |
| Payoff in the last third, not in the final half-second                | warning     |
| End on a LOOP beat                                                    | warning     |
| Captions under 60 characters                                          | warning     |
| Total 10–90 s: do not pad, do not cram                                | warning     |

**Vertical safe zone:** captions sit between 12% and 26% of the height, and content between 28% and 72%. Nothing goes in the bottom quarter, where platform UI covers the video.

## Not implemented yet

- Narration and music: videos are silent.
- Shader transitions.
- Cursor highlights and zoom-to-click.
- Square (1:1) export and thumbnails.
- AI-written storyboards.

See [ROADMAP.md](../ROADMAP.md).
