# Narration

`demopilot compose` speaks one line per beat with a local speech engine and mixes it under the video at −14 LUFS. Nothing is sent over the network. See [ADR-0011](decisions/0011-local-narration.md).

```bash
pnpm demopilot doctor                      # "Speech engine" shows what is available
pnpm demopilot compose                     # narrates with the best engine found
pnpm demopilot compose --voice am_michael  # another Kokoro voice
pnpm demopilot compose --voice-engine say --voice Samantha
pnpm demopilot compose --no-narration      # silent
```

| Option                    | Meaning                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------- |
| `--voice-engine <engine>` | `auto` (default: Kokoro, then `say`, then `espeak-ng`), `kokoro`, `say`, `espeak-ng`                    |
| `--voice <name>`          | Kokoro: `af_heart` (default), `am_michael`, `bf_emma`, `bm_george`, … `say`: any `say -v '?'` voice.    |
| `--no-narration`          | No voice. Music and transition sounds still play if requested.                                          |
| `--music <music>`         | `none` (default), `generated` (a synthesised pad), or a path to your own track. Ducked under the voice. |
| `--transition-sounds`     | A soft whoosh peaking at the middle of every transition.                                                |

## Engines

| Engine      | Quality         | Setup                                                  |
| ----------- | --------------- | ------------------------------------------------------ |
| Kokoro      | Natural, neural | One-time, below (~400 MB on disk)                      |
| `say`       | Robotic         | Built into macOS                                       |
| `espeak-ng` | Very robotic    | `apt-get install espeak-ng` / `brew install espeak-ng` |

### Setting up Kokoro

DemoPilot looks in `~/.cache/demopilot/kokoro`. Override it with `DEMOPILOT_KOKORO_DIR`, or point `DEMOPILOT_KOKORO_PYTHON` at another Python.

```bash
D=~/.cache/demopilot/kokoro && mkdir -p "$D" && cd "$D"
python3 -m venv venv && ./venv/bin/pip install kokoro-onnx soundfile
curl -LO https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx
curl -LO https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
shasum -a 256 kokoro-v1.0.onnx voices-v1.0.bin
# 7d5df8ecf7d4b1878015a32686053fd0eebe2bc377234608764cc0ef3636a6c5  kokoro-v1.0.onnx
# bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d  voices-v1.0.bin
```

Licences:

- Kokoro-82M weights: Apache-2.0.
- `kokoro-onnx`: MIT.

DemoPilot does not ship either. You download them yourself.

## What is spoken

The `narration` field of each beat in `storyboard.json`:

- **Hook:** the promise when it is 10 words or fewer (it must land within ~3 s); otherwise the product name.
- **First page:** its caption or tagline. If that repeats the hook, "Here's <name>." instead.
- **Later pages:** signposted ("Next: Leaderboard.", "Then: About.").
- **Flows:** "Watch: Post update."; the payoff: "And finally: Solar System."
- **Features** from `features.json` with a user value of 16 words or fewer speak it ("Daily challenge: Five new questions every day.").
- **End card:** "That's <name>." when the project has a name.

Edit the lines and run `compose --storyboard storyboard.json`. An empty line means silence on that beat.

## Timing and loudness

- Engine silence is trimmed from each line.
- A line starts 150 ms into its beat, or 150 ms after the beat's transition, and leaves a 350 ms breath before the next beat.
- When a line is too long for its beat:
  1. Cards and stills are lengthened.
  2. Recordings are slowed, but not below 0.75×.
  3. The line is sped up, by at most 1.2×.
  4. Any remaining overrun is an editorial warning.
- The storyboard on disk is updated to the fitted timing.
- The voice stem is levelled to −16 LUFS and the music bed to −32 LUFS. The music is ducked under the voice with sidechain compression, and whooshes are added.
- The final mix is normalised in two passes to −14 LUFS with a −2 dBTP ceiling, leaving room for AAC overshoot, then muxed as AAC 192 kbps.
- `qa-report.json` checks the final video: −14 ± 1.5 LUFS and peak ≤ −1 dBTP.

## Outputs

- `narration.json`: engine, voice, each line with its start, length and tempo, and the measured loudness.
- `audio/narration.wav`: the voice stem.
- `audio/soundtrack.wav`: the final mix under the video.
- `video/demo.srt`, `video/demo.vtt`: subtitles, one cue per spoken line. Upload them with the video.

## Limits

- DemoPilot cannot hear. Listen before publishing: pronunciation of product names in particular.
- English only for now.
- The generated music is a simple two-chord pad. Use your own track (`--music song.mp3`) for anything with character; its licence is your responsibility.
