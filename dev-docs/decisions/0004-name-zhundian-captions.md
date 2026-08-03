# ADR 0004: Name The Product Zhundian Captions

- Status: Accepted
- Date: 2026-08-03

## Context

The temporary name “Smooth Vid Translate” described generic video translation but did not express the product's defining promise: captions appear punctually with their speech because playback waits for stable cues.

## Decision

Use **准点字幕** as the product name. Use `Zhundian Captions` when an ASCII rendering is required and `zhundian-captions` for repository/package identifiers.

Keep “真同步实时字幕” as the product category and “宁可晚三秒，不要慢半句” as the core promise. Historical experiment reports may retain the temporary name with an explanatory note.

## Consequences

- New user-facing copy uses 准点字幕.
- Package identifiers use `zhundian-captions` rather than translating the name into a second English brand.
- The current local checkout directory may keep its old path until repository/workspace migration is deliberate.
- A future trademark, domain and store-name check is still required before public branding assets are finalized.
