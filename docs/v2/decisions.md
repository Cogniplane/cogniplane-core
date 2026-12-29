# V2 decision index

[Product plan](README.md) · [Current decisions](../decisions.md)

The Q numbers identify the planning discussion. They are trace references.
The descriptions and linked specifications stand on their own. The revised
[delivery order](backlog.md) takes precedence over the earlier milestone
numbers. Capability names, operation shapes and Acme data illustrate the
design and can change during implementation.

## Record of decisions

| References | Agreed direction | Detail |
|---|---|---|
| Q1–10 | Serve consumers, builders and operators. One organization per person. The organization owns work, including personal drafts. Support self-hosting and approved summaries. Defer guests, directory sync and distributing apps to other organizations. | [Vision](README.md) |
| Q11–20 | Isolated organizations per installation, invite-only entry, browser setup, teams, independent resources and delegated business work. Separate administration from business content. Q79 and the later review move external login out of the release. | [Model](architecture.md) |
| Q21–32 | One email claim, multiple sign-in methods, branded email-first entry, invitation before account, reversible suspension and reviewed return. Separate platform assignment. | [Account decision](../adr/0003-v2-accounts.md) |
| Q33–45 | Multiple team managers, overlapping membership, additive assignments, presets and delegated duties. Explain access and preview changes. Keep maintainers accountable. | [Roles and grants](architecture.md#roles-capabilities-and-grants) |
| Q46–59 | Separate discovery, use, publication and export. Restrict derived information until reviewed. Track inputs, audience and responsible people. | [Publication decision](../adr/0001-v2-publication.md) |
| Q60–74 | Home and Inbox support employees who never use chat. Preserve personal work, collaboration, applications, catalogs, search and contextual assistance. Defer richer documents and briefings. | [Experience](experience.md) |
| Q75–88 | Keep the current stack and self-hosted model. Move the Acme outcome to M1B. Keep local methods, defer external providers and directory sync. | [Backlog](backlog.md) |
| Q89–102 | Explicit team inheritance, independent managers, sensitive additions pending, accountable recovery, expiry, continuing applications and controlled historical access. | [Governance](architecture.md#visibility-and-governance) |
| Q103–118 | Provider-independent accounts, current database decisions, tenant isolation, common references and domain-owned transactions. Preserve the modular backend. | [Technical boundaries](architecture.md#boundaries) |
| Q119–136 | Setup defaults, strong privileged enrollment, invitations, deep links, People, personal settings and employee discovery. Deliver bulk operations and device controls later. | [Identity](m1a.md) |
| Q137–154 | Common sharing, no anonymous links, independent references, visible inherited access and bounded requests. Review automation and audience changes. | [Interaction rules](experience.md#interaction-rules) |
| Q155–167 | Preserve working behavior. Deliver through tested vertical increments and deterministic fixtures. Keep detailed planning local to M1A and M1B. | [Verification](verification.md) |
| Q168–181 | Keep the visual system, show audience and context, prioritize mobile decisions and keyboard access. Prototype six journeys, starting with three. | [Prototype briefs](experience.md) |
| Q182–187 | Proposed clarifications carried into the design include separate platform duties, composable business presets, pending sensitive membership, ownership distinct from visibility, strong recovery and forward migrations. | [Open security review](verification.md#outstanding-security-review) |

## What changed after product review

- Prove the reader outcome before broad navigation and team features. Existing
  runs, snapshots and release checks make this possible. Bring minimum handover
  into M1A so account archive does not depend on the M2 administration UI.
- Email codes, bulk invitations and device management moved to M2.5. Keep
  authenticator MFA. Flat teams precede recursive grants. The Acme acceptance
  path uses named readers and needs no chat or identity provider.
- Share decision presentation and explanation. Keep business transitions and
  records in their domains. See the [Inbox decision](../adr/0002-v2-inbox.md).
- Reuse the existing [application principal and run context](../decisions.md#d18-application-principal-and-run-context).
  Extend D19 for business reviewers and D20 for explicitly reviewed publications.
  Preserve existing direct dataset restrictions. Replace D17's broad transcript
  access only when the exceptional review path and tests are in place.
- Develop with forward migrations. Preserve historical files and checksums.
  After the foundational schema stabilizes, compare a clean v2 baseline with
  the forward-built database, including policies, constraints, grants and
  indexes. Keep historical staged tests runnable. Document installation support
  before changing the migration runner. The plan authorizes no data reset.
