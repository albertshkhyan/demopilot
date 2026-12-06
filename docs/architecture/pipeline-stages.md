# Pipeline stages

Every run records all 15 stages in `run-manifest.json`. Statuses: `pending`, `running`, `succeeded`, `failed`, `skipped` (not reached because of an earlier failure or rejection), `not_implemented`.

| #   | Stage                  | Responsibility                                                | Input → Output                                    | v0.1                                                                                          |
| --- | ---------------------- | ------------------------------------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 1   | discovery              | Resolve and validate the target (directory, not `/` or `~`)   | path → validated root                             | ✅                                                                                            |
| 2   | analysis               | Static analysis, no execution                                 | root → `ProjectAnalysis`                          | ✅                                                                                            |
| 3   | environment-detection  | Build plan, check executable on PATH, port free               | `ProjectAnalysis` → `ExecutionPlan`               | ✅                                                                                            |
| —   | _approval checkpoint_  | Human approves the exact plan                                 | `ExecutionPlan` → yes/no                          | ✅                                                                                            |
| 4   | launch                 | Spawn without shell, wait for readiness                       | `run-script` + `wait-for-url` steps → running app | ✅                                                                                            |
| 5   | exploration            | Discover routes/screens and states                            | running app → `discovered-routes.json`            | ✅ basic: same-origin link crawl (opt-in)                                                     |
| 6   | feature-identification | Decide which features are valuable                            | app map + analysis → feature list                 | 🚧 standalone `demopilot features` (analysis + README, no app map yet); not part of `capture` |
| 7   | marketing-strategy     | Audience, message, mode, platform                             | features → strategy                               | 🗓                                                                                             |
| 8   | storyboard             | Scenes and shots                                              | strategy → `storyboard.json`                      | 🗓                                                                                             |
| 9   | interaction-planning   | Concrete, approvable interaction scripts                      | storyboard → interaction plan                     | 🗓                                                                                             |
| 10  | recording              | Execute interactions and record (v0.1: fixed routes + scroll) | `capture` step → screenshots, video               | ✅ (basic)                                                                                    |
| 11  | script                 | Narration script                                              | storyboard → `script.md`                          | 🗓                                                                                             |
| 12  | voice-over             | TTS                                                           | script → `narration.mp3`, `subtitles.srt`         | 🗓                                                                                             |
| 13  | composition            | Edit recordings, narration, effects                           | media → `product-demo.mp4`, vertical cut          | 🗓                                                                                             |
| 14  | quality-validation     | Check durations, sync, blank frames, leaked secrets           | outputs → QA report                               | 🗓                                                                                             |
| 15  | export                 | Register artifacts and write the manifest                     | files → `run-manifest.json`                       | ✅                                                                                            |

Implementation: `IMPLEMENTED_STAGES` in `packages/core/src/run-tracker.ts`. A stage moves from `not_implemented` to implemented only together with tests and a ROADMAP update.
