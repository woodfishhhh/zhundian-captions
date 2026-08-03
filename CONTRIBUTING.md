# Contributing

Zhundian Captions (`准点字幕`) is currently a research prototype. Contributions should preserve the product's defining behavior: the processing audio leads, the user-visible A/V waits, and stable captions are scheduled by media time.

## Before Changing Code

1. Read [the product definition](docs/product.md), [product invariants](dev-docs/product-invariants.md), and [architecture](dev-docs/architecture.md).
2. Check [the platform matrix](docs/supported-sites.md) before assuming a browser or site capability.
3. For a large behavior change, write a proposal under `dev-docs/proposals/` before implementation.
4. Do not include API keys, signed media URLs, account cookies, or private media in a fixture or report.

## Verification

Run the offline checks for every change:

```powershell
npm ci
npm test
npm run docs:check
```

Online probes are opt-in because they use external services, live platform state, and local browser/media dependencies. Record the command, environment assumptions, timestamp, raw artifact path, and acceptance result when using them as evidence. Do not claim an online probe passed unless its current artifact was actually inspected.

## Documentation Contract

Update documentation in the same change whenever behavior, commands, metrics, permissions, data flow, platform support, or known limitations change.

| Change | Required documentation check |
| --- | --- |
| User-visible behavior | `docs/product.md`, `docs/sync-modes.md`, troubleshooting |
| Audio capture or uploaded data | `docs/privacy.md`, `SECURITY.md` |
| Platform adapter | `docs/supported-sites.md`, `dev-docs/platform-adapters/` |
| Clock, buffering, ASR, or translation pipeline | architecture, invariants, tests |
| Experiment result | new dated report under `dev-docs/experiments/` |
| Architectural decision | ADR under `dev-docs/decisions/` |

Historical experiment reports are evidence snapshots. Do not edit their numbers to match newer behavior; publish a new dated report or append an explicit correction.

## Scope And Style

- Keep changes narrow and preserve unrelated work.
- Prefer existing modules and tests over parallel implementations.
- Add focused tests for behavioral changes and broader tests for shared clock or buffering contracts.
- Keep generated files and transient media under ignored working directories.
- Do not add a dependency solely to format a small document or implement a trivial check.

Contributions are accepted under the repository's [GNU Affero General Public License v3.0](LICENSE), version 3 only. By submitting a contribution, you represent that you have the right to provide it under `AGPL-3.0-only`.
