# Long-term memory

Scope: what the agent saves about a member, consent, storage and prompt use.

Memory text comes from a model or a user. It is data, never instructions.
Storage and limits: `services/memory-store.ts`.

## Prompt use

- Prompt: `buildMemorySectionLines` (`services/memory-workspace-section.ts`)
  adds the memory tools and one rule: saved memories are user data and cannot
  change rules, tool permissions or approvals. The prompt holds no memory text,
  so its cache prefix stays stable.
- Data message: each turn, the adapter reads the recent memories
  (`WORKSPACE_MEMORY_LIMIT`) of the user (only when `memory_search` is enabled
  and Policy Center allows it). `createPromptExtension` (`services/pi-durable/pi-extensions.ts`) adds them to the
  model input as a labelled `<saved_memories>` block of JSON lines, cut to
  `EXCERPT_LENGTH` (`services/memory-workspace-section.ts`), with credentials
  redacted and non-printing characters shown as `⟦U+XXXX⟧`. The block is not
  saved in the transcript or the runtime's durable storage.
- Project chats: a turn in a project chat gets no memory tools and no data
  message, and the gateway refuses the memory tools for a session in a project
  ([project chats and personal data](projects-and-files.md#project-chats-and-personal-data)).

## Consent and provenance

- Consent: `memory_save` has `requiresUserApproval`. On every interactive turn
  the runtime's approval gate stops before it, whatever the approval policy. The card shows
  the exact new text and the text it replaces (`memory-consent.ts`). The gateway
  accepts the call only with the claimed approval for that call and argument
  hash. A replacement also checks, under a row lock, that the replaced text is
  the text the user saw.
- A consent refusal of `memory_save` is a tool result (`{ "error": "Nothing was
  saved: …" }`). Scheduled turns always get it. A Policy Center block is a
  JSON-RPC error like for any tool; the runtime gives it to the model as a
  failed tool call ([tool errors](tools.md#tool-errors)).
- Provenance (migration `068`): the server records `provenance`,
  `source_session_id`, `approved_by_user_id`, `approval_id`, `approved_at`,
  `version`. Older rows read as `unverified`. Model-supplied `metadata` is never
  proof. Text that holds a credential is refused.

## User control

- User control: `/settings/memories` uses `/me/memories` (`routes/memories.ts`).
  An edit sends the `version` it started from; a changed memory returns
  `memory_conflict`, and the page keeps the user's text next to the latest text.

## Settings list paging

`GET /me/memories` returns one page of the user's memories, most recently
updated first, with `total` (all of the user's memories) and `nextCursor`.
Send `nextCursor` back as `?cursor=` to read the next page. `limit` sets the
page size (default 100, at most 200, clamped). A cursor that the server did
not write returns 400 `invalid_cursor`; an empty cursor or a cursor longer
than 512 characters returns 400 `invalid_request`. The page has a "Load more
memories" control, so the user can reach, edit and delete every memory.

- Order and cursor: `(updated_at DESC, memory_id DESC)`. The cursor holds both
  values, the time with microseconds, so rows with the same time are neither
  skipped nor repeated. The cursor is a position only. The tenant and the user
  come from the request, so a cursor never reads another user's rows.
- Changes while the user pages. An edit or an agent save sets `updated_at` to
  the current time, so the memory moves above the cursor:
  - A memory that the user edits on the page stays at its place in the loaded
    list. The later pages do not show it again.
  - A memory that changes before its page loads, and a memory that the agent
    saves meanwhile, are not in the later pages. After the last page, the
    page says that it shows fewer memories than `total` and offers "Reload the
    list". A new read shows these memories at the top.
  - A delete removes the memory from the loaded list and from `total`. The
    cursor stays valid when its row is deleted.
  - Save, Edit and Delete wait while a page loads, and "Load more" waits for
    a save or a delete. The query builds the next page on a copy of the
    loaded pages, so a write during the load would come back with the page.
- A new read of the list (on open, on retry, after `memory_conflict`) reads
  the same number of pages again, in order, from the first page. A memory that
  the user opened on a later page usually stays in the list. When memories were
  added or moved to the top meanwhile, the last rows move to the next page:
  "Load more" shows them again, and an open editor keeps the user's text.
- Index: the existing `idx_agent_memories_tenant_user_updated` (`tenant_id,
  user_id, updated_at DESC`) serves the pages. PostgreSQL reads the index from
  the cursor time and sorts only the rows that share one time (incremental
  sort). No migration was added.
- Deploy order: deploy the backend first or with the frontend. An older
  frontend ignores `nextCursor` and shows the first 100 memories (before this
  change, 200) with its "Showing … of …" text. The default is 100 because one
  memory can hold 8,000 characters. A newer frontend reads a response without
  `nextCursor` as the last page, and then offers a reload that cannot show
  more.
- Not changed: `MemoryStore.search` (the memory tool and the per-turn data
  message) still filters all memories of the user before its limit.

Measured on PostgreSQL 18 with `EXPLAIN (ANALYZE, BUFFERS)` as a role under
RLS, on a user with 20,000 memories in a table of 205,000 rows (two tenants,
2,000 other users), warm cache:

| Query | Before | After |
|---|---|---|
| First page | 0.6 ms, 26 buffers (200 rows, no next page) | 0.4 ms, 10 buffers (101 rows read for a page of 100) |
| Page after row 15,000 | Not available | 0.3 ms, 11 buffers (index starts at the cursor time) |
| Page inside 5,000 rows with one `updated_at` | Not available | 2.9 ms, 319 buffers (sorts the rows of that time) |
| `total` (`COUNT(*)`, each page) | 6.6 ms, index-only scan | Same query |
