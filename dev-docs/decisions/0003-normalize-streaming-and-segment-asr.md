# ADR 0003: Normalize Streaming And Segment ASR

- Status: Accepted
- Date: 2026-08-03

## Context

Live content benefits from streaming partials, while VOD can process larger segments or precompute well ahead. Binding the cue engine directly to one provider's WebSocket events would make batch VOD and provider fallback unnecessarily difficult.

## Decision

The core caption pipeline accepts normalized, media-timed ASR revisions regardless of whether they came from:

- a streaming session that receives PCM incrementally; or
- a segment/batch request over a declared source media interval.

Streaming remains the preferred live implementation because it exposes partials and reduces inventory pressure. Segment ASR is valid for VOD and as a rolling live fallback when it returns reliable source-relative timing.

## Consequences

- Provider-specific `delta`, `stash`, `final` and timestamp semantics stay inside adapters.
- Stability and cue scheduling consume normalized revision/final events with source coordinates.
- The current `StepAudioStreamClient` is one adapter implementation, not the product definition.
- A future adapter contract must cover reconnect offsets, cancellation, backpressure and segment overlap/deduplication.

## Evidence

The current controlled and live probes validate streaming StepAudio. Segment ASR remains an accepted architectural mode but still needs an end-to-end comparison before being called verified.
