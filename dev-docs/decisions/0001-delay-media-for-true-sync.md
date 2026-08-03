# ADR 0001: Delay Complete A/V For True-Sync Captions

- Status: Accepted
- Date: 2026-08-03

## Context

ASR, segmentation and translation require nonzero and variable time. A conventional overlay shows each subtitle after the user has heard the corresponding speech, creating a persistent cognitive mismatch even when the recognizer is fast.

## Decision

True-sync mode runs an inaudible processing audio path ahead of the complete user-visible audio/video path. The visible A/V is deliberately delayed until stable source and translated cues are ready for their source media positions.

When inventory is insufficient, true-sync mode pauses before unprepared speech or increases the delay. It does not silently degrade into a late chase-style overlay. Chase-live remains a separate explicit mode.

## Consequences

- The viewer accepts transparent additional latency, normally targeting 3-6 seconds.
- Audio and video must be delayed together; delaying only audio would break lip sync.
- Platform adapters must obtain leading audio and control or rebuild delayed playback.
- Live protocols without DVR may require segment retention/MSE or relay assistance.
- The UI must show actual added delay and resynchronization state.

## Evidence

The controlled VOD experiment produced four immutable bilingual cues before their display deadlines, including a guard pause before an otherwise unready phrase. See the [dated validation report](../experiments/2026-08-03-product-core-validation.md).
