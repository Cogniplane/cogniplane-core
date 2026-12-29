# Local delivery backlog

[Plan](README.md) · [Test cases](verification.md) · [Prototype briefs](experience.md)

A1 through A6, B1 through B5 and [M2.1](verification.md#m21) through [M2.6](verification.md#m22-through-m26) are implemented locally. See the [M1A verification notes](verification.md#m1a)
and [M1B evidence](verification.md#b01-evidence). Live provider and usability checks remain open.
IDs are local references. No issue numbers or
estimates are implied. Packages are independently reviewable increments
across existing services, shared contracts, interface and tests. Each one
must leave the previous working paths usable. Keep incomplete destinations
out of navigation. Apply the [completion checks](verification.md#completion-checks)
to every package.

## Design validation

| ID | Deliverable | Accept when |
|---|---|---|
| P1 | Interactive setup and invitation flow | A sole operator can onboard a colleague without mail or execution configuration. |
| P2 | Interactive Home and report reader | A reader can explain the metric and a missed update without help. |
| P3 | Interactive publication preview and decisions | Author, reviewer and data owner agree on the visible output and audience. |

Run these before the relevant UI changes. They can use fixtures independently
of the backend. P4–P6 follow the [remaining briefs](experience.md#remaining-three-briefs).
Record product findings and unresolved security questions separately.

## M1A

[Essential identity specification](m1a.md) · [Acceptance cases](verification.md#m1a)

| ID and dependency | Implementation boundary | Observable completion |
|---|---|---|
| A1. Core startup, independent | Separate required platform configuration from optional execution capabilities in API, workers and deployment. Surface readiness on initial Home. | A fresh instance reaches setup without SMTP, model or E2B. Unsupported operations explain what is missing. A configured instance still runs existing work. A01. |
| A2. Account lifecycle model, independent | Forward migration, account methods, email claims, organization membership and installation assignments. Adapt existing account lookup, session admission and operator commands. | Sign-in and revocation still work for existing local methods. Concurrent claims cannot duplicate an account. A02, A05. |
| A3. First setup, after A1, A2, P1 | Shared browser and CLI claim transaction, setup proof, defaults, first strong enrollment and recovery. Add the dismissible checklist. | Only one initial claim succeeds, including parallel CLI and browser setup. A failed attempt can be recovered. A03. |
| A4. Sign-in and profile, after A2, P1 | Extend current sign-in, setup and profile contracts. Centralize destination handling in middleware, guard, login and setup. Preserve recovery and step-up. | Password and passkey paths reach the same authorized destination after reload or MFA. A disabled account cannot continue. A04, A05. |
| A5. Invitations and People, after A3, A4 | Persist invitation lifecycle. Add issue, resend, revoke and redeem operations, single-person dialog, email delivery, manual link and directory status. | No pending membership. One acceptance creates one account. Wrong recipient, stale and replayed links fail safely. A02, A06. |
| A6. Departure, after A5 | Add responsibility inventory, versioned handover and archive/return. Reuse revocation machinery. Include a minimal successor assignment for existing business resources. | Suspend immediately. Transfer or explicitly recover sole responsibilities. Reinstatement preserves attribution without restoring grants. A07–A09. |

**M1A boundary.** Retain existing sign-in methods, CLI and security checks.
Leave bulk invites, email codes, advanced device controls, teams and resource
invitation presets for M2. Do not make M1A wait for a complete permissions UI.

## M1B

[Financial reporting specification](m1b.md) · [Acceptance cases](verification.md#m1b)

| ID and dependency | Implementation boundary | Observable completion |
|---|---|---|
| B1. Author and maintainer, after A6 | Add scoped Builder assignments for the CSV and application path, a maintainer record and transfer. Use common resource references and decisions in browser and backend. | Priya authors without admin duties. A Consumer cannot create or run the application. Noor can accept responsibility. B01. |
| B2. Publication review, after B1, P3 | Persist contract versions, immutable release references, named audience and decision evidence. Add submit, review, approval and change preview UI. | The two Acme decisions and the solo path work. Changed terms invalidate stale decisions. No distribution follows release approval alone. B02, B03. |
| B3. Result delivery, after B2 | Extend the existing worker and store with a fenced result projection, lineage references and withdrawal. Preserve input checks on existing APIs. | Replaying a run cannot duplicate the approved projection. Sarah sees only permitted fields. Withdrawal stops reads. B04, B05, B07. |
| B4. Reader and Home, after B3, P2 | Add a reader response, stable report and period links, Home listing, freshness, definitions, contact and unavailable states. Retain authoring separately. | After accepting membership and receiving audience approval, Sarah opens the correct week from its report link and from Home with AI off. Failure, zero, absent and withdrawn results are distinct. B04–B07. |
| B5. Continuity, after B4 | Extend A6 preview to live publication dependencies and finish the Acme fixture, worker and browser journeys. | Archive Priya. Verify a successful next run, then a failed refresh and recovery by Noor. Repeat with one operator. B08, B09. |

**M1B boundary.** One application, named readers and in-product summary viewing.
Do not introduce a second execution engine, bypass source checks, enable
external delivery or require an assistant to make the exercise pass.

## M2 through M4 roadmap

Keep later scope at outcome level. Refine the work after observing Acme.

| Order | Outcome | Dependency or reason for the order |
|---|---|---|
| M2.1 | [Flat teams, managers, preset permissions and individual exceptions](../architecture/auth.md#teams-and-permission-presets) | Implemented for the B1 CSV and application decisions. See [membership checks](verification.md#m21). |
| M2.2 | Apply shared decision and explanation interfaces to all existing resource families | Access and search use shared project decisions and domain-specific checks. Resource operations keep their stricter rules. |
| M2.3 | Share dialog, Access view, expiring grants, delegated invitations, requests and full transfer workflows | Project owners grant access and transfer ownership. People and applications retain their own handover workflows. |
| M2.4 | Unified Inbox, navigation, catalog, search and keyboard commands | Expose only discoverable resources and actionable domain items. Extend Home instead of creating empty pages. |
| M2.5 | Bulk paste and CSV invites, optional email codes, device sessions and individual revocation | Extend A4–A5. Email codes supplement authenticator MFA. Reconcile device history with live Redis families. |
| M2.6 | Nested teams, delegated administration, managed connections and team destinations | Delegation covers rosters, project invitations and credential rotation for organization MCP servers. Admin content reads require a live session review. |
| M3.1 | [Reviewed direct-team report audiences](../architecture/applications.md#team-report-audiences) | Extend B2–B5. Check the exact roster before approval and end access on removal. See [verification](verification.md#m31). |
| M3.2 | Continuing team audiences and optional subteams | Preview access to history. Review delegated additions and recheck moves and removals. |
| M3.3 | Classification and reviewed uses | Require independent approval. Propagate restrictions to prior editions. |
| M3.4 | CSV export and Inbox delivery | Deliver links to eligible recipients. Check access on every export. |
| M3.5 | Lineage and operational views | Trace the delivery and inspect export and withdrawal impact. |
| M3.6 | Private report questions and project links | Repeat Acme with a team. Check the approved answer and missing transaction in [P6](verification.md#m32-through-m36). |
| M4.1 | [Close a continuing audience](../architecture/applications.md#close-a-continuing-audience) | Keep history and deliveries for eligible readers. Require a new approval to expand future delivery. |
| M4.2 | [Pause and resume delivery](../architecture/applications.md#report-lifecycle) | Stop scheduled calculations. Keep manual validation internal and skip missed dates on resume. |
| M4.3 | Retire a report | End admissions and publication permanently while preserving authorized history. |
| M4.4 | Replace a report | Link to an independently approved report on the same dataset. Check both audiences. |
| M4.5 | Report governance and change history | Give data owners a searchable view of their reports and a record of each decision. |
| M4.6 | [Lifecycle verification](verification.md#m42-through-m46) | Check the owner and reader journeys, concurrent decisions, tenant isolation and regressions. |
| M4.7 | [Report lifecycle stabilization](verification.md#m47) | Preserve unresolved failures, validate internal runs and keep handover, departure and replacement information consistent with delivery. |

For the complete deferral list see [Beyond these milestones](README.md#beyond-these-milestones).
