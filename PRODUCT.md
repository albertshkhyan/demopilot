# DemoPilot — Product Vision

**DemoPilot — Autonomous AI Product Marketing Agent.** _You build it. We show it._

DemoPilot turns software projects into professional, narrated, ready-to-publish marketing videos. Screen recorders capture what _you_ click. DemoPilot is meant to understand a project on its own, launch it, explore it, decide what is worth showing, record **real** interactions, write the story and produce the video.

The videos exist to help developers attract **users, customers, investors and contributors**.

> This document describes the _destination_. What works today is in the [README feature table](README.md#feature-availability) and [ROADMAP.md](ROADMAP.md).

## Principles

1. **Real, not fabricated.** Every frame comes from the actual running product. No mock-ups pretending to be the product.
2. **Safe by default.** DemoPilot runs untrusted code. It asks before executing, withholds secrets and never claims isolation it does not have.
3. **Human in the loop.** The agent proposes and the human approves: execution plans, storyboards, scripts.
4. **Local-first and provider-independent.** It runs on your machine, works with any AI provider (including local models), and needs no paid service for core features.
5. **Honest output.** Status reports say what happened. A stage that did not run is never reported as successful.

## Target project types

| Type                                      | Planned phase      |
| ----------------------------------------- | ------------------ |
| Web apps (React, Next.js, Vite, Nuxt, …)  | Phase 2 ✅ partial |
| SaaS products (running locally or staged) | Phase 2–3          |
| React Native / Expo, native iOS & Android | Phase 6            |
| MCP servers                               | Phase 7            |
| CLI tools, npm packages                   | Phase 7            |
| REST / GraphQL APIs, backend services     | Phase 7            |
| GitHub repositories (clone → analyze)     | Phase 9            |

## Video production modes (planned)

| Mode                 | Purpose                                                     |
| -------------------- | ----------------------------------------------------------- |
| Product Launch       | Announce a product: problem → solution → key features → CTA |
| Feature Showcase     | Deep dive into one or two features                          |
| User Onboarding      | Step-by-step "getting started" walkthrough                  |
| Developer Tutorial   | Code-adjacent demo for a technical audience                 |
| MCP Showcase         | Show an MCP server's tools being used by an AI client       |
| Social Media Ad      | 15–30 s hook-first vertical cut                             |
| Cinematic Trailer    | Music-driven, fast-cut highlight reel                       |
| Release Announcement | What changed in version X                                   |
| Before-and-After     | Side-by-side comparison of old vs new behaviour             |

## Output formats (planned)

| Platform        | Aspect ratio |
| --------------- | ------------ |
| YouTube         | 16:9         |
| YouTube Shorts  | 9:16         |
| Instagram Reels | 9:16         |
| TikTok          | 9:16         |
| LinkedIn        | 1:1 or 16:9  |

## Planned output bundle

```text
output/
├── project-analysis.json   ✅ produced today
├── execution-plan.json     ✅ produced today
├── recordings/             ✅ produced today (browser video, .webm)
├── storyboard.json         🗓 Phase 3
├── script.md               🗓 Phase 4
├── narration.mp3           🗓 Phase 4
├── subtitles.srt           🗓 Phase 4
├── product-demo.mp4        🗓 Phase 5
├── vertical-demo.mp4       🗓 Phase 5
├── thumbnail.png           🗓 Phase 5
└── social-post.md          🗓 Phase 5
```

## Future CLI (planned, not implemented)

```bash
demopilot generate ./my-project \
  --mode marketing \
  --platform linkedin \
  --duration 60 \
  --language en \
  --style cinematic
```
