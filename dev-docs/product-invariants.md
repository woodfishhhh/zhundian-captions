# Product Invariants

These rules define the product. An implementation that violates them may still be a caption overlay, but it is not Zhundian Captions' (`准点字幕`) true-sync mode.

## Playback And Timing

1. The processing audio is allowed to lead the complete user-visible A/V.
2. Captions are scheduled by source media time and player media time, never by network arrival time.
3. Audio, video and captions share one media coordinate system across pause, seek, rate changes and reconnects.
4. The product reports actual added media delay, not only the configured target or startup wall-clock wait.
5. If a stable cue will miss its speech, true-sync mode expands the buffer or pauses before that speech.

## Caption Stability

1. ASR partials are mutable evidence, not automatically displayable truth.
2. Provider final is useful but must not be the only stability signal when its tail exceeds the buffer budget.
3. Translation operates on a bounded semantic unit, not individual source words by default.
4. A displayed true-sync cue is immutable.
5. Provider timestamps may assist alignment, but provisional timestamps cannot override a trustworthy PCM/PTS anchor.

## Mode Honesty

1. True-sync prioritizes stable alignment and accepts added latency.
2. Chase-live prioritizes proximity to the live edge and may expose revisions or lag.
3. The UI makes the selected mode, actual delay, resynchronization and unsupported states visible.
4. “Real-time” means synchronous viewing experience, not a zero-delay live signal.

## Scope And Security

1. A platform is not “supported” until its end-to-end behavior and recovery paths have evidence.
2. Results from one protocol, language or site are not silently generalized to another.
3. DRM keys, protected segments, cookies and platform restrictions are not bypass targets.
4. Provider secrets never enter the extension bundle, page context, documentation or artifacts.
5. Historical experiment metrics remain evidence snapshots rather than being rewritten as the implementation changes.

Any proposed exception requires an explicit architecture decision and a corresponding product-mode change. It must not be introduced as an invisible optimization.
