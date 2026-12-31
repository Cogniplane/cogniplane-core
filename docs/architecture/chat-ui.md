# Chat UI

Scope: the browser chat host, generative UI (`render_ui`, A2UI), the side panel,
tool cards, saved drafts, and the development inspector. Widgets that run
generated code (`render_interactive_ui`, MCP Apps) are in [MCP
Apps](mcp-apps.md). The design system is in `apps/frontend/DESIGN.md`; product
principles are in `apps/frontend/PRODUCT.md`.

## Chat host

- CopilotKit renders the chat. `components/copilot-chat-host.tsx` hosts it;
  `lib/agui/deep-agents-browser-agent.ts` (`DeepAgentsBrowserAgent`) connects to
  `POST /messages` and turns the SSE stream into AG-UI events.
- Preserve both paths: live streaming, and reload seeding from saved history
  (`services/agui-history.ts` on the backend). Tests:
  `copilot-chat-host*.test.tsx`, `services/agui-history.test.ts`.
- The shell reuses unchanged sidebar rows when the user switches sessions.
  Each row mounts its action menu on first use. The chat host mounts a new
  provider for each session so that drafts and approvals stay separate.
- Selecting a session starts the detail requests before the host mounts.
  The query cache shares these requests with the new view. While the SDK
  loads, the shell lets an editor start a draft. The full composer takes
  the text and selection for that user, tenant and session. Sending still
  waits for the connection. Pending sends and drafts from tools or starters
  wait for the full composer and its notices.
- Each kind of chat state has one owner:

  | State | Owner |
  |---|---|
  | Ordered transcript events, and the live turn state (running, activity, pending approval count) | The session connection (`lib/agui/use-session-connection.ts`, `use-agui-custom-events.ts`). The host writes the live turn state to `LiveTurnStore` (`lib/agui/live-turn-store.ts`). |
  | Persisted details: saved messages (usage, cost, turn duration), artifacts, pending approvals | The query cache (`hooks/use-session-data.ts`) |
  | Layout: sidebar, artifacts panel, dialogs | `components/chat-shell.tsx` |

- The host does not wait for the persisted details: the connection shows the
  history first. The shell gives the details to the host in `session.saved`
  when they arrive. Saved tool failures, notices and apps only add to the live
  rows. Each read of the details takes a read order when its request starts
  (`lib/agui/read-order.ts`), and saved approvals apply only when no live
  event is newer than that order.
- The shell reads the `LiveTurnStore` record of the selected session for the
  header and the sidebar, and keeps no copy. The host removes its record when
  it unmounts; the shell then shows the saved state.
