# Target architecture for shared work

[Plan](README.md) · [Terms](../../GLOSSARY.md) · [Current system](../architecture/overview.md)

This is the target design. Current [security invariants](../security.md)
apply throughout the transition. Changes to authority require explicit tests
and review before the corresponding product behavior changes.

## Boundaries

Keep one Fastify backend, Next.js, shared Zod contracts, PostgreSQL, Redis,
object storage and the current workers. A delivery package is a unit of work
in this repository. It does not require a new service or workspace package.
Use PostgreSQL for durable business state and Redis for transient coordination.
Preserve the isolation of browser sessions, agents, credentials and sandboxes.

| Relationship | Rule |
|---|---|
| Installation → organizations | One or more isolated organizations. Platform operations are explicit and audited. No implicit content access. |
| Account → membership → organization | At most one current membership. New invitations have no account binding until acceptance. See [M1A](m1a.md). |
| Organization → teams | Many teams per member. Start flat. Later allow one optional parent per team and reject cycles. |
| Organization → resources | Every resource has an organization, an eligible responsible party and its own visibility. An application or dataset can serve several projects. |
| Resource → contained work | Contained files and discussions may inherit the parent's audience subject to their own restrictions. Independent references keep their own grants. |
| Application → release → run → output | Existing [execution model](../architecture/applications.md). A reviewed [publication](m1b.md) gives a specific audience a distinct result. |

Use a common reference of organization, resource kind and ID. Keep domain
tables, foreign keys, lifecycle and stores. An authorization decision and
its explanation use the same rules. Standardize a grant's meaning first.
Prove the representation with applications and datasets before extending it.
Avoid a generic table that would discard existing database constraints.

## Roles, capabilities and grants

Organization roles govern responsibility. Permission sets group capabilities.
Resource assignments constrain where a capability can be used.

| Responsibility | Scope |
|---|---|
| Platform administrator | Installation settings, organization lifecycle, operator recovery. One person may also hold an organization role. |
| Organization owner | Ownership continuity, security policy and delegation. |
| Administrator | Assigned administrative responsibilities. Over time, delegate people, security, AI, integrations, governance and data administration independently. |
| Member | Ordinary participation in the organization. No implicit management rights. |
| Team manager | Manage an assigned team. Manager status alone grants no membership or right to its data. |

| Preset | Example task | Still requires |
|---|---|---|
| Consumer | Open a published report and respond to assigned decisions | Live audience or decision assignment |
| Contributor | Work on an analysis with colleagues | Project role and any applicable tool rights |
| Builder | Create an application, upload permitted inputs, submit a release | Source rights, allowed execution and independent review |

Presets are defaults. A person can be an administrator and a Consumer or a
regular member and a Builder. Keep an explicit capability for sharing, editing,
operating, approving, viewing, exporting and transmitting. Managing a connection
and using it are separate. A team can manage an organization credential without
exposing it to people or agents. Personal credentials stay with their owner.

## How a request is decided

1. Determine the principal and initiating person or event. Reject inactive
   accounts, stale sessions and invalid application mandates. Never put an
   enduring permission snapshot in a browser token.
2. In tenant scope as the application database role, resolve the target
   resource and current relationships. Preserve row-level security as an
   independent boundary. Keep cross-organization operating actions narrow.
3. Combine applicable direct, team and explicit organization-wide grants.
   Check expiry at use time. Grant rights add together. A narrower assignment
   cannot cancel rights from another source. No per-user deny list in v2.
4. Check current domain constraints and mandatory organization policy. A grant
   can still require fresh proof or approval. A decision authorizes the reviewed
   operation only. It cannot override a prohibition or mint unrelated rights.
5. For mutations, lock or version the relevant records and recheck before
   commit. For long work, recheck before external effects and publication.
   Fail closed on lookup failure. Distinguish a retryable outage from revoked
   access. Preserve drafts safely.
6. Explain effective rights to authorized viewers, including origin, expiration,
   pending assignments and rights that would remain after removal. Use the same
   decision logic for bulk queries, list counts, search, previews, downloads
   and details. Use indexed queries and measure before caching across requests.

An effective permission preview includes the audience difference and affected
resources. A stale preview requires a new review. Direct members are the
default team audience. Recursive grants require explicit selection. Review
membership additions, subteam moves and new sensitive grants for indirect
effects. Hold the proposed change pending if any required approval is missing.
Do not delay removals that reduce access. A newly added member can see
approved history for a continuing team audience, subject to item restrictions.
A fixed audience keeps its named recipients. Never silently expand an older
conversation's audience beyond its approved scope.

## Visibility and governance

Restricted sharing is the default. Organization-wide grants require explicit
confirmation. Discovery is separate. Listed resources can appear in the
organization catalog, limited ones only for chosen audiences, hidden ones
only for authorized users. A visible description must itself be safe to show.
A link identifies a resource. It carries no grant.

The proposed classification vocabulary is Internal, Confidential, Restricted
and Highly restricted. Bind each class to reviewed organizational rules for
sharing, approval, model use, export, delivery and retention. Start with
explicit classification and existing restricted dataset checks. Derived data,
files and generated replies inherit the most restrictive applicable treatment
until a reviewed publication permits a specific distribution. Preserve any
independent restrictions. Do not assume automatic detection of personal data.

An interactive agent has the user's permitted rights for the current context.
A shared conversation also limits retrieval to information suitable for its
audience. Keep [personal authority exclusions](../architecture/projects-and-files.md#project-chats-and-personal-data).
Personal jobs follow their creator. An autonomous application has its own
mandate and organization credentials. Record initiator and executor separately.

An assistant may prepare a sharing preview. Broadening access always requires
explicit confirmation and normal domain checks. A shared result can exclude
the underlying discussion. For future dynamic delivery, approve the selection
rule and recheck each recipient at execution and delivery.

## Decisions and recovery

One [Inbox](../adr/0002-v2-inbox.md) presents the responsible person, action,
deadline and status. Keep state transitions in each domain. A request for access
includes a reason, permission and optional end date. Route to qualified reviewers.
A reviewer can shorten a duration or reduce rights when the result is a strict
subset. A broader request needs a new decision. Notify the requester of the
actual result. Never resolve a missing reviewer by silently relaxing the policy.

Keep the audit chain for the request, principal, proof type, decision, revision,
affected organization and resources, permitted audience, time and outcome.
Keep secrets and business content out of audit payloads. For exceptional access
prefer restoring a maintainer. Require explicit purpose, strong proof, an
independent reviewer when available, a bounded duration, notices and reviewable
history. [Admin session review](../architecture/auth.md#admin-access-to-session-content)
requires a live approval for content. Tell people when an administrator
requests a review.
