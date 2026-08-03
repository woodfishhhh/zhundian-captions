# Architecture Decisions

Architecture Decision Records (ADRs) capture accepted product and engineering choices that should not be rediscovered in each implementation change.

| ADR | Status | Decision |
| --- | --- | --- |
| [0001](0001-delay-media-for-true-sync.md) | Accepted | Delay complete A/V instead of letting captions chase speech |
| [0002](0002-schedule-by-media-time.md) | Accepted | Schedule cues on the source/player media clock, never wall clock |
| [0003](0003-normalize-streaming-and-segment-asr.md) | Accepted | Keep the cue engine independent of streaming versus segment ASR |
| [0004](0004-name-zhundian-captions.md) | Accepted | Use `准点字幕` as the product name |
| [0005](0005-license-under-mpl-2.0.md) | Superseded | Initially selected MPL-2.0; replaced by ADR 0006 |
| [0006](0006-strengthen-copyleft-with-agpl-3.0.md) | Accepted | Use AGPL-3.0-only plus a separate trademark policy |

New ADRs should state context, decision, consequences and evidence. Do not rewrite an accepted decision to hide a reversal; add a superseding ADR and update this index.