- An error boundary keyed by session wraps the host. Tool views and side panel
  views have their own boundaries. See [render
  errors](frontend.md#render-errors).
- Generated UI events and renderer callbacks never start an agent turn. Only the
  user's Send starts a turn.

### Native chat experiment

Add `chatClient=native` to the query string of a personal chat link.
The default client and project chats use the full CopilotKit host.
The native client connects directly to the same AG-UI stream and shows
plain text. It initially renders up to 40 messages. **Show earlier messages**
adds 40 at a time from the loaded history. **Full chat** opens the full
renderer for this visit.

The native client reads saved details through
`GET /sessions/:sessionId/bootstrap`. One session access check precedes the
three parallel reads. The response contains bounded messages, visible files
and the caller's pending approvals. The AG-UI connection still delivers the
ordered history and live events.

The client loads the UI catalog when composing a prompt. An approval opens
the full renderer immediately. Tool results and generated views switch to
the full renderer when the turn finishes. It reconnects to the saved session
without sending the prompt a second time. Each client owns its connection
for the lifetime of that session view.

### Session shortcuts

Enter `/help` in the message box to list the shortcuts. An exact shortcut
shows a local result above the composer and adds nothing to the transcript.
Only `/report` takes an argument. Other text follows the usual send path.

| Shortcut | Result |
|---|---|
| `/files` | Number of ready session files and the first ten names |
| `/usage` | Latest reported context size and recorded cost of the loaded messages |
| `/overview` | Message count, usage and files |
| `/refresh` | Reload the session details and show the updated overview |
| `/reports` | Reports shared with the signed-in user |
| `/report <title>` | Shared publications with that exact title |

The two publication commands request the current reader list from
`GET /reports`. The result shows the publication period, update status and
source verification time. It can show an older published value with its
status when a refresh fails. The chat does not run an application, publish
a replacement, or send report values to the model. The reader query checks
access again when the tab returns.

The session summaries use the last successful read of the current visit. A clipped
transcript limits usage to the latest messages. A failed refresh hides the
reports. No shortcut calls the model or runs an external tool.

## Generative UI (`render_ui`)

Standard A2UI v1.0 catalog `cogniplane/standard@1`, rendered by CopilotKit.

- The browser agent builds a tool guide from the current catalog and the mounted
  targets in `GENERATIVE_UI_TARGETS` (`chat`, `side-panel`), and sends it as
  `generativeUiContext` with `generativeUiTransport: "tool"`.
- `POST /messages` bounds the context (`MAX_GENERATIVE_UI_CONTEXT_LENGTH`; this
  and the `MAX_RENDER_UI_*` limits below are in
  `packages/shared-types/src/schemas/message.ts`), and checks session access
  before it saves a prompt or spends quota.
- The runtime adds the context as a user message just before the current prompt,
  for this turn only (`services/pi-durable/pi-extensions.ts`). It is not
  persisted to durable storage. Scheduled turns and subagents get no UI context
  or UI tool.
- The backend `render_ui` tool exists only on turns that carry the transport
  flag and context. It accepts target `chat` or `side-panel` and at most
  `MAX_RENDER_UI_OPERATIONS` surface operations in `MAX_RENDER_UI_ARGS_CHARS`
  characters. It checks operation shape, catalog id and surface lifecycle:
  create before update or delete; a deleted id cannot return in the same turn; a
  surface keeps the target it was created with. The browser stays authoritative
  for component and prop validation. MCP tools cannot use the name `render_ui`.
- `services/pi-durable/render-ui-stream.ts` sends a full activity snapshot
  when a surface appears. If the previous operations still match, an AG-UI
  activity delta can append operations and replace the status. The runtime
  combines consecutive deltas for one surface in order. It sends the batch
  before a different event or on the next event loop turn. Corrections,
  withdrawals and errors use full snapshots. History rebuilds the same
  activities from saved tool input (`RenderUiTurn`). Surface ids include the
  assistant reply id.
- Earlier user values go back to the model as read-only records, newest first,
  within `MAX_EARLIER_VALUE_CHARS` per text value and
  `MAX_EARLIER_RECORDS_CHARS` in total
  (`lib/agui/deep-agents-browser-agent.ts`). `previewEarlierRecords` builds
  them, and `generative-ui-input-context.tsx` shows the user what the next
  message sends.
- The catalog (`components/generative-ui-catalog.tsx`) removes model event
  callbacks and Modal `open`/`setOpen`, validates CSS and SVG paint values,
  shows HTML as text, and needs a click for external media.

### Application components

Shared schemas in `packages/shared-types/src/schemas/message.ts` bound every
prop (`CHECKLIST_LIMITS`, `COMPARISON_TABLE_LIMITS`, `STATUS_SUMMARY_LIMITS`);
an invalid prop shows the SDK fallback.

| Component | Behavior |
|---|---|
| `ArtifactCard` | The model sets only `artifactId` (UUID). The card reads name and status from the session's artifact list, offers Preview only for a ready file, and cannot download, change or select files. |
| `Checklist` | `checked` and `notes` are writable when bound to data paths. "Use in reply" writes a text summary into the message box and sends nothing. |
| `ComparisonTable` | Shows values as given; no ranking or highlight. |
| `StatusSummary` | Fixed status set; computes no counts or percentages. |

## Side panel

`generative-ui-side-panel.tsx`, target `side-panel`
(`GENERATIVE_UI_PANEL_TARGET`).

- Panel activities stay in the transcript but do not render there. The panel
  shows the newest view; a picker selects earlier views (tab state only).
- CopilotKit renders only the newest surface of a target, so the host moves
  other views to extra targets (`lib/agui/generative-ui-targets.ts`,
  `canonicalTarget`). Read that file before changing panel selection.
- When the newest view failed, the panel says so instead of showing an older
  view.
- A new view opens the panel on wide screens without moving focus. On narrow
  screens the panel is a modal, and a notice offers to open it.

## Saved drafts

`useGenerativeUiDrafts` (`generative-ui-drafts.ts`) keeps user-typed values of
bound props in `sessionStorage`, because a reload rebuilds surfaces from saved
operations only.

- Records are keyed by a hash of the user and tenant ids, apply only to the same
  surface, and are cleared when the signed-in person changes or signs out.

## Tool cards

`copilot-render-slots.tsx`, `tool-activity.logic.ts`,
`chat-cards/tool-approvals.ts`.

- Status comes from the call and its saved outcome. A call with no result before
  the newest prompt is interrupted, never failed: the action may be done, partly
  done or not started.
- Cards render tool input and results as text only (`RESULT_PREVIEW_LIMIT`).
  `render_ui` calls have no card.
- Approval controls appear on the first mounted card of the linked call. The
  notification list shows every other pending approval, including unlinked ones.
  See [approvals](approvals.md#tool-calls-and-approval-cards).

## Development inspector

Rules for the CopilotKit Inspector are in `lib/copilotkit-inspector.ts` (local
development only). Always pass `enableInspector` as a boolean: CopilotKit turns
it on by default in development.
