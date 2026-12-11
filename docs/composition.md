# Composition: from a capture to an edited video

```bash
pnpm demopilot capture examples/web-demo --yes   # records screenshots, session.webm and capture-timeline.json
pnpm demopilot compose                           # latest run → storyboard.json, video/demo-landscape.mp4, video/demo-vertical.mp4
```

Requires FFmpeg (`pnpm demopilot doctor` checks it) and Playwright's Chromium.

| Option                  | Meaning                                                                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `[run]`                 | Run directory or run id. Default: latest run in `--out`.                                                          |
| `--format`              | `landscape` (1920×1080), `vertical` (1080×1920) or `both` (default).                                              |
| `--storyboard <file>`   | Use an edited storyboard instead of generating one.                                                               |
| `--features <file>`     | `features.json` for captions and the promise. Default: `<out>/features.json` when it belongs to the same project. |
| `--transitions <style>` | Style of the earned transitions in a generated storyboard. Default `fade`. See [Transitions](#transitions).       |
| `--no-webgl`            | Render shader transitions with their FFmpeg fallback instead of WebGL.                                            |

## What you get

In the run directory:

- `storyboard.json`: the beat map. Edit it and re-run `compose --storyboard storyboard.json`.
- `video/demo-landscape.mp4`, `video/demo-vertical.mp4`: H.264 with narration as AAC (see [narration.md](narration.md)), or silent when no speech engine is available.
- `narration.json`, `audio/narration.wav`: the spoken lines, their timing and loudness.
- `video/contact-*.png`: 12 frames per video. Look at them before publishing.
- `qa-report.json`: automated checks and editorial warnings.

The run's `run-manifest.json` gains the `storyboard`, `composition` and `quality-validation` stages and the new artifacts.

## Phone recordings

For a vertical video of a mobile layout, capture with a portrait viewport and compose that run as vertical:

```bash
pnpm demopilot capture path/to/app --viewport 540x1170 --yes   # a wide phone: crisper than 390 px when scaled up
pnpm demopilot compose --format vertical
```

- **9:16:** the phone screen fills the content width, holds on the top of the page, then scrolls down. Set a clip's `focus` to `top`, `center` or `bottom` to hold on that part instead.
- **16:9:** the whole screen sits in a phone-shaped window.

Use a separate desktop capture for the landscape video.

Playwright records video at the CSS viewport size (a higher device scale factor does not add pixels), so a 540 px wide viewport is scaled about 1.85× in the vertical frame.

## The storyboard

Each beat has:

- `purpose`
- `durationMs`
- `caption` (≤ 90 characters; keep it under 60)
- `narration` (optional, ≤ 300 characters): spoken over the beat
- `transitionIn` (`cut`, `fade`, `zoomin`, `circleopen`, `dissolve`, `noise-dissolve`, `zoom-warp`, `lens`)
- a `visual`, one of:
  - `card`: a title card with a subtitle
  - `clip`: a span of the recording, optionally sped up (0.5–3×). `durationMs` must equal `(endMs - startMs) / speed`. For a recording taller than its box (a phone screen in a vertical video), `focus` picks what shows: `scroll` (default) holds on the top and then scrolls down; `top`, `center` or `bottom` holds on that part.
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
| One transition style per video                                        | warning     |
| Payoff in the last third, not in the final half-second                | warning     |
| End on a LOOP beat                                                    | warning     |
| Captions under 60 characters                                          | warning     |
| Total 10–90 s: do not pad, do not cram                                | warning     |

**Vertical safe zone:** captions sit between 12% and 26% of the height, and content between 28% and 72%. Nothing goes in the bottom quarter, where platform UI covers the video.

## Transitions

Hard cuts are the default. Generated storyboards use a transition only into reveals, the payoff and the end card, at most three times.

| Style                                      | Rendered with  | Fallback without WebGL |
| ------------------------------------------ | -------------- | ---------------------- |
| `fade`, `dissolve`, `zoomin`, `circleopen` | FFmpeg `xfade` | —                      |
| `noise-dissolve`                           | WebGL shader   | `xfade dissolve`       |
| `zoom-warp`                                | WebGL shader   | `xfade zoomin`         |
| `lens`                                     | WebGL shader   | `xfade circleopen`     |

The three shaders are originals from **Curio Thread Studio**, used with credit.

- **noise-dissolve:** a noise dissolve with a glowing edge.
- **zoom-warp:** pushes into the outgoing shot while the next one arrives from far away.
- **lens:** a _stylized_ gravitational-lens look. It is not a physical simulation.

How a shader transition is made:

1. The last frames of the outgoing beat and the first frames of the incoming one are extracted, so both shots keep moving.
2. Each pair is blended in headless Chromium with WebGL. Chromium uses its SwiftShader software renderer, so no GPU is needed and the output is the same on every machine.
3. The frames are encoded and spliced in place of the overlap. The video has exactly the same length as with `xfade`.

A transition lasts at most 0.4 s, rounded to whole frames. Captions are hidden while a transition plays.

If WebGL is unavailable or a shader fails, DemoPilot uses the `xfade` fallback. The `transitions` check in `qa-report.json` says which path was used. The shader page runs DemoPilot's own fixed script, with every network request refused. The only project data it receives is decoded video frames.

## Not implemented yet

- AI-written scripts. Narration, subtitles, music and transition sounds are implemented: see [narration.md](narration.md).
- Cursor highlights and zoom-to-click.
- Square (1:1) export and thumbnails.
- AI-written storyboards.

See [ROADMAP.md](../ROADMAP.md).
