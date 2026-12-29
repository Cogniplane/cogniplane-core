# Experience and prototype briefs

[Plan](README.md) · [Acme fixture](m1b.md#reproducible-example) · [Design system](../../apps/frontend/DESIGN.md)

The [interactive examples](prototypes/README.md) cover P1–P3. Use fictional data. Each flow
needs a working next action, a way back and an alternate outcome. Record
observed behavior separately from the expected behavior below. No participant
results have been collected.

## First three prototypes

### P1. Installation and invitation

**Task.** Alex starts a one-person installation without SMTP, AI or a sandbox,
then invites Priya. Priya opens the link on a phone and returns on a laptop.

- Show setup proof, defaults, strong enrollment, recovery and checklist.
  The first usable screen explains what can be done now. Adding a colleague
  keeps the same organization.
- Show email and manual delivery variants. Preview the proposed role before
  issue. Let Alex reissue a link. Priya sees an unusable old link, uses the
  replacement, chooses a permitted method and reaches the intended work.
- Test the wrong signed-in account, a missing destination, an existing member
  and a retry after a service interruption. Keep the original destination
  through sign-in. Provide sign-in with a passkey at entry.

**Observe.** Can both people finish without the CLI or help, identify the
correct organization and distinguish delivery from acceptance?

### P2. Home and published report

**Task.** Sarah follows a shared link, then finds the same result from Home
the next day. Switch the fixture from current to late, then withdrawn.

- Lead with the report name, period, amount and definition. Show source time,
  publication time, expected update, responsible person and contact action.
  Keep operational details on the separate authoring surface.
- Let Sarah open an earlier period and return. A failed refresh preserves
  the last authorized amount and states which period it covers. Withdrawal
  removes the result. No model, chat or source access is needed.

**Observe.** Can Sarah explain CAD 120,000, distinguish late data from zero,
identify the right contact and find the result again without a reminder?

### P3. Publication and audience approval

**Task.** Priya proposes the weekly summary for Sarah. David checks the
calculation. Léa reviews the exact proposed audience and output.

- Switch between author, business reviewer, data owner and reader perspectives.
  Show source and reader previews separately. Include a scope change after
  the first approval, a stale review, rejection and resubmission.
- Show pending status until all required decisions are valid. Let Alex hand
  over responsibility to Noor. Show the next run and an intentionally late
  update. Exercise the single-operator variant separately.

**Observe.** Can each reviewer predict what Sarah can see, what she cannot
export and which change requires another decision? Can Noor identify and
resolve a missed refresh after Priya leaves?

## Remaining three briefs

| Prototype | Interactive path | Evidence to collect |
|---|---|---|
| P4. People and access | Filter people by team, status or responsibility. Open a person, inspect grants, transfer work, suspend immediately or archive after handover. | An administrator predicts the next run and understands what reinstatement restores. |
| P5. Sharing and requests | Grant a temporary role, inspect retained team access, request a narrower permission, approve it and copy a link. Try wider sharing of historical content. | A manager identifies who gains access, what remains restricted and which grants need review. |
| P6. Project and contextual AI | Ask privately about an authorized report, inspect sources, switch to a shared project and publish a selected result. Ask about a transaction absent from the report. | A participant predicts the audience before writing, sees why a source is unavailable and shares no hidden conversation history. |

## Interaction rules

- Preserve the existing typography, colors, light and dark modes. Use a
  collapsible left navigation, central work area and optional context panel.
  Administration has its own navigation and a return to work. A sole operator
  sees a simple entry point with installation and organization responsibilities
  labeled where actions differ.
- Start consumers at Home with recent and shared work. M1B links directly to
  [reviews and failures](m1b.md#review-and-recovery-before-the-unified-inbox).
  Add Inbox items in M2.4. Show Applications, Projects, Data and Chat when useful and permitted.
  Keep favorites and personal drafts on Home initially. Add My work, team
  pages and catalog views when their content justifies a destination.
- Show the current audience before typing or attaching a file. Show sensitivity
  in headers, sharing and AI context. A contextual question starts privately.
  An explicitly shared project conversation stays shared. Preserve the exact
  report version in conversation history.
- Use a common Share dialog with eligible people, teams, roles, expiration,
  optional message, effective audience and copy link. Use a resource Access
  view for inherited rights, pending requests, history and dependencies.
  Invite from sharing only when authorized. Never promise a right was removed
  if another source retains it.
- Use dialogs for short choices, panels for quick inspection and pages for
  configuration, complex review and guided departures. Keep actions separate
  from informational notifications. Search and keyboard commands respect
  discoverability. Support keyboard navigation, visible focus, Escape and
  focus return. Keep decisions reachable at browser zoom and on phones.
- Validate both themes, reduced motion, screen reader labels and WCAG 2.2 AA.
  Test mobile sign-in, reading, approval and recovery. Tables may scroll
  horizontally. The primary decision must stay reachable.

Run P1–P3 before major UI work. Observe the first attempt without coaching.
Record detours, incorrect audience predictions, accessibility barriers and
the change to retest. After M1B, repeat the reporting task across scheduled
cycles. Check whether the report replaces an existing spreadsheet or email.
