# ADR-0010: Composition pipeline — deterministic storyboard, FFmpeg render, Chromium-drawn text

- Status: Accepted
- Date: 2026-12-07
- Builds on: ADR-0005

## Context

A capture produces screenshots and one browser recording. Users need an edited video that can be published. Phase 5 starts here; narration (Phase 4) does not exist yet.

## Decision

- **Storyboard first.** `demopilot compose` builds `storyboard.json`, a beat map, from the run's `capture-timeline.json` (when each route and flow was on screen in the recording). It also uses `features.json` when present. The storyboard is the human checkpoint: edit it and pass it back with `--storyboard`.
- **Editorial rules as code.** The storyboard builder and `reviewStoryboard` encode the short-form playbook contributed by **Curio Thread Studio**:
  - Every beat has a purpose (HOOK, SETUP, REHOOK, REVEAL, PAYOFF, LOOP).
  - Frame 0 states the hook.
  - A new hook roughly every 5–8 s.
  - Hard cuts by default, and at most three transitions, used only on reveals.
  - The payoff lands in the last third, and the video ends on a loop.
  - Vertical safe zone: text between 12% and 72% of the height, nothing in the bottom quarter.

  Violations of the hard rules stop composition. Pacing problems are reported as warnings.

- **No AI in this stage.** The storyboard is deterministic, so the same run gives the same video. AI-generated storyboards are a later, optional step.
- **FFmpeg as an external binary** (ADR-0005). Each beat is rendered to a normalised clip (30 fps, yuv420p, SAR 1, H.264). Clips are joined with `concat` (cuts) or `xfade` (earned transitions), pinning the time base after each join.
- **Text drawn by Chromium, not FFmpeg.** Common FFmpeg builds (including Homebrew's) ship without `drawtext`/libass. Cards, captions and the branded frame are rendered as PNGs by headless Chromium, which DemoPilot already requires. Fonts are consistent and nothing else is installed.

  Project text in these overlays is HTML-escaped, the page runs with JavaScript disabled, and every network request is refused.

- **Formats.** 1920×1080 and 1080×1920. Recorded content covers a rounded window inside a branded frame. When it overflows the window (16:9 content in a vertical video), it pans with an eased move, so UI text stays readable.
- **QA.** `ffprobe` checks resolution, duration (±250 ms of the storyboard) and that there is no stray audio. A contact sheet is written per format for human review. Results go to `qa-report.json`.
- **Confinement.** Every input a storyboard names must resolve (`realpath`) to a file inside the run directory.

## Consequences

- `compose` needs FFmpeg (filters `xfade`, `zoompan`, `overlay`, `gblur`, `tile`, `concat`; encoder `libx264`). `doctor` checks this, and CI installs it and requires the tests to run.
- Videos are silent until narration exists. The QA report says so.
- Shader transitions were a follow-up; see amendment 1.

## Amendment 1 (2026-12-07): shader transitions

- **New transition styles.** `noise-dissolve`, `zoom-warp` and `lens` are added to `TransitionSchema`. They are Curio Thread Studio's original GLSL shaders, used with permission and credited in the README.
- **WebGL rendering.** They render in headless Chromium with WebGL, forced onto SwiftShader (`--use-angle=swiftshader`). That needs no GPU, so CI and laptops get the same frames.
  - Each transition blends the overlapping frames of both beats, so both shots keep moving.
  - The result is encoded as a short clip and spliced in place of the overlap with `trim` + `concat`. Timing is identical to `xfade`.
- **Fallback.** When WebGL is unavailable, turned off (`--no-webgl`) or a shader fails, each style falls back to an `xfade` transition (`dissolve`, `zoomin`, `circleopen`). Composition never fails because of a shader. `qa-report.json` records which path was used.
- **JavaScript in the shader page.** Unlike the overlay pages, the shader page needs JavaScript. It runs only DemoPilot's fixed code. The page loads no URL, every network request is refused, and the only project-derived input is decoded video frames passed as image data. Rule 4 of AGENTS.md is unaffected: the overlay pages keep JavaScript disabled.
- **Overlaps and captions.**
  - Overlaps are rounded to whole frames.
  - Captions are hidden while any transition plays, following the studio rule "no text inside a transition".
- **Default unchanged.** `fade` stays the default style. `--transitions <style>` picks a style for generated storyboards. A storyboard that mixes styles gets a warning: one style per video.
