# Repository Instructions

## Product Core

Zhundian Captions (`准点字幕`) is a true-sync caption product, not merely a low-latency ASR overlay. The processing audio may run ahead while the complete user-visible A/V is deliberately delayed. Stable source and translated cues are scheduled on the original media clock.

Keep these promises intact:

- Do not let captions chase already-heard speech in true-sync mode.
- Prefer expanding or pausing the playback buffer over displaying a late cue.
- Never schedule captions from network arrival time or wall-clock timers.
- Never rewrite a cue after it has been displayed in true-sync mode.
- Show the actual added playback delay to the user.

## Documentation

Documentation is part of every behavior change. Before finishing a change, determine whether it affects product behavior, platform support, privacy, architecture, tests, commands, or a prior decision, and update the matching document in the same change.

- Keep `README.md` short and use it as navigation, not as an experiment journal.
- Put only current, user-relevant behavior in `docs/`.
- Put contributor architecture, decisions, proposals, and dated evidence in `dev-docs/`.
- Treat `docs/product.md`, `docs/supported-sites.md`, `dev-docs/architecture.md`, `dev-docs/product-invariants.md`, and `dev-docs/testing.md` as living documents.
- Treat dated files under `dev-docs/experiments/` as immutable evidence. Add a correction note or a newer report instead of silently rewriting historical results.
- Keep raw third-party live transcripts and screenshots local. Only add an artifact to the public allowlist after reviewing privacy, copyright, signed URLs, credentials, size, and its necessity for a documented claim.
- Mark proposals as Draft, Accepted, Rejected, or Superseded. Accepted architectural decisions belong in `dev-docs/decisions/`.
- Do not create placeholder documents for nonexistent configuration, APIs, databases, migrations, or released features.
- Keep the repository under `AGPL-3.0-only` and preserve `TRADEMARKS.md` unless the user explicitly approves a license or brand-policy change. Update these references with any packaging or publication change.
- Run `npm run docs:check` and `npm test` after documentation or code changes.

## Evidence And Security

- Separate proven behavior, inference, and unverified plans.
- Do not generalize short probes into production guarantees.
- Never write API keys or bearer tokens to source, docs, logs, fixtures, screenshots, or artifacts.
- Read provider credentials only from the environment or a trusted local/server relay.
