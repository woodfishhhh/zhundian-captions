# Testing And Acceptance

## Offline Gate

Every code or documentation change runs:

```powershell
npm ci
npm test
npm run docs:check
```

Unit tests currently cover timeline calculations, token/caption strategy, clause and phrase stabilization, translation behavior and PCM speech-onset timing. `docs:check` validates local Markdown links and documented npm commands.

Online probes are not part of default CI because they depend on external APIs, live platform state, a local browser, media tools and credentials.

## Core Acceptance Metrics

Every end-to-end platform report should include:

| Metric | Required interpretation |
| --- | --- |
| ASR partial latency | Audio/media point to partial availability, with P50/P95 |
| ASR final latency | Audio/media end to provider final, with P50/P95 |
| Translation latency | Stable source segment to translated result |
| Audio-to-stable cue | Source audio entry/end to immutable bilingual cue |
| Added media delay | Ingest frontier PTS minus visible player media time |
| Sync error | Displayed player media time minus ground-truth speech start |
| Rewrites | Changes after a cue is visibly committed |
| Drift | Difference between early and late media-clock sync error |
| Recovery | Pause, seek, rate, reconnect, source rebuild and network interruption |

Initial acceptance targets:

- Sync error P95 no greater than `300 ms`.
- Stable cue ready before its planned display point.
- Displayed true-sync cue rewrites equal `0`.
- Ten minutes without meaningful accumulated caption/media-clock drift.
- Normal added delay near 3-6 seconds, with explicit dynamic expansion when necessary.

## Probe Commands

Offline or local artifact evaluation:

```powershell
npm run evaluate:captions
npm run probe:clock:10m
```

Online provider/platform probes:

```powershell
npm run probe:asr
npm run probe:translation:stability
npm run probe:translation:compliance
npm run probe:vod:true-sync
npm run probe:bilibili:vod
npm run probe:buffer
npm run probe:live:translation:clause
```

Online commands require `STEPFUN_API_KEY` when they invoke ASR or translation. Some require `ffmpeg`, `ffprobe`, Chrome/Edge, network access, and a currently available public video/live room.

## Evidence Rules

1. Record the exact command, timestamp, duration, media type, language, browser and relevant non-secret parameters.
2. Preserve raw JSON and screenshots locally under `artifacts/`; never paste credentials, cookies or reusable signed URLs. Commit only the reviewed evidence allowlist described in `artifacts/README.md`.
3. Separate media-clock sync error from wall-clock phase drift.
4. Separate startup wall-clock wait from actual A/V media delay.
5. Mark invalidated measurements explicitly; retain useful unaffected dimensions only when the reason is documented.
6. Do not use four phrases or one minute of live playback as a production stability claim.
7. Publish a new dated report under `dev-docs/experiments/` for a material new conclusion.

## Platform Release Gate

Before a platform becomes “supported”, test at minimum:

- A real item without a usable subtitle track;
- pause/resume, backward and forward seek, playback-rate changes;
- stream/ASR reconnect and page/player element rebuild;
- quality, episode or line switching where the platform supports it;
- at least ten minutes of media-clock alignment and a separately declared long-run buffering duration;
- loss of subtitle inventory and dynamic delay recovery;
- permissions, CORS, DRM, account and privacy behavior.
