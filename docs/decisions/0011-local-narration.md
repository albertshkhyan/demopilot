# ADR-0011: Local narration — storyboard lines, local speech engines, fitted timing, −14 LUFS

- Status: Accepted
- Date: 2026-12-07
- Builds on: ADR-0005, ADR-0010

## Context

Composed videos were silent. A demo video needs a voice, and the roadmap requires a local text-to-speech option. Narration text is derived from project content (page titles, package description, AI feature names), which is untrusted data.

## Decision

- **Script from the storyboard.** Each beat has an optional `narration` line in `storyboard.json`.
  - The generated line is the beat's caption as a sentence.
  - The hook speaks the promise only when it has at most 10 words, so it lands within about 3 seconds. Otherwise it speaks the product name.
  - The end card says "That's <name>." when a real name is known.
  - Users edit lines in `storyboard.json`. AI-written scripts are a later, optional step.
- **Local engines only.** The engines, in order of preference:
  - **Kokoro** (82M, Apache-2.0 weights) through `kokoro-onnx`, in a Python environment the user sets up (`docs/narration.md`).
  - macOS `say`.
  - `espeak-ng`.

  `--voice-engine` picks one explicitly. When none is available, the video stays silent and the reason is reported: the run does not fail. Nothing is sent over the network, and no Python or model is bundled.

- **Running engines safely.** Engines are DemoPilot's own tools, not project code.
  - They run with an argv array, never a shell, and a minimal environment (`PATH`, `HOME`, `TMPDIR`, `LANG`).
  - Text reaches them through files, never as command-line options.
  - The Kokoro helper (`packages/video/python/kokoro_tts.py`) runs with `python -I` and only speaks the text it is given.
- **Timing.** Each line is trimmed of engine silence, then fitted to its beat. The line starts 150 ms after the beat or its transition, and a 350 ms breath is left before the next beat. When a line does not fit:
  1. Cards and stills are lengthened.
  2. Recordings are slowed, but not below 0.75×.
  3. The line is sped up, by at most 1.2×.
  4. Anything still left over is reported as a warning.

  The fitted storyboard is written back, so the video and `narration.json` agree.

- **Loudness.** Lines are mixed onto silence and normalised with two-pass EBU R128 (`loudnorm`) to −14 LUFS with a −1.5 dBTP ceiling. The track is muxed as AAC 192 kbps without re-encoding the picture. QA measures the final file: within ±1.5 LU of −14 LUFS, true peak ≤ −1 dBTP.
- **Stages.** `script` and `voice-over` are implemented as `compose` stages. Artifacts: `narration.json` (`NarrationScriptSchema`) and `audio/narration.wav`.

## Consequences

- With Kokoro set up, videos are narrated by default. `--no-narration` turns this off.
- DemoPilot cannot judge how a voice sounds. The CLI says so and asks the user to listen before publishing.
- CI installs `espeak-ng` and requires the narration tests to run (`DEMOPILOT_REQUIRE_VOICE=1`). Kokoro is not installed in CI because the model is a ~300 MB download.
- Still planned: subtitles (`.srt`), music and ducking, transition sounds, and cloud voices (which would need consent before sending text, as `features` does).
