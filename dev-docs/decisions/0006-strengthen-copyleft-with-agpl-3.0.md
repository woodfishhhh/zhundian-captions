# ADR 0006: Strengthen Copyleft With AGPL-3.0

- Status: Accepted
- Date: 2026-08-03
- Supersedes: [ADR 0005](0005-license-under-mpl-2.0.md)

## Context

MPL-2.0 requires source disclosure only at the covered-file level. The project owner wants stronger protection against third parties taking the code, building a closed modified browser extension or relay service, and commercializing that closed version.

An OSI-compliant open-source license cannot prohibit commercial use as a field of endeavor. A non-commercial clause would therefore change the project from open source to source-available.

## Decision

Relicense the project under the GNU Affero General Public License v3.0, version 3 only (`AGPL-3.0-only`). Apply strong copyleft to distributed derivatives and the AGPL network-source obligation to modified versions used to provide functionality to remote users.

Keep **准点字幕**, **Zhundian Captions**, and official visual identity outside the code-license grant through a separate `TRADEMARKS.md` policy. Modified forks and commercial services may comply with AGPL while using a clearly different name; they may not present themselves as the official project.

## Consequences

- Commercial use remains legally permitted when the user complies with AGPL-3.0.
- Distributed modified/derivative versions must provide complete corresponding source under the same license.
- Modified network services must offer their corresponding source to remote users interacting with them.
- Proprietary integration becomes substantially more constrained than under MPL-2.0.
- Some companies may avoid contributing or integrating because of AGPL policy restrictions; this is an accepted tradeoff.
- Existing MIT and Apache-2.0 dependencies remain usable by the AGPL project, subject to retaining their notices when distributed.
- A total ban on commercial use would require a future explicit decision to abandon the open-source label and adopt a source-available license.
