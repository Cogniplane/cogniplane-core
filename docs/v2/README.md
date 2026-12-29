# Cogniplane v2 product and delivery plan

**Design target, 27 December 2026.** The delivery sequence is agreed. The
security review is outstanding. This plan changes no running system. For
current behavior see the [architecture](../architecture/overview.md), [security
invariants](../security.md) and [upgrade instructions](../operations.md).

An analyst should be able to publish a weekly financial result that an executive
can understand without opening a chat or reading the underlying transactions.
The next report should still arrive when the analyst leaves. This is the first
test of moving from personal conversations to shared work.

## Who uses the product

| Person | Primary task | Evidence that it works |
|---|---|---|
| Consumer | Read results and make decisions | Finds a report again from Home, explains the metric, spots stale data and can identify whom to contact. No AI entitlement required. |
| Contributor or Builder | Explore a question, collaborate and turn recurring work into an application | Produces a repeatable report with independent review without becoming an organization administrator. |
| Maintainer or reviewer | Keep work running, validate a calculation or approve an audience | Can see what changed, who receives what, and what needs attention. |
| Administrator or sole operator | Configure the installation and manage people | Can start without a mail server, model or execution service and invite colleagues later. |

A project supports work that evolves. An application delivers repeatable work.
Either can use the same dataset. A personal draft can become a shared result
without publishing its conversation. The organization owns the work in all
three cases. See the [glossary](../../GLOSSARY.md).

## Delivery order

| Stage | Outcome | Planning detail |
|---|---|---|
| [M1A — Essential identity](m1a.md) | Start Core, invite one person, sign in, hand over responsibilities and archive or reinstate an account. | Implementation specification |
| [M1B — Acme financial reporting](m1b.md) | Publish one approved summary to named readers. Test it without AI and after the author leaves. | Implementation specification |
| M2 — Organization | Extend the proven relationships across teams and resources. Add collaboration, discovery and administration in increments. | Roadmap |
| M3 — Governed operations | Broaden publication, delivery, lineage and contextual assistance. | [M3.1–M3.6](../architecture/applications.md#team-report-audiences) implemented locally. See [verification](verification.md#m32-through-m36). |
| M4 — Report lifecycle | Manage delivery, close admissions, retire reports and link successors while protecting history. | [M4.1–M4.7](../architecture/applications.md#report-lifecycle) implemented locally. See [verification](verification.md#m47). |

Try the [three interactive prototypes](prototypes/README.md) against the
[prototype briefs](experience.md). The [local
backlog](backlog.md) gives dependencies and acceptance criteria. The [target
architecture](architecture.md) sets common boundaries. The [verification
plan](verification.md) describes evidence to collect, including the pending
security questions. Use the [decision index](decisions.md) to trace changes
from the original product discussions.

M1A is independently usable and can ship before M1B. Core must start without
E2B. M1B uses the existing isolated E2B DuckDB executor to refresh Acme's report.
Reading a saved publication requires neither an executor nor a model.
Before expanding into M2, test that a reader can use the result independently.
Repeat with a late source and a different maintainer.

## Beyond these milestones

Keep one product model for self-hosted and managed deployments. Defer Microsoft,
Google, generic OpenID Connect, SAML, directory provisioning and group sync,
automatic enrollment by verified domain, external guests and cross-organization
distribution. Keep invitations mandatory and exclude anonymous sharing.

Also defer custom permission editing, automated access reviews, general row
and column policies, arbitrary calculations per audience, standalone document
editing and live collaboration, advanced lineage diagrams, proactive AI
briefings and a native mobile client. A future application may collect input
or coordinate a process. The first demonstration needs only a report.
