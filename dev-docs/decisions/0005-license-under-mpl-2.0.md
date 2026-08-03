# ADR 0005: License The Project Under MPL-2.0

- Status: Superseded by [ADR 0006](0006-strengthen-copyleft-with-agpl-3.0.md)
- Date: 2026-08-03

> Historical decision only. The current repository license is `AGPL-3.0-only`; do not use this ADR as the active license notice.

## Context

准点字幕 is intended as a community open-source project with no planned paid edition, subscription or commercial backend. A “non-commercial use only” restriction would not satisfy the Open Source Definition, while a fully permissive license would allow modified project files to be redistributed without sharing their source.

## Decision

Publish the source code and project documentation under the Mozilla Public License 2.0 (`MPL-2.0`). Keep npm publication disabled with `private: true`; this prevents accidental registry publication and does not make the repository source proprietary.

MPL-2.0 permits use for any purpose, including commercial use. When covered source files are distributed with modifications, those covered files remain available under MPL-2.0. Separate files in a larger combined work are not automatically forced under MPL.

## Consequences

- The repository includes the unmodified official MPL-2.0 text in `LICENSE`.
- `package.json` declares `MPL-2.0` using the SPDX identifier.
- Contributions are accepted under MPL-2.0.
- Current MIT and Apache-2.0 dependencies can remain combined with the project.
- The project does not promise that third parties will avoid commercial use; open source licenses cannot impose that field-of-use restriction.
- Changing the license later requires agreement from relevant copyright holders or a contributor agreement established before contributions are accepted.
