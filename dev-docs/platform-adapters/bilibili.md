# Bilibili Adapter

## Status

Bilibili VOD is the next implementation target. Capability probing is complete enough to justify an MV3 vertical slice, but the repository does not yet contain the extension adapter.

## Proven VOD Shape

The public no-subtitle candidate used by the 2026-08-03 probe exposed separate DASH video and audio representations. A signed audio `.m4s` Range request returned `206` through Node/relay while the visible player remained effectively paused.

The page-origin fetch failed CORS. This is expected evidence for where the request must live, not proof that the media is unavailable. The remaining browser-specific test is a real MV3 service-worker request with the smallest practical host permission.

Preferred VOD flow:

```text
content script reads current video identity/play state
-> service worker resolves and fetches independent audio
-> offscreen document decodes and advances ASR/media clock
-> cue inventory returns to content script
-> native Bilibili player stays behind and drives subtitle display
```

Adapter responsibilities:

- Resolve video/page/part identity and current media timeline.
- Extract representations without persisting reusable signed query data.
- Refresh expiring URLs and react to episode, part and quality changes.
- Map audio byte/segment timing to the same media time as the native player.
- Detect native seeks, rate changes and player DOM/MSE replacement.
- Expose a capability result rather than silently falling back when true-sync is impossible.

## Live Findings

Simple pause/resume does not preserve a stable delay behind the Bilibili live edge. The player may jump or rebuild MSE and catch up. `captureStream()` returned audio and video in the tested browser and enabled a delayed `MediaRecorder -> MediaSource` proof.

That path is not production-ready. One 66-second run stopped producing appendable chunks after 52.8 seconds while ASR/translation continued. Required work includes:

- recorder restart or rotation;
- init-segment and timestamp stitching;
- source-player rebuild recovery;
- bounded MSE eviction and memory accounting;
- stream line and quality switching;
- long-duration drift and A/V continuity tests.

If a future Bilibili live path exposes a usable DVR window, prefer native seekable playback behind the edge over rendered recapture.

## Fallback Order

1. Independent DASH audio plus native delayed VOD player.
2. Hidden leading player when representation access breaks.
3. `captureStream()`/Web Audio for audio access and short proof paths.
4. Trusted local/server relay when signatures, browser decoding or device capacity require it.

Do not declare Huya, Douyu, Douyin or Kuaishou compatible based on this adapter. Their media protocols, permissions and player recovery behavior require separate evidence.

Evidence: [2026-08-03 product-core validation](../experiments/2026-08-03-product-core-validation.md) and [Bilibili capability artifact](../../artifacts/bilibili-vod-capability-probe.json).
