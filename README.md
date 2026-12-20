# YouTube Automation Agent

**The open-source AI agent that runs a YouTube channel end to end, with you approving every video before it goes out.**

It researches topics, writes scripts, generates narration and visuals, assembles real MP4s, writes titles, descriptions and tags, schedules approved videos, and learns from analytics and from what your audience says. It runs on your own machine with your own API keys.

[![CI](https://github.com/darkzOGx/youtube-automation-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/darkzOGx/youtube-automation-agent/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 18.17+](https://img.shields.io/badge/node-18.17%2B-43853d.svg)](package.json)
[![Releases](https://img.shields.io/github/v/release/darkzOGx/youtube-automation-agent?label=release)](https://github.com/darkzOGx/youtube-automation-agent/releases)

## New in v2.12.0

- **Latest models across every provider:** Upgraded defaults and selectors to **Gemini 4 Hydrogen** (free tier) / 4 Neon / 4 Carbon, **GPT-6.2 Sol** / 6.2 Astra / 6.1 Terra, **Claude Fable 5.2** & **Sonnet 5.5** (via OpenRouter), **Kimi K3.1 Pro**, **MiMo V2.6**, **GLM-5.3**, **Eleven v4** TTS, **GPT Image 2.6** Flare/Sunburst, **Gemini Omni 1.2 Flash** (up to 15s), **Kling 4.0** (up to 30s), and **Alibaba Wan 3.0** (up to 30s).
- **Two new text providers & model overrides:** Added **DeepSeek** (`DEEPSEEK_API_KEY`) and **MiniMax M3** text (`MINIMAX_TEXT_API_KEY`, kept separate from `MINIMAX_API_KEY` for H3 video), plus `.env` model overrides (`AI_MODEL`, `GEMINI_MODEL`, `OPENAI_MODEL`, `OPENAI_IMAGE_MODEL`, `WAN_VIDEO_MODEL`) and a fix so OpenAI credentials saved by the walkthrough load properly at runtime.
- **Cleaner slideshow & thumbnail rendering:** Removed hard-coded placeholder text from chapter slides and end cards, improved generated image visibility, and kept the designer's real thumbnail whenever AI thumbnail generation falls back.
- **Dashboard & platform polish:** Removed ambient dashboard motion, fixed doubled mobile/rail nav labels, read the live app version from the server, and upgraded `sharp` to 0.34 for WebAssembly support on Android/Termux.
- **Full details:** See the [changelog](CHANGELOG.md) and [AI providers guide](docs/providers.md).

![The operator console: videos waiting for your decision, a generation job in progress, and the publishing calendar](assets/screenshots/overview.png)

| ![Content review: quality checks, metadata, and the approve, save, reject, and regenerate actions for one video](assets/screenshots/review.png) | ![Autonomous operator: the channel mandate, the current run, and the editorial plan the agent decided to make](assets/screenshots/operator.png) |
| :--: | :--: |
| Content review: quality checks and approval for one video | Autonomous operator: your mandate and the agent's plan |

*Screenshots use sample data so every panel is populated. Regenerate them with `npm run docs:screenshots`.*

## Why it's different

- **You approve before anything is published.** Finished videos wait for fact review, media-rights confirmation, and your approval. Turning on autonomy doesn't skip those checks.
- **Real output only.** Simulated or placeholder media is clearly marked and can never be approved or uploaded.
- **Self-hosted.** Your keys, media, and channel data stay on your machine.
- **Learns from evidence, with your sign-off.** Lessons from analytics, retention curves, and comments shape future videos only after you approve them.
- **Your choice of providers.** Seven direct text providers or OpenRouter (400+ models), five AI video providers, or free local slideshow rendering.

## Quick start

You need:

- Node.js 18.17 or newer
- A Google account and YouTube Data API credentials ([setup steps](#youtube-credentials))
- An API key for at least one [text provider](docs/providers.md#text). Gemini has free tiers for text and narration.

```bash
git clone https://github.com/darkzOGx/youtube-automation-agent.git
cd youtube-automation-agent
npm install
npx playwright install chromium   # renders slideshow videos; on Linux add --with-deps
npm run walkthrough
npm start
```

Then open `http://localhost:3456`.

1. **`npm run walkthrough`** explains each provider choice, tests your keys, and connects your YouTube channel. For a shorter flow, use `npm run setup`. Every setting is documented in [`.env.example`](.env.example).
2. **Check readiness.** In the dashboard, open **Production readiness** and choose **Run verified check**. It makes small live text and narration requests, checks access to your channel, and builds and decodes a test MP4, without uploading anything.
3. **Make videos.** Open **Autonomous operator**, describe the channel you want, and choose **Activate & run now**, or create a single video from the dashboard. Finished videos wait in **Pipeline** for your review and approval.

FFmpeg is installed with `npm install` through `ffmpeg-static`.

### YouTube credentials

1. Create a project in [Google Cloud Console](https://console.cloud.google.com/).
2. Enable **YouTube Data API v3**, and **YouTube Analytics API** for retention and outcome data.
3. Create an OAuth 2.0 client of type **Desktop app** (not Web application) and save the JSON as `config/credentials.json`.
4. Under **Google Auth Platform → Audience**, add the Google account that owns your channel as a **test user**. Otherwise sign-in fails with `Error 403: access_denied`. While the app is in Testing mode, Google expires the sign-in after 7 days.

## How it works

| Stage | What the agent does | What you control |
| --- | --- | --- |
| Research | Finds topics and builds a content strategy | Niche, audience, blocked topics |
| Script | Writes the hook, narrative, CTA, and metadata | Voice, format, length, brand direction |
| Production | Generates narration and visuals, then assembles a real MP4 | Provider choice and media fallbacks |
| Review | Runs quality checks and opens the video for review | Facts, media rights, edits, approval |
| Publish | Schedules and uploads approved content | Privacy, timing, final decision |
| Learn | Captures 24-hour and 7-day evidence, measures your chosen outcome, then proposes the next move | Choose the KPI and approve or reject each lesson |

## Editorial pipeline upgrade (BunnyTales slice)

The first editorial-quality slice adds stage contracts in `utils/editorial/`:
topic-validation, packaging, scene-storyboard and QC-report schemas with
dependency-free validators, plus the Mpemba pilot as a golden fixture in
`fixtures/editorial/mpemba-pilot.json` (`npm run test:editorial`).

Packaging now comes before scripting. Gate **G2** requires exactly 10 titles,
3 thumbnail concepts with 2-4 word thumbnail text, a selected title/thumbnail
pair and a locked opening hook before the script writer will run in packaging
mode. The script writer uses two passes — retention outline, then scene JSON
with narration, visual, visual beats at least every 7 seconds, on-screen text,
retention beat and source IDs — and rejects template greetings, invented
credibility and section announcements in narration. The `bunny-host-v1`
character bible (grey bunny, pink inner ears, adult-friendly host, never a
historical person) is injected into scene generation prompts. SEO power-word/
year title stuffing and clickbait thumbnail fallbacks are removed from the
default path; title stuffing is explicit opt-in only, and locked packaging
titles are never rewritten.

Approval gates: **G1** topic + promise, **G2** packaging, **G3** script/
storyboard, **G4** review draft + QC, **G5** publish package. Direct
generation continues in parallel until the pipeline passes the Mpemba
reproduction acceptance test and repeats that quality on a new topic; this
slice does not by itself make the pipeline the default production route.

Step 5 adds the visual-beat planner and graphic templates
(`utils/editorial/visual-planner.js`, `utils/editorial/graphic-templates.js`).
The planner preserves author beats and deterministically fills any visual
gap longer than 7 seconds (target 4-7s cadence) with camera moves, label
reveals, bunny reactions, process changes and graphic beats; unplannable
scenes are rejected. Data-driven graph, timeline, map-diagram, comparison
and label/callout templates render as escaped inline HTML/SVG slides for
both 16:9 and 9:16 in the Playwright slideshow renderer, one slide per
planned beat with beat-timed durations. Planned beats flow through
production prompts and the media-generation scene plan; legacy section
scripts gain beats too.

Step 6 adds the voice lock and caption builder
(`utils/editorial/voice-profile.js`, `utils/editorial/caption-builder.js`).
One versioned narrator profile, `bunnytales-narrator-v1`, resolves
deterministically for both long video and Short (ElevenLabs configured
voice, then OpenAI `coral`, then Gemini `Kore`, with locked
rate/stability settings and a pronunciation dictionary for names like
Mpemba). Editorial productions fail with a coded error when the locked
voice is unavailable instead of silently switching voices, and per-scene
voice drift is rejected. Captions are built from the exact scene
narration — the same narration source feeds TTS text, so the two cannot
drift — phrase-chunked to at most two readable lines with min/max cue
durations, timed proportionally per scene or from word timings when
available, and exported as SRT, VTT and ASS burned-in styles. Short bold
labels stay a separate track; portrait captions sit above the Shorts
bottom UI zone. Production assets carry the cues plus SRT/VTT/ASS
content, and the slideshow renderer shows builder captions per beat.

Step 7 adds the audio mixer (`utils/editorial/audio-mixer.js`). Narration
is primary: music (~0.10) and scene sound (~0.12) are sidechain-ducked
under speech (threshold 0.02, ratio 8, 20ms attack / 300ms release) with
fades in/out, beds looped/padded/trimmed to the narration span so silence
gaps never stretch the mix, and bed volume is capped so it cannot
overpower the voice. Loudness is two-pass `loudnorm` to -16 LUFS
integrated, true peak <= -1.5 dBTP, LRA 11, with a verification
measurement of the written file; the deterministic filtergraph builder and
measurement parser are pure functions covered by tests, plus a generated-
tone ffmpeg smoke test. Production assets carry mix settings, ducking
parameters and measured LUFS/true peak. Editorial productions block final
assembly when loudness cannot be measured or verified instead of silently
shipping unmeasured audio; legacy flow keeps the narration file with a
clearly labelled unmeasured/warning mix status. Music/scene beds are
supplied via `audioMix: { musicPath, sceneSoundPath, settings }` on the
content/script/storyboard.

Step 8 adds the QC gate, contact sheet and scene-repair routing
(`utils/editorial/qc-gate.js`). After assembly, editorial productions are
checked against the locked packaging (title/thumbnail honoured, thumbnail
text 2-4 words), scene order/count/duration, visual-beat gaps <= 7s,
caption coverage and exact narration, labels, banned narration, sourced
claims, voice-lock consistency, aspect/resolution, chapters within
runtime, and measured loudness (-16 LUFS ±1, true peak <= -1.5 dBTP;
unmeasured audio is a blocker, never a pass). The report conforms to the
QC schema with per-check evidence; every blocker routes to its owning
stage (script, visuals, voice, captions, audio, packaging) with the
specific scene ids to repair instead of a whole-video redo. An HTML
contact sheet (one card per scene: ffmpeg-extracted midpoint frame when a
real draft exists, labelled placeholder otherwise, narration, label,
caption sample, beat types, per-scene QC status; escaped, no external
assets, printable) is written to `data/qc/`. QC-failed drafts are flagged
not publishable at G4, production status becomes `repair-required`, and
scheduling/publishing is blocked at G5 (`QC_BLOCKED`) even if the draft
was scheduled earlier; legacy productions carry no QC report and are
unaffected.

Step 9 adds topic-validation outlier scoring
(`utils/editorial/topic-validation.js`, wired into the content-strategy
agent as `validateTopic`/`rankTopics`). A candidate topic is scored
deterministically against competitor evidence supplied by an injectable
provider (fixtures in tests; no live scraping in validation): demand from
competitor views/search signal, outlier evidence as views relative to the
channel's own median views (subscriber count as fallback — raw views alone
never pass), saturation headroom from recent near-identical titles,
freshness, angle differentiation, and fit to the five BunnyTales areas
(science, history, product history, geography, technology) for an adult
audience, with curiosity/visual/packaging minimums. The record conforms
to the topic-validation schema and carries a verdict — proceed, reframe,
short-only or reject — a recommended angle, dated evidence and risks
(crowded, inaccurate title, one-fact topic). Crowded one-fact topics are
routed to Shorts, inaccurate titles must be reframed, and keyword-only
topics with no competitor evidence are rejected. Gate **G1** blocks
editorial packaging/scripting unless the verdict is proceed/reframe with
a recorded angle (`TOPIC_GATE_BLOCKED`); ranking orders candidates by
verdict tier, then a saturation-penalised rank score. Legacy flow without
topic validation is unaffected.

Step 10 adds the publish package and learning loop
(`utils/editorial/publish-package.js`, `utils/editorial/learning-loop.js`).
The G5 package is built only from locked packaging, storyboard and a
publishable QC report — QC-failed, QC-missing or unlocked inputs are
refused with a coded error. The locked long title is never SEO-rewritten
(SEO may contribute tags only); chapters are generated from actual scene
timings, start at 00:00, merge scenes closer than 10s, and are validated
against the real runtime, so a chapter beyond the video length cannot be
emitted. The long description carries the viewer promise, honest verdict,
chapters and only the sources scenes actually cite (unknown source ids
refuse the package; no placeholder links or fake credits). The Short gets
its own title (<= 100 chars), a chapter-free description with #Shorts and
a related-video placeholder to replace once the long URL exists, plus a
vertical thumbnail reference. The package also carries thumbnail
references, SRT/VTT captions, sane tags, a pinned comment, synthetic-media
disclosure guidance, visibility/schedule settings and an upload-order
checklist. Scheduling attaches the package and a learning record to the
entry metadata and forces the locked title/description/tags; publishing
additionally requires Ibrahim's explicit approval flag
(`APPROVAL_REQUIRED`) — nothing auto-publishes, and awaiting approval is
not treated as a queue failure. The learning record captures topic scores,
packaging choice and QC verdict at publish time, represents 24h/7d
reviews as due-timestamp data (not cron), records metrics through an
injectable provider (no live scraping), and summarises reviews into
structured lessons: packaging vs CTR, retention drop scene,
Short-to-long traffic, and curiosity-vs-conversion checks that feed the
next topic/packaging decisions. Legacy productions without editorial
packaging/storyboard/QC are unaffected.

**Steps 1-10 are complete locally** on this branch. The pipeline is still
not the default production route: the Mpemba reproduction acceptance test
(pipeline reproduces a publishable-quality 38s Short from the approved
inputs, judged against the direct pilot) plus a repeat on one new topic
must pass before it replaces direct generation. Nothing in this slice has
been pushed or published.

## Features

Each item links to its walkthrough in the [feature guide](docs/features.md).

**Plan**
- [Autonomous Channel Operator](docs/features.md#autonomous-channel-operator): give it an objective, audience, content pillars, cadence, and limits. It researches trends and competitors, builds an evidence-labeled plan, and sends each video through production.
- [Outcome & ROI Studio](docs/features.md#outcome--roi-studio): set a target (views, watch hours, net subscribers, engagement, or revenue) and a budget, and track progress. Missing data shows as unavailable, never as zero.

**Produce**
- [Production readiness](docs/features.md#production-readiness): a verified check of every provider, your channel, and video assembly before anything runs on its own. Paid image and video probes are separate opt-ins.
- [Resumable generation](docs/features.md#resumable-generation): every stage is checkpointed, so a crash or timeout resumes where it stopped instead of starting over.
- [AI video generation](docs/features.md#ai-video-generation): local slideshow by default; Seedance 2.5, MiniMax H3, Gemini Omni 1.2 Flash, Kling 4.0, or Wan 3.0 for real clips, with a cap on paid seconds.
- [Shorts Repurposing Studio](docs/features.md#shorts-repurposing-studio): turn an approved video into three 9:16 Short drafts with burned-in captions, reusing existing media so no new generation credits are spent.

**Review**
- **Content review:** quality checks, metadata editing, approval, and scheduling for each video.
- [Scene Repair Studio](docs/features.md#scene-repair-studio-and-narration): edit, reorder, lock, replace, or regenerate a single scene, then rebuild the video.
- [Evidence desk](docs/features.md#evidence-desk): link each factual claim in the script to a verified source before approval.
- [Discoverability preflight](docs/features.md#discoverability-preflight): advisory search and AI-answer checks from a bundled DarkzSEO audit.

**Learn**
- [Learning loop](docs/features.md#learning-loop): compares each video's 24-hour and 7-day results with your channel's own history and proposes changes for you to approve.
- [Controlled growth experiments](docs/features.md#controlled-growth-experiments): test approved title and thumbnail variants on a live video. A winner needs a 95% evidence threshold, and the original is restored before you decide.
- [Scene-aware retention](docs/features.md#scene-aware-retention): see which scene lost viewers.

**Engage**
- [Audience Engagement Studio](docs/features.md#audience-engagement-studio): comment sync, themes and questions, spam quarantine, reply drafts that post only after you approve them, and video ideas mined from repeated requests.

## AI providers

One key gets you started. Pick a text provider in `npm run walkthrough` or `.env`:

- **Text:** Google Gemini (Gemini 4 Hydrogen, 4 Neon, 4 Carbon, 3.8 Flash), OpenAI (GPT-6.2 Sol, 6.2 Astra, 6.1 Terra, 6 Luna), OpenRouter (400+ models, including Anthropic Claude Fable 5.2 and Sonnet 5.5), Kimi (K3.1 Pro, K3), MiMo (V2.6 Pro, V2.6 Flash), GLM (GLM-5.3, 5.3 Flash, 5.3 Prime), DeepSeek (V4.1 Flash, V4 Pro), or MiniMax (M3.1 Flash, M3). Gemini 4 Hydrogen has a free tier for text and Gemini 3.8 Flash TTS has a free tier for narration.
- **Narration:** ElevenLabs (Eleven v4), OpenAI (`gpt-4o-mini-tts`), or Gemini (`gemini-3.8-flash-tts`), in that order of preference. A video without working narration can't be approved.
- **Images:** OpenAI (GPT Image 2.6 Flare/Sunburst) and Gemini (Gemini 3.1 Flash Image / Nano Banana 2), each falling back to the other.
- **Video:** Free local slideshow by default. Choose ByteDance Seedance 2.5, MiniMax H3, Google Gemini Omni 1.2 Flash, Kuaishou Kling 4.0, or Alibaba Wan 3.0 for generated clips with a paid-seconds cap; if a provider fails, the video falls back to the slideshow.

| Starter stack | Keys needed | Best for |
| --- | --- | --- |
| **Free / lowest cost** | `GEMINI_API_KEY` + local slideshow | Testing end-to-end with Gemini 4 Hydrogen scripts, Gemini 3.8 Flash TTS narration, and free local slides |
| **Balanced polish** | Any text provider + `ELEVENLABS_API_KEY` + `OPENAI_API_KEY` (or billed Gemini) | Studio-grade Eleven v4 narration and GPT Image 2.6 / Gemini 3.1 AI visuals |
| **Cinematic hybrid** | Above + Seedance 2.5, MiniMax H3, Gemini Omni 1.2 Flash, Kling 4.0, or Wan 3.0 | Generated AI video clips for the hook and key beats with a `VIDEO_MAX_GENERATED_SECONDS` cap |

Exact API model IDs, env vars, clip limits, and `.env` essentials are in the [providers guide](docs/providers.md).

## Automation

The scheduler starts with `npm start` and uses the server's local time.

| When | What runs |
| --- | --- |
| Daily at 06:00 | Content generation, following the active channel strategy's cadence |
| Every 15 minutes | Publishing queue |
| Daily at 09:00 | Analytics collection |
| Daily at 22:00 | Optimization |
| Every 4 hours | Comment sync and growth-experiment refresh |
| Sundays at 08:00 | Weekly strategy review |

Details are in the [feature guide](docs/features.md#automation-schedule).

## Docs

- [Feature guide](docs/features.md): a walkthrough of every studio and gate.
- [AI providers](docs/providers.md): text, narration, image, and video providers with keys and limits.
- [API reference](docs/api.md): every HTTP route the dashboard server exposes, for example `POST /generate` with `x-api-key`.
- [Troubleshooting](docs/troubleshooting.md): fixes for setup, sign-in, and generation problems.
- [Changelog](CHANGELOG.md) and [releases](https://github.com/darkzOGx/youtube-automation-agent/releases).

The three problems people hit most:

| Problem | Fix |
| --- | --- |
| `Missing credentials for: an AI provider` | Configure any one text provider with `npm run walkthrough`. OpenAI isn't required. |
| Google sign-in shows `Error 403: access_denied` | Add your Google account as a test user under **Google Auth Platform → Audience**. |
| No video is produced, or it's marked simulated | Read the ✗ lines in the startup capability check, and make sure you ran `npx playwright install chromium`. |

Questions and setup help go in [Discussions](https://github.com/darkzOGx/youtube-automation-agent/discussions).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for ground rules, project structure, and how to add a provider. Short version: one focused concern per PR, no lockfile churn, lint and tests must pass. Issues are for bugs.

```bash
git clone <your-fork>
cd youtube-automation-agent
npm install
npm run lint   # CI runs this on every PR
npm test
```

Made something real with it? Share verified output in [examples](examples/README.md).

## Built by

[@darkzOGx](https://github.com/darkzOGx), a solo builder shipping AI automation and developer tools. Find me on [X](https://x.com/darkzOGx) and [laderalabs.io](https://laderalabs.io). If YouTube Automation Agent saves you time, a star helps it reach more developers.

## License

MIT. See [LICENSE](LICENSE). Model and API acknowledgments are in the [providers guide](docs/providers.md#acknowledgments).

> This tool is for legitimate content creation. Comply with [YouTube's Terms of Service](https://www.youtube.com/t/terms) and Community Guidelines.

---

More from darkzOGx:

- [darkzloop](https://github.com/darkzOGx/darkzloop): terminal agent runner that turns any LLM into a disciplined software engineer (FSM control, model-agnostic, BYO auth)
- [darkzBOX](https://github.com/darkzOGx/darkzBOX): open-source Instantly.ai clone with smart automated email replies
- [open-sales-researcher](https://github.com/darkzOGx/open-sales-researcher): autonomous B2B company research. Works with Claude Code, Cursor, Copilot.
- [darkzseo](https://github.com/darkzOGx/darkzseo): SEO tooling
- [ConstructionBids.ai](https://constructionbids.ai): AI scans every federal, state & local public works bid and matches you to contracts you'll win.
