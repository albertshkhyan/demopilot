"""DemoPilot's Kokoro helper: synthesise a batch of lines with kokoro-onnx.

Run by DemoPilot as `python -I kokoro_tts.py <job.json>`. The job file is written by
DemoPilot and holds the model paths, the voice and the lines. Text is read as data and
only ever spoken. Prints one JSON line with the kokoro-onnx version.
"""

import json
import sys
from importlib.metadata import version

import soundfile as sf
from kokoro_onnx import Kokoro


def main() -> None:
    with open(sys.argv[1], encoding="utf-8") as f:
        job = json.load(f)
    kokoro = Kokoro(job["model"], job["voices"])
    for line in job["lines"]:
        samples, rate = kokoro.create(
            line["text"], voice=job["voice"], speed=float(job["speed"]), lang=job["lang"]
        )
        sf.write(line["out"], samples, rate)
    print(json.dumps({"version": version("kokoro-onnx")}))


if __name__ == "__main__":
    main()
