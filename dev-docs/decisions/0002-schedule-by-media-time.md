# ADR 0002: Schedule Captions By Media Time

- Status: Accepted
- Date: 2026-08-03

## Context

Wall time and player media time diverge during pause, buffering, seeking, playback-rate changes, background throttling and reconnects. Network return time describes processing latency but not where speech belongs in the video.

## Decision

Source audio, ASR revisions, translations and cues use one source media coordinate. The visible player displays a cue based on its current media time, preferably observed through `requestVideoFrameCallback().mediaTime` where available.

Local PCM sample offsets/PTS provide the primary acoustic anchor. Provisional provider word timestamps may assist but cannot override a trustworthy source clock. A reconnect maps the provider's new local timeline onto the continuing source offset.

## Consequences

- Cue scheduling must not use `setTimeout(targetDelay)`.
- Reports separate wall-clock processing latency, startup wait, media delay and media-time sync error.
- Seek and replay naturally select cues from the target media range.
- Adapters must preserve PTS across segment changes, discontinuities and reconnections.

## Evidence

In the controlled 600-second soak, 120 media-time cues showed no accumulated caption-clock drift while wall-clock phase moved by about 7.76 seconds. See the [dated validation report](../experiments/2026-08-03-product-core-validation.md).
