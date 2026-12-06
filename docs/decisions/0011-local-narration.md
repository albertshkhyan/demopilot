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

- **Loudness.** Lines are mixed onto silence and normalised with two-pass EBU R128 (`loudnorm`) to −14 LUFS (ceiling lowered to −2 dBTP in amendment 1). The track is muxed as AAC 192 kbps without re-encoding the picture. QA measures the final file: within ±1.5 LU of −14 LUFS, true peak ≤ −1 dBTP.
- **Stages.** `script` and `voice-over` are implemented as `compose` stages. Artifacts: `narration.json` (`NarrationScriptSchema`) and `audio/narration.wav`.

## Consequences

- With Kokoro set up, videos are narrated by default. `--no-narration` turns this off.
- DemoPilot cannot judge how a voice sounds. The CLI says so and asks the user to listen before publishing.
- CI installs `espeak-ng` and requires the narration tests to run (`DEMOPILOT_REQUIRE_VOICE=1`). Kokoro is not installed in CI because the model is a ~300 MB download.
- Still planned: AI-written scripts and cloud voices. Both would need consent before sending text, as `features` does.

## Amendment 1 (2026-12-07): script templates, subtitles, music, transition sounds

- **Lines guide the viewer.** Lines are signposted by purpose ("Next:", "Then:", "Watch:", "And finally:"). A feature with a short user value speaks it. A line that repeats the previous one becomes "Here's <name>." once, instead of leaving a silent gap.
- **Subtitles.** `.srt` and `.vtt` are written from the placed lines. Cue text has angle brackets removed and `-->` replaced, so project text cannot inject markup or break cues.
- **Music.**
  - `--music generated` synthesises a two-chord pad with FFmpeg (sines, low-pass, tremolo, echo), so there are no samples and no licence.
  - `--music <file>` uses the user's own track, looped or cut to length with fades. Its licence is the user's responsibility.
  - The bed is levelled to −32 LUFS against a −16 LUFS voice stem and ducked with `sidechaincompress`.
- **Transition sounds.** `--transition-sounds` adds a synthesised pink-noise whoosh peaking at each transition's midpoint, following the studio rule that every transition gets a sound. It is opt-in because DemoPilot cannot listen to the result.
- **Ceiling.** The final mix ceiling is −2 dBTP (limiter at −3 dBFS on gain correction): AAC encoding measured +0.6 dB of overshoot. The QA requirement on the delivered file stays at ≤ −1 dBTP.
