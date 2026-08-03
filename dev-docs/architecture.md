# Architecture

## Status

This document describes the current proven core and the intended first extension architecture. The repository currently contains reusable engine modules and probes, but not an MV3 extension package or production relay.

## System Shape

The defining architecture is two coordinated media paths:

```mermaid
flowchart LR
  S["Media source"] --> A["Leading audio ingest"]
  A --> C["Decode / PCM media clock"]
  C --> R["ASR adapter"]
  R --> Q["Segmentation and stability"]
  Q --> T["Translation"]
  T --> I["Immutable cue inventory"]
  S --> P["Delayed complete A/V player"]
  I --> M["Media-time scheduler"]
  P --> M
  M --> O["Bilingual overlay"]
```

The ASR and translation return times affect the required inventory, not the cue's display coordinate. Every cue remains anchored to the source media timeline.

## Current Modules

| Module | Responsibility |
| --- | --- |
| `src/stepaudio-client.mjs` | StepAudio streaming WebSocket, PCM append, provider events |
| `src/pcm-vad-clock.mjs` | Local speech-onset detection directly on input PCM media samples |
| `src/caption-strategy.mjs` | Token alignment, timing sanity checks, stable-prefix and segmentation helpers |
| `src/clause-stabilizer.mjs` | Clause-oriented candidate stabilization used by earlier live probes |
| `src/phrase-agreement-stabilizer.mjs` | 600 ms local agreement and one-time punctuated phrase commit |
| `src/stepfun-translator.mjs` | Translation, target-script guard, and same-language pass-through |
| `src/sync-timeline.mjs` | Cue target and scheduling-lead calculations in media coordinates |
| `fixtures/true-sync-vod.html` | Controlled delayed A/V player and bilingual overlay |

Probe scripts are evidence harnesses, not production platform adapters.

## Clock Model

Three clocks must not be conflated:

| Clock | Use |
| --- | --- |
| Source media time/PTS | Canonical coordinate for audio, video and captions |
| Provider/network wall clock | Measures ASR and translation latency only |
| Browser player media time | Determines when a cue is displayed |

A stable cue should carry at least:

```text
sourceStartPts
sourceEndPts
asrStableAt
translationReadyAt
displayedAtMediaTime
```

Local PCM sample offsets are mapped to source media time. Provider provisional word timestamps can help alignment but cannot be the sole anchor because the experiments observed stretched provisional timestamps in long/reconnected sessions. ASR reconnect creates a new provider-local clock and must be mapped to the continuing source media offset.

`setTimeout()` is never a cue scheduler. Pause, seek, playback rate, buffering, background throttling and reconnect all separate wall time from media time. The controlled 600-second soak preserved media-time cue alignment while wall-clock phase moved by several seconds.

## Cue Lifecycle

```text
mutable ASR partial
-> candidate text
-> bounded stability decision
-> one translation
-> immutable queued cue
-> media-time display
-> immutable displayed cue
```

True-sync mode can use a locally stable partial; provider final is a fallback and offline validation signal, not the only admissible commit event. Once a cue has been displayed, later provider revisions must not change it.

The current controlled English fixture commits a punctuated phrase after 600 ms case-insensitive agreement. Earlier Chinese live replays support a 1.4-2.8 second clause candidate plus 600 ms stabilization, but that segmentation result is not yet portable across languages.

## ASR Adapter Boundary

The product is not locked to a single ASR execution mode:

- Streaming ASR is preferred for live and low inventory because it exposes partials and reduces the time before a stability decision.
- Segment/batch ASR is valid for VOD and as a rolling 1-3 second live fallback when it returns source-relative timestamps.
- VOD may precompute far ahead of playback and does not require a persistent streaming session.

The future adapter should normalize both forms into media-timed revision events rather than exposing provider-specific messages to the cue scheduler. A streaming implementation conceptually accepts `pushPcm()`, while a segment implementation accepts `transcribeSegment(startPts, pcm)`; both yield revisions/finals carrying source coordinates.

## VOD Architecture

The preferred Bilibili VOD vertical slice is:

```mermaid
flowchart LR
  D["Page play information"] --> W["MV3 service worker"]
  W --> F["Independent DASH audio fetch"]
  F --> X["Offscreen decode and ASR"]
  X --> C["Stable translated cue inventory"]
  D --> V["Native visible A/V player"]
  C --> S["Scheduler using video.currentTime"]
  V --> S
```

This avoids duplicate video decode and retains native pause, seek and playback-rate behavior. Signed URLs, episode/quality changes and expiring representations require a site adapter. A content script remains subject to page-origin CORS; cross-origin media fetch belongs in an extension service worker/offscreen context with minimal host permissions, or a trusted relay.

Fallbacks, in preference order:

1. Hidden leading media element plus native delayed visible player.
2. Rendered `captureStream()` plus a second delayed player.
3. Local/server media extraction for public content where client access is unsuitable.

## Live Architecture

| Media shape | Preferred design |
| --- | --- |
| HLS/DASH with sufficient DVR | Process live edge; keep native visible player behind inside the seekable window |
| HLS/DASH without DVR | Retain original segments, handle init segments/ABR/discontinuities, append delayed media through MSE |
| HTTP-FLV | Copy raw FLV before/remux layer, send audio to ASR, retain/remux delayed A/V |
| WebRTC | Requires platform/SFU/local recording help for reliable 3-6 second DVR semantics |
| DRM/EME | Use only permitted native control/rendered output; never assume access to keys or decrypted segments |

`MediaRecorder -> MediaSource` proves browser-local complete A/V delay is possible, but it is only a fallback/probe. A recorded Bilibili run stopped producing appendable chunks after 52.8 seconds, so long-running live support needs recorder rotation/restart, timestamp stitching, source rebuild recovery and bounded memory.

## Dynamic Inventory Control

```text
actualDelay = ingestFrontierPts - player.currentTime
pipelineBudget = segmentation + stabilization + ASR_P95 + translation_P95 + margin
```

Control rules:

1. Start only after the first stable cue and the minimum A/V inventory exist.
2. Before confirmed speech whose cue is not ready, pause or grow delay.
3. Do not use the last cue end as the only watermark; observe ingest, ASR progress and in-flight translation.
4. Shrink excess inventory only with slow, bounded catch-up.
5. A forward seek into unprocessed media enters explicit resynchronization.

## Browser And Service Boundaries

An MV3 extension can use `tabCapture` after user invocation, a service worker for privileged network requests, an offscreen document for longer-lived media/Web Audio work, and a content script for native-player control and the overlay.

It cannot guarantee arbitrary cross-origin access from page context, universal `captureStream()` support, decrypted DRM segments, permanent background execution, or arbitrary WebRTC rewind. Permanent provider keys must remain in a local or server relay. The extension should receive short-lived scoped authorization in a production design.

There is currently no public API, stable configuration schema or database. Add those documents only when the corresponding implementation becomes a source of truth.
