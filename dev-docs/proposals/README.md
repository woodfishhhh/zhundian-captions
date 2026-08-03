# Proposal Process

Use a proposal for a user-visible feature, new platform family, protocol strategy, provider abstraction, or change that may alter a product invariant. Small bug fixes and local refactors do not need one.

## Lifecycle

Every proposal begins with one status:

- `Draft`: open for evidence and design work;
- `Accepted`: approved for implementation;
- `Rejected`: considered and declined;
- `Superseded`: replaced by a named proposal or ADR.

Acceptance does not mean implementation is complete. Once implementation changes a durable architectural choice, create or update an ADR and link it from the proposal.

## Required Sections

Copy [the proposal template](template.md) and include:

1. problem and target user;
2. current evidence;
3. proposed behavior and explicit non-goals;
4. media/protocol/browser constraints;
5. privacy and security impact;
6. measurable acceptance criteria;
7. rollout and fallback;
8. documentation that must change.

Do not put proposals under user-facing `docs/`; unshipped ideas must not look like supported behavior.
