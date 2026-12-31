# Agent runtime

Scope: the in-process Pi Durable runtime, session types and turn lifecycle,
durable wakeups, the streaming contract, and the scheduler. The sandbox is in
[sandbox](sandbox.md). [Configuration](../configuration.md) owns the defaults of
the environment variables named here.

## Runtime adapter and harness

- `PiDurableRuntimeAdapter`
  (`services/pi-durable/pi-durable-runtime-adapter.ts`) implements
  `RuntimeAdapter`. It is the only runtime. It runs each turn on an in-process
  `@earendil-works/pi-durable` `Harness` + `@earendil-works/pi-ai` provider
  facade (`createMeteredModels`, `services/pi-durable/metered-models.ts`) and
  synchronously maps `ConversationView` updates onto AG-UI `BaseEvent` frames
  through `PiLiveToAguiBridge` (`services/pi-durable/pi-live-agui-bridge.ts`).
- Cogniplane extensions (`services/pi-durable/pi-extensions.ts`) compose each
  turn:
  - Model: see [models](models.md). `createMeteredModels` enforces
    `requireExecution`, `requireLiveToolContext`, and `SpendingMeter` across
    root generations, subagents, and compaction.
  - State: see [Session types](#session-types).
  - Sandbox: `E2bWorkspace` (`services/pi-durable/workspace/e2b-workspace.ts`) when
    E2B is configured and the tenant allows command execution. Otherwise there is no sandbox and no
    `execute` tool, and file tools use `StateWorkspace`
    (`services/pi-durable/workspace/state-workspace.ts`), persisted in
    `CogniplaneVirtualFilesDoc`.
  - MCP tools: `GatewayMcpClient` (`services/pi-durable/gateway-mcp-client.ts`)
    calls the backend gateway over streamable HTTP and loads server catalogs
    lazily on the first turn of a session (reused across turns until a
    capability refresh). Servers load in parallel; a broken server drops only
    its own tools. A tool name that collides with a reserved built-in
    (`RESERVED_BUILTIN_TOOL_NAMES`) or with another server is dropped with a
    warning.
  - Approvals: `createApprovalsExtension` (`ToolTask` `beforeTool` hook +
    `StepApprovalSignal`) with in-memory single-use Policy Center proofs. See
    [approvals](approvals.md).
  - Skills: a read-only `/skills/` library mounted through `CompositeWorkspace`.
    See [skills](skills.md).
- Subagents: `createSubagentExtension` runs isolated child conversations via the
  `task` tool; every guard and approval hook applies to subagents too, while
  root-only `render_ui` and transient root prompt/image injection stay on the
  root conversation.
- The system prompt is built at session start: tenant developer instructions,
  the memory tool rule, and skill names and descriptions. Project instructions,
  saved memories, generative-UI context and the images of the turn
  ([image input](projects-and-files.md#image-input)) enter the model input
  through `createPromptExtension` (`beforeRequest`), not through the system
  prompt, so they are never persisted to durable storage.

## Session types

| | Normal chat | Project chat |
|---|---|---|
| Durable state | `PostgresDurableStorage` (`pi_durable_*` tables in `public` under RLS, keyed by `(tenant_id, session_id)`) | Ephemeral in-memory `MemoryStorage` per turn; each turn rebuilds history from saved user and assistant messages |
| Runtime | Kept between turns until idle teardown or invalidation | New runtime for each turn, under the identity of the member who sends it |
| Sandbox binding | Sandbox id saved; any replica reconnects while it exists; archive, delete, purge and a security change of the owner's account kill it ([sandbox](sandbox.md#e2b-sandbox)) | Not saved; disposing the runtime kills its sandbox |
| Workspace files | Kept across turns while the sandbox exists (or in `CogniplaneVirtualFilesDoc` when sandbox is off) | Kept for one turn only |
| Personal skills and defaults | Yes | No |
| Saved memories, own chats, personal connections and credentials | Yes | No ([project chats and personal data](projects-and-files.md#project-chats-and-personal-data)) |
| History authorship | Not labelled | Each rebuilt user message has a server-written author label |

A project chat gives each turn its own runtime, runtime token and sandbox, also
when the same member sends two turns in a row. So the files of a turn are gone
at the next turn:

- When command execution is on, the workspace note in the system prompt tells
  the model (`workspaceLifetime: "turn"`).
- When the saved tool results show that the previous turn ran `write_file`,
  `edit_file` or `execute`, the first turn of the new runtime shows a
  `Workspace reset` notice (`previousTurnWithWorkspaceWrites`,
  `pi-durable-runtime-adapter.ts`). The check reads the saved transcript, so
  it works on every replica and after an idle teardown. A reset notice that an
  administrator action queued replaces it.
- Limits: there is no notice when the previous turn has no saved tool results,
  wrote files only through a subagent (subagent tool calls are not saved), or
  failed before its run started.

## Durable storage and wake worker

- Pi Durable storage (migration `107`, legacy `deep_agents` schema dropped in
  migration `108`, wake hardening in migration `109`, publication state in
  migration `110`): `pi_durable_sessions`
  and its seven child tables (`pi_durable_record_ids`,
  `pi_durable_conversations`, `pi_durable_entries`, `pi_durable_tasks`,
  `pi_durable_submissions`, `pi_durable_documents`,
  `pi_durable_document_revisions`) in `public` implement
  `@earendil-works/pi-durable` `Storage` per `(tenant_id, session_id)` under
  `FORCE ROW LEVEL SECURITY` on the shared `app_user` pool
  (`services/pi-durable/postgres-durable-storage.ts`).
- Warm per-session `Harness` reuse: for consecutive turns on the same replica,
  `PiDurableRuntimeAdapter` keeps the session's `Harness` and
  `PostgresDurableStorage` warm and validates `pi_durable_sessions.next_seq`
  before reusing it. If another replica or the wake worker committed in between,
  the stale `Harness` is closed and reopened cleanly, and virtual workspace
  files (`CogniplaneVirtualFilesDoc`) are re-hydrated including deletions.
  A new lease discards uncommitted file changes from the previous execution
  before it accepts uploads. This prevents a failed write or deletion from
  overwriting a newer change on another replica.
- The immutable rows of `pi_durable_entries` form the entry journal. Their
  commit sequences and the retained document revisions preserve ordering.
  Tasks and submissions store only their latest snapshots. One SQL statement
  writes the pending rows, session header and wake metadata. A document copy
  first flushes any pending source changes in the same transaction.
- A personal chat harness keeps a bounded copy of its committed state in
  Pi's `MemoryStorage`. It serves reads from
  this copy and uses the matching index to validate writes under the locked
  session header. PostgreSQL still checks the lease and commits each checkpoint
  before the harness gets its receipt. Only the accepted batches enter the copy.
  A sequence mismatch, a failed commit, a copy failure, or more than 128
  batches or 1 MiB of serialized writes disables the copy.
- On reopen, the harness can rebuild the copy from one PostgreSQL snapshot
  of the journal, conversations, document revisions and current records.
  The snapshot must match the header sequence and fit the limits. A session
  that cannot be replayed, including one with a retired latest-only document,
  uses indexed PostgreSQL reads. The wake worker always uses PostgreSQL.
- Idle teardown keeps the session's durable history. Permanent session deletion
  purges it via `PostgresDurableStorage.purgeSession`, and composite foreign
  keys cascade on session and tenant deletion.
- Durable wakeups (`PiDurableWakeWorker`,
  `services/pi-durable/pi-durable-wake-worker.ts`): opt-in background worker
  controlled by `PI_DURABLE_WAKE_WORKER_ENABLED` and polled every
  `PI_DURABLE_WAKE_POLL_INTERVAL_MS`.
  - Every `PostgresDurableStorage.commit` that persists a live task or
    submission atomically updates `wake_active` / `wake_at`,
    `wake_execution_id`, `wake_owner_security_version`, and `wake_model_id` in
    the same transaction so crash recovery does not depend on a trailing
    `setWake` write.
  - Discovery selects due personal sessions with
    `wake_active = true OR (wake_at IS NOT NULL AND wake_at <= now())` and
    `wake_retry_after IS NULL OR wake_retry_after <= now()` via read-only
    `SELECT` on `pi_durable_sessions` using `privilegedDb` (`maintenance_user`),
    excluding active/`stopping` executions, cancelled or security-stopped wake
    executions, disabled or rotated `accounts` accounts, users at a
    running-turn cap and sessions already running on this worker (both before
    the row limit), with round-robin per-tenant candidate selection.
  - Account security changes (`releaseAccountSandboxes`) and explicit stops
    (`stopAndGetOwner`) atomically clear `wake_active` and `wake_at` inside
    the same transaction in `session-execution-store.ts`. Product rule for
    interactive turns: sending a new interactive message supersedes any
    unfinished or parked prior run on that session; on cold open,
    `PiDurableRuntimeAdapter` settles it via `root.abort(..., { background:
    true })` (bounded by a 5s deadline, with model/tool contexts unbound so no
    cancelled side effects execute) before admitting the new prompt.
  - Each wake acquires a fenced `SessionExecutionStore` lease with
    `turnContext = "scheduled"` and the running-turn caps
    (`MAX_RUNNING_TURNS_PER_USER`, `MAX_RUNNING_TURNS_PER_TENANT`; the worker
    skips a capped user for 30 seconds and gives the slots to others) under
    `app_user` + RLS, aborts immediately if heartbeating loses the lease or the
    anchored lease deadline expires, verifies owner identity status and
    `security_version`, restores the saved `wake_model_id` through tenant
    model/key policy and `ModelSpendingStore` metering, binds a full
    `ToolExecutionContext` (`messageId: null`, `executionId`,
    `mcpServerSources`, `integrationAccounts`) before MCP catalog discovery,
    prepares E2B/MCP capabilities, and rejects approval-gated calls
    non-interactively. A wake does nothing for a session that is now in a
    project.
  - A wake retries a transient provider error durably (`WAKE_MODEL_RETRY`):
    the run sleeps, the wake stores `wake_at`, and a later wake continues it.
    Such an error does not count as a wake failure, even when Cogniplane
    classifies it as fatal (for example a 429). Pi keeps the retry in the
    conversation that made the call, so a 429 of a subagent shows as a
    sleeping task with a later wake time. A wake does not wait, or stops
    waiting, when Pi reports that no task can run now, so a sleeping task does
    not hold a worker slot.
  - Publication (`services/pi-durable/publication.ts`). For personal
    sessions, `pi_durable_sessions.publication` records what `messages`
    already shows: the last root entry, the last failed run
    (`pi.live.runFailure`), the session model usage (`Harness.usage()`), and
    the open interactive row. The usage includes subagents and failed calls
    that Pi recorded; a call that Stop cuts has no record. `metered-models.ts`
    writes a per-call cost into Pi's ledger and marks a call with no price, so
    its cost stays unknown. Every write locks that row and commits with the
    message rows it describes (`PostgresDurableStorage.publish`), so a crash
    cannot show output twice or lose it. One transaction reads at most 2,000
    root entries; more output goes out in more transactions.
    - Turn start (fenced): output that no one published yet is shown first,
      then the new turn's row becomes the open row. Usage with no new text
      waits for the turn's row. If this fails, the turn fails before it runs.
    - When a turn succeeds, the adapter checks the execution lease and saves
      the answer, usage and publication cursor in one transaction. If it fails,
      the wake stays due so a worker can retry. The stream writer still saves
      duration and the rich transcript.
    - A failed or stopped turn can settle usage after it loses the lease.
      If a newer execution replaced it, the cursor advances only over entries
      the old turn committed. The next publication records the usage.
    - Wake, when the run is no longer live (fenced): the text of completed
      root answers, the new usage, and, when the run failed for a reason other
      than `aborted` or `reset`, a fixed notice with status `error`. If a turn
      stopped before it recorded its end, recovery fills its open row even
      if automatic cleanup marked it interrupted. Stop and account revocation
      prevent recovery from restoring a cancelled answer. An already saved
      reply keeps its text and receives only missing usage. If the row is
      missing, recovery inserts a new row. Usage with no text goes on the
      newest assistant row. Only after this commit does the wake clear
      `wake_active`.
    - A session with no state starts after the seeded history
      (`CogniplaneSeedDoc`), so old replies are never published again. A
      session that migration `110` marked, or a state that is not valid,
      starts at what Pi holds then.
  - On worker shutdown, a lease deadline, Stop or a security change, a wake
    neither publishes nor writes its final wake state; the stored wake stays
    due, and Stop and security changes clear it in their own transaction.
  - Failures. A turn timeout continues on the next tick without counting as a
    failure only when the slice added a root entry (a model answer or a tool
    result). Other failures record exponential retry backoff
    (`wake_failure_count`, `wake_retry_after`, capped at
    `MAX_WAKE_FAILURES = 8`) under `app_user` + RLS. On exhaustion, one
    transaction clears the wake, resets the counter, writes a
    `runtime.wake.exhausted` system audit event, and writes a user-visible
    error message in `messages`; the adapter then logs an error.

### Write fence

A turn writes durable storage only while its execution holds the session lease.

- When a turn starts, the adapter copies its execution: tenant, session, user,
  execution id, owner and runtime id (`CheckpointWriteFence`), and passes it to
  `PostgresDurableStorage.open`. Every `commit` and `setWake` runs inside one
  RLS-scoped transaction on the shared `app_user` pool.
- The transaction sets the tenant once and locks the tenant and session rows.
  Then `lockExecutionForCheckpointWrite` locks the lease row `FOR SHARE` and
  checks that the execution is active and unexpired with the same owner, user
  and runtime. If the check fails, the write rolls back with `execution_stopped`.
  The writer locks the `pi_durable_sessions` row last. If the row is missing,
  the writer tries to create it and repeats the locking read.
- Guarantee: every change of the lease updates that row. A stop, a release, an
  expiry, the replacement in `acquire`, a security change and the revocation
  triggers all wait for a write in progress. A write that comes after the change
  waits for it, then fails. A write that passed the check before a change
  commits before it. After the change, no write of the earlier execution
  commits. A `stopping` lease writes nothing.
- Reads and `purgeSession` take no fence. Deletion runs after the session row is
  gone; deleting it also deletes the lease row, so a later write fails.
- Project sessions use ephemeral in-memory storage per turn and are not fenced.
  Their history comes from the saved transcript.
- Rolling upgrade: a backend of a release before migration `093` writes
  checkpoints with no fence. Its late writes are refused only after every
  backend runs this release ([operations](../operations.md#upgrade-to-execution-stopping-and-the-checkpoint-fence)).

## Sessions and turns

- Session routes (`routes/sessions.ts`): list, create, rename, `archive`,
  `restore` (from trash, else un-archive), delete (to trash; purge follows
  [retention](data.md#retention-and-deletion)), messages, connect, interrupt.
  Per-session capability selection: `routes/session-capabilities.ts`.
- A turn holds a session execution lease (`session_executions`,
  `SESSION_EXECUTION_LEASE_MS`, renewed by a heartbeat). A second turn on the
  same session gets `session_busy`: 429 when this replica runs the turn, 409
  when another replica holds the lease. `MAX_RUNNING_TURNS_PER_USER` and
  `MAX_RUNNING_TURNS_PER_TENANT` cap running turns (429 `running_turn_limit`).
  Interactive and [scheduled](#scheduler) turns take the same lease and count
  toward the same caps. The session list shows a session as running while its
  lease is active or stopping. The renewal and the other lease checks of a
  running turn use the turn control pool, not the app pool
  ([database pools](data.md#database-pools)).
- Project turns need effective editor or owner access. The database calculates
  the role from direct membership, organization visibility, named shares and
  team shares, including eligible subteams. Removing one grant keeps the turn
  active if another still permits editing. Removing the last editor grant
  stops the lease and expires its pending approvals in the same transaction.
  Restoring access permits a new turn. It cannot restart the old one.
- Interactive and scheduled turns share the lease code
  (`services/turn-execution.ts`): `TurnExecutionLease` takes the lease, renews
  it and releases it once, and `bindTurnToolContext` creates the turn's tool
  execution context. Each entry point keeps its own order around these steps:
  what it does when the lease is lost, and when it releases.
- The lease is the only rule for "a turn runs in this session". The local
  registries (`ActiveTurnsRegistry`, the adapter's turn set) only answer
  first on the replica that runs the turn. A session is busy
  (`sessionBusySql`, `session-execution-store.ts`) while its lease is `active`
  or `stopping` and not expired, or while it has a pending approval that has not
  expired. Turn admission, archive (also of a personal chat), capability edits,
  project skill changes, project archive and attaching a chat to a project read
  this rule. Delete of a personal chat does not wait: it stops the turn.
- A `stopping` lease has no authority (every authority check requires
  `active`), but it keeps the session busy until the owner releases it
  (`stopped`) or it expires.
- When an interactive turn loses its lease, its replica calls `abortSession`
  for that execution. This only asks the runtime to stop: it resolves when the
  runtime is disposed, and the turn's stream can still run then. The replica
  releases the lease when the request has ended: the stream and the final
  writes of the reply, or the setup, which stops at its next step. If the
  request does not end in `SESSION_EXECUTION_LEASE_MS`, the replica releases
  anyway. Then a newer turn can start while the old one still runs. The old
  turn cannot dispatch model or tool calls, and its checkpoint writes fail
  ([write fence](#write-fence)).
- `RUNTIME_IDLE_TIMEOUT_MS` (`idle-teardown.ts`) tears down an idle session
  runtime. When the timer fires during a pending `createSession` or an admitted
  turn, it arms again and does not tear down. It kills the sandbox only when no binding is saved (project chats); a
  bound sandbox stays until E2B expires it, and the next turn reconnects. The
  conversation resumes as in [Session types](#session-types).
- `RUNTIME_TURN_TIMEOUT_MS` aborts a stuck turn and is paused while an approval
  waits; `0` turns it off. Its relation to the other timeouts: [startup
  rules](../configuration.md#startup-rules).
- Error text (`clientSafeTurnFailureMessage` in
  `services/pi-durable/pi-durable-runtime-adapter.ts`):
  `ToolContextUnverifiedError` passes its message to the client.
  `GraphRecursionError` (the root agent reached its turn limit), and
  `ModelRefusalError` (the model refused the request) each have a fixed
  message. `ProviderHttpError` (only 4xx statuses, `classifyProviderError` in
  `services/pi-durable/metered-models.ts`) gets a fixed message for its status
  (401 or 403, 429, other 4xx). Other `Error` instances with a 4xx status pass
  their message, for example `ModelSpendingError` (402). All other errors get a
  generic message. `ToolContextUnverifiedError`,
  `ModelRefusalError` and `ProviderHttpError` are also found when wrapped in
  `cause`. A 4xx status does not prove that provider text is safe to show.
- A subagent uses the model context of its turn (`createMeteredModels` in
  `services/pi-durable/metered-models.ts`). A refusal, a spending refusal or a
  provider HTTP error in a subagent model call records the turn's
  `fatalError`, and Pi Durable ends the subagent run as a model error. The
  `task` tool then returns `Subagent did not complete (model_error).` as an
  error tool result. The turn stops sending events to the client at once, but
  the root run is not aborted: it can go on until it settles. Then the turn
  fails with the recorded error and its client text (above). In a durable wake
  turn, a subagent 429 that schedules a retry clears the error. When a subagent
  ends without an answer for another reason, the `task` tool returns
  `Subagent did not complete (<reason>).` and the main model continues. Read
  from the code; no test covers a refusal in a subagent.

### Turn finalization

`TurnTranscript` (`services/turn-transcript.ts`) finalizes interactive and
scheduled turns:

- It classifies the outcome as `completed`, `interrupted`, or `error`, and saves
  text and status first. If that write fails or updates no row, the turn cannot
  report success.
- Reasoning, plan, notices and tool results follow as best-effort writes.
  The writer batches queued updates to different tools and preserves each
  tool's update order. If a batch fails, it retries each row separately.
  An MCP App still needs its own confirmed write before publication.
- A tool call with no result can be stored as `in_progress` or `failed`
  (`turn-transcript.ts`, `message-store.ts`); how it shows: [tool
  cards](chat-ui.md#tool-cards).
- The SSE writer owns wire output, mid-turn checkpoints and MCP App events. It
  releases turn admission once, after finalization and before the terminal
  event.
- A mid-turn checkpoint saves `streaming` and the text so far. Before the final
  write, the writer waits for a checkpoint in flight for at most
  `CHECKPOINT_DRAIN_DEADLINE_MS` (`sse-stream-writer-agui.ts`). The store saves
  `pending` or `streaming` only on a row that has one of these statuses, so a
  checkpoint that arrives after the final write changes nothing.
- Finalization does not retry runtime or tool actions.

## Reconnect and stop

- `GET /sessions/:sessionId/connect` (`routes/sessions.ts`) gives the browser
  one ordered stream:
  1. saved history as a finished run;
  2. the running turn from its start;
  3. live events.

  The route captures the turn before it reads history. Replay is not safe when
  the local capture overflowed, the replay range is gone, or the saved reply
  does not match. Then the route sends the history with `activeTurn:
  "unavailable"`. The browser waits for the turn to end and loads the final
  state.
- The route and `POST /messages` register their stream in the app's
  `SseConnections` (`lib/sse-connections.ts`). The shutdown ends these streams
  after the turn drain, so an open stream cannot keep the HTTP server open
  ([shutdown](../operations.md#upgrade)). A stream of a turn on another replica
  then disconnects its bus reader. That turn continues, and the browser
  connects again.
- Turn events are also appended to a Redis stream per turn
  (`services/turn-coordination-bus.ts`, bounded by `MAX_EVENTS` and `MAX_BYTES`,
  with a key expiry), so a connection on another replica can replay a running
  turn. `services/turn-event-log.ts` redacts these events: it holds back text
  until a secret that spans several deltas is complete, and it replaces
  private-key blocks with `[REDACTED PRIVATE KEY]`. Text without whitespace,
  such as Chinese or Japanese, is released in parts, cut where no secret rule
  can match across the cut. Keep this when you change the replay path. No cut
  falls between a value and the text that its rule needs before it (a header
  name, `Bearer`, a key name): `secretSafeTextCutoff` in
  `lib/redact-secrets.ts` moves the cut before that text. A new rule of
  this kind must add its span there.
- `POST /sessions/:sessionId/interrupt` sets the lease to `stopping`. The
  replica that runs the turn sees the stop through dispatch authorization and
  its heartbeat, and dispatches no further model or tool call; a sandbox
  command already running continues ([sandbox](sandbox.md#sandbox-network)). A
  Redis stop channel makes this faster. The interrupt names the stopped
  execution, so a late stop does not stop a newer turn of the session. A new
  message gets `session_busy` until the old turn released the lease.
- Only a user who can edit the session stops its turn
  (`sessionExecutionAccessSql`). An organization admin gets 404 for another
  member's chat, also for a scheduled turn. To stop the model calls of such a
  turn, the admin closes its spending reservation
  ([recovery](model-spending.md#recovery)).
- A scheduled turn publishes no turn events. A connection during the run
  reports `activeTurn: "unavailable"`, and the browser loads the final state
  when the turn ends.

## Streaming contract

- `POST /messages` sends AG-UI `BaseEvent` values (`@ag-ui/client` schemas) as
  data-only SSE frames, with no `event:` lines.
- Cogniplane payloads (approvals, runtime notices, tool metadata and status, MCP
  Apps) are AG-UI `CUSTOM` events. `CogniplaneCustomEventSchema`
  (`packages/shared-types/src/schemas/custom-events.ts`) defines them; add new
  events there.
- A new event fails the backend build until each backend consumer handles
  it, and so decides where it is saved (`CUSTOM_EVENT_STORAGE` and
  `applyCustom` in `services/agui-turn-accumulator.ts`, `progressWriteOf` in
  `services/turn-transcript.ts`). The browser hook
  (`lib/agui/use-agui-custom-events.ts`) has a `default` branch, so it does not
  fail the build. Tool events go into the tool result rows,
  `runtime_notice` into the message's runtime notices, `approval_required` and
  the user message events into their own stores before they are sent;
  `turn_started` and `session_connection` describe the stream and are not
  saved. The backend and the browser read events with the shared schema and
  ignore a malformed or unknown one.
- `write_todos` updates `/plan` with `STATE_DELTA`.
- The route hijacks the reply, so it sets CORS headers itself with
  `isCorsOriginAllowed`.

## Scheduler

Users manage jobs on the page `/settings/scheduled-jobs` (API
`/me/scheduled-jobs`, `routes/settings.ts`: list, preview, create, update, runs,
delete). Limits: `SCHEDULED_JOB_CREATE_LIMIT_*` and
`SCHEDULED_JOB_MAX_ACTIVE_PER_USER`. The cap counts enabled jobs only,
because only they start turns; the number of paused jobs has no cap. So the
list returns pages ([job list](data.md#scheduled-job-list)). A job is personal,
or it runs in a project ([project schedules](#project-schedules)). The rules
below apply to both, unless they say otherwise.

- `services/scheduler-worker.ts` polls `scheduled_jobs` every
  `SCHEDULER_POLL_INTERVAL_MS` and runs each due job as an unattended agent
  turn. Many replicas can run the worker.
- A slot is one `next_run_at` value of a job. The claim
  (`UserSettingsStore.claimJob`) runs in one transaction as `app_user` in the
  job's tenant: it locks the due job row, writes a run row with the slot in
  `scheduled_for`, and moves `next_run_at` to the next slot. Only one replica
  gets the job. The next slot comes from the cron expression and the database
  clock (`clock_timestamp()`), so a worker clock that is late cannot write a
  slot that is due again.
- A unique index on `scheduled_job_runs (tenant_id, job_id, scheduled_for)`
  lets each slot have one run. A claim of a slot that already has a run writes
  no run and only moves `next_run_at` (`slot_taken`).
- One run of a job at a time. When the job has a `pending` run, the claim
  writes a `skipped` run for the slot (completed at once, with a fixed message)
  and moves to the next slot; no turn starts. A skipped slot does not run
  later, and it does not set `last_run_at`. A run left `pending` by a crash
  blocks the job until the stale-run sweep fails it (job timeout + abort grace +
  60 seconds), so the slots of that time are skipped.
- The worker links the run to its new session and writes the outcome, also
  when the session or the turn cannot start. Both writes change only a
  `pending` run (`attachJobRunSession`, `finishJobRun`). After a crash, the
  stale-run sweep marks the run `failed`. A late writer after the sweep changes
  nothing and writes no audit event, so each run has at most one
  `scheduler.job.run.*` event. The outcome, a failure-limit disable and their
  audit events commit together; the sweep writes each batch and its events in
  one transaction. A write that fails leaves the run `pending` for the sweep.
- A job delete removes its runs. The outcome of a run whose job was deleted is
  not saved and gets no `scheduler.job.run.*` event: the sweep can have written
  that run's event before the delete. So a run that was still running when its
  job was deleted has no outcome event; the delete has its
  `user.scheduled_job.deleted` event.
- Lock order is the job row, then its run rows: the claim, `finishJobRun` and a
  job delete (with its cascade) all take them in this order, so a finish and a
  delete do not deadlock.
- Limits: `SCHEDULER_MAX_CONCURRENT_JOBS`, `SCHEDULER_JOB_TIMEOUT_MS`,
  `SCHEDULER_MAX_CONSECUTIVE_FAILURES` (disables a failing job).
- Failure counter (`consecutive_failures`): `finishJobRun` updates it in the
  transaction of the outcome. A success sets it to 0; a failure that counts
  adds 1. These failures do not count: a turn limit or an unavailable limit
  store, an owner security change (before the turn, or a stop of the running
  turn), a failure after shutdown began (`refuseNewTurns`), and a job timeout before the
  runtime turn started. An owner edit sets the counter to 0 and adds 1 to
  `scheduled_jobs.revision`. A run keeps the revision of its claim; its outcome
  changes the counter only while the job has that revision.
- Auto-disable: the `finishJobRun` write that takes the counter to
  `SCHEDULER_MAX_CONSECUTIVE_FAILURES` also turns the job off, under the job
  row lock. No claim can start a run after that failure, and a delayed step of
  an older run cannot turn off a job that a newer run fixed. The auto-disable
  changes only a job that is on, so a job paused for a security change keeps
  its review prompt. The worker writes a `scheduler.job.disabled` event only
  when the finish turned the job off.
- Admission is the same as for an interactive turn, in this order: the session
  execution lease with the running-turn caps (`turn_context` is `scheduled` in
  memory only), then one unit of the daily turn quota
  (`TURN_QUOTA_PER_*_PER_DAY`). The `message_turn` rate limit applies to
  requests only. A refusal by a cap, the quota or an unavailable limit store
  fails the run with a fixed message, and the job runs again at its next time.
- The worker keeps the lease, renewed by its heartbeat, until the runtime abort
  ends, then releases it. The abort names the execution, so it does not stop a
  newer turn of the session. When the heartbeat loses the lease (a stop, a
  security change, an expiry), the worker aborts the runtime turn of that
  execution. The tool context of the turn names the execution too, so the
  gateway refuses its calls when the lease ends
  ([tools](tools.md#mcp-gateway)).
- At the job timeout the worker aborts the turn and waits at most the abort
  grace (`ABORT_SETTLE_GRACE_MS`, `scheduler-worker.ts`), also when the abort
  itself does not end. Then it frees the slot and stops renewing the lease, so
  the lease ends at its expiry. A lease that admission gets after the timeout is
  released at once.
- A scheduled runtime saves no sandbox record, so its disposal kills its
  sandbox. A later interactive turn on the session gets a new runtime.
- The owner can continue a scheduled session with `POST /messages`. While the
  scheduled turn runs, that message gets `session_busy`.
- Turn order (`UserSettingsStore.listDueJobs`): the free slots go to one due
  job per tenant in each round. The tenant whose last run started first goes
  first. In a tenant, members take turns in the same way. A member's own jobs
  go oldest due first. The claim records the run start (`last_run_at`), so the
  next list on any replica reflects committed claims. A replica can still
  use a list it read before another replica claimed a job, so dispatch order
  across replicas is not strict. The order counts runs, not run time,
  and a due job still waits for a free slot.
- A scheduled turn cannot pause for approval: an enforced Policy Center
  `require_approval` match is denied, and so is every call that needs user
  consent ([memory](memory.md)).
- A job keeps the owner's security version
  ([revocation](local-accounts.md#security-version-and-revocation)).
- No code reads `settings_snapshot_json`. A new or edited job stores `{}`, not
  a copy of the owner's [user settings](data.md#user-settings), so a large
  section cannot make every job row larger. A job that an earlier version
  saved keeps its snapshot until its next edit, and the API still returns the
  field as `settingsSnapshot`.
- An interrupted scheduled turn keeps its partial text with message status
  `interrupted`; the job run records `failed`. The run summary is a redacted
  prefix of the response (`scheduler-worker.ts`).
- Each run creates a session with `purpose = 'scheduled'`. After the run, the
  worker stops the runtime of that session. It keeps the session, its messages
  and its checkpoint thread, so a follow-up `POST /messages` continues from the
  scheduled turn. Retention deletes them later
  (`SCHEDULED_SESSION_RETENTION_DAYS`, [retention](data.md#retention-and-deletion)).
  The worker does not delete the thread itself: after a stop or a lease expiry,
  a new turn of the owner can use it, and no lock keeps that turn out during a
  delete.

### Project schedules

A job with a `projectId` (`scheduled_jobs.project_id`, migration `106`) runs in
that project. Each run is a turn in a new chat of the project, under the
identity of the member who created the job (the creator) and with the access
that the creator has to the project at that time. The run gets the limits of
an interactive project turn and the approval rule of a scheduled turn.

Save (`POST /me/scheduled-jobs` and `PUT /me/scheduled-jobs/:jobId`,
`UserSettingsStore`):

- A create with `projectId` needs editor or owner access to an active project,
  also for a job that is saved off. The answers are those of the project
  routes: 404 `project_not_found`, 403 `project_role_required`, 409
  `project_archived`.
- A job keeps its project. An update that names another project, or `null` for
  a project job, gets 409 `scheduled_job_project_fixed`. An update with no
  `projectId` keeps the project. The store edits only a job that has the
  project that the route read, so an edit cannot skip the access check of the
  job's project.
- An update that leaves a project job on checks the access again. An update
  that turns the job off needs no access, so the creator can always turn the
  job off.
- The organization rules of a personal job apply at each save:
  `SCHEDULED_JOB_CREATE_LIMIT_*` and `SCHEDULED_JOB_MAX_ACTIVE_PER_USER`. A
  project job counts toward the cap of its creator.
- The list returns `projectId`, and `projectName` only while the creator can
  read the project.
- The job form offers the projects of `GET /projects?editable=true`: the
  active projects where the member is an editor or owner. The save is the
  control; the list is a convenience.

Run (`SchedulerWorker.executeJob`):

- Access. The worker creates the chat with `ProjectStore.createSession`, and
  the turn takes its lease with `SessionExecutionStore.acquire`. Both check,
  under the project lock, that the creator is an editor or owner of the active
  project. During the turn, each lease renewal, each model and tool dispatch
  and each gateway call checks the role again
  (`sessionExecutionAccessSql`). The claim refuses a creator who left the
  tenant, as for a personal job.
- Organization policy. The turn compiles the runtime configuration of the tenant
  at that time, so the enabled tools, MCP servers and models are the current
  ones. Policy Center decides each tool call with the turn context `scheduled`.
  The running-turn caps and the daily turn quota count the turn for the creator.
- Project input. The worker reads what `POST /messages` reads for a project
  turn: the approval mode, the agent file mode, the instructions and a file
  snapshot with no selected file. The project file tools get the snapshot in
  the tool context, so the MCP gateway offers them to this turn
  (`isProjectToolUnavailableInTurn`, `routes/mcp.ts`). A personal scheduled
  turn has no project context and gets no project tool.
- No personal authority. The chat has a `project_id`, so the rule of
  [project chats](projects-and-files.md#project-chats-and-personal-data)
  applies to every member, also to the creator: no saved memories, no
  `read_skill_corpus`, no personal connections, no per-member MCP credentials,
  no personal skills. Organization MCP servers, tenant-enabled managed tools,
  project tools and project skills stay
  (`SessionStore.getRuntimeCapabilities`).
- Approvals. The turn cannot pause. The runtime denies each call that the
  project's approval mode gates (all calls in `manual` mode), each enforced
  Policy Center `require_approval` match and each call that needs user
  consent. The model gets the refusal as a tool result and the turn goes on.
- A worker with no project stores fails a project job with a fixed error. A
  project job never runs as a personal job.

Run outcomes:

| Case | Run | Job |
|---|---|---|
| The creator has no editor access to the project (no role, or a viewer role) | `failed`, fixed error (`PROJECT_STOP_RUN_ERRORS`). Before the turn: no model call, and no chat stays. During the turn: the lease ends, the worker stops the runtime, and the partial reply stays `interrupted` in the chat | Paused, `paused_reason = 'project_access'` |
| The project is archived when the run takes its chat or its lease | `failed`, fixed error, no chat stays | Paused, `paused_reason = 'project_archived'` |
| A turn limit, the daily quota or an unavailable limit store refuses the turn | `failed`, the fixed error of a personal job; no chat stays. Does not count toward the failure limit | Stays on; runs again at its next time |
| No model provider is available | The interval records a failure without creating a chat | The job stays enabled. The failure does not count toward automatic shutdown. |
| The creator left the tenant | No run: the claim refuses the job | Member removal pauses the job (`security_change`) |
| An organization connection has an expired or revoked credential | No special outcome. The upstream server refuses the call, the model gets a failed tool call, and the turn goes on ([tool errors](tools.md#tool-errors)); a server that fails at the start of the turn gives no tools. The run can complete without that data | Stays on |

- A pause for the project does not count toward
  `SCHEDULER_MAX_CONSECUTIVE_FAILURES`. It applies to the claimed revision of
  the job, and its `scheduler.job.disabled` event (with `projectId` and the
  reason) commits with it. Only the creator turns the job on again, with a save
  that passes the access check. A project restore alone does not.
- After a run that did not complete, the worker reads the access again
  (`UserSettingsStore.projectJobStop`) to record the cause. This read decides
  the recorded error and the pause only. The controls are the chat insert, the
  lease and the dispatch checks. The read comes before the lease release. A
  run that a security change of the creator's account refused keeps that
  cause, and the read does not run.
- A project cannot be archived while a turn holds a lease in it (409
  `project_busy`). So an archive lands before the run takes its lease, and the
  run then does not start, or after the run released it.
- The chat exists before the lease: the lease is a row of the chat. A run that
  is refused before it saves a message deletes its chat
  (`SessionStore.discardUnusedProjectRunChat`), so a job that a limit refuses
  at each slot adds no empty chats to the project. The delete applies only to
  a chat with no message, no file and no turn. A chat with a message stays,
  also the chat of a blocked prompt, which has the block notice. When the
  delete fails, the empty chat stays and an editor can move it to Trash.

Output and attribution:

- The chat has `purpose = 'scheduled'`, the name `[Scheduled] <job name>`, and
  the creator as its owner (`sessions.user_id`). The prompt and the reply are
  messages of the creator. Every member who can read the project reads the
  chat, and the project page lists it with the other chats
  (`PROJECT_CHAT_PURPOSES`, `routes/projects.ts`). An editor can continue it
  with `POST /messages`; that turn is a normal interactive project turn of
  that editor.
- A run writes to the project library only through `project_write_file` and
  `project_reconcile_conflict`, within the project's agent file mode. Each
  result is a draft that the creator's turn made. No run publishes, deletes or
  moves a file: a person promotes the draft
  ([projects](projects-and-files.md#projects)). These tools are not read-only,
  so an approval gate denies them: the run makes drafts only when no gate
  applies to the call.
- The audit events of the run (`scheduler.job.run.*`) have the creator as the
  user, the chat as the session, and `projectId` in the payload.
- The run row of a project job has no `summary`. The reply is project content,
  and the run list (`GET /me/scheduled-jobs/:jobId/runs`) is the creator's own
  list: the creator still reads it after the access to the project ended. The
  run row has the status, the fixed or classified error, the token counts and
  the chat id.
- Scheduled session retention does not delete the chat of a project run. It is
  project content: an editor moves it to Trash
  ([retention](data.md#retention-and-deletion)).

Overlapping runs and cancellation:

- One run of a job at a time, as for a personal job: a slot that comes due
  while the previous run is pending is `skipped`.
- Each run has its own chat, runtime and sandbox, so two jobs of one project,
  or a run and an interactive turn in another chat, run at the same time.
- An editor or owner of the project stops a running turn with
  `POST /sessions/:sessionId/interrupt` (the Stop control of the project
  page). A viewer cannot. The run records `failed` with the interruption
  message and counts as one failure; the job stays on.
- The creator turns the job off or deletes it on `/settings/scheduled-jobs`.
  A project owner has no control of another member's job: to stop it, the
  owner removes the creator's editor access or archives the project. Each
  pauses the job at its next run.

Limits:

- No project page lists the schedules of a project. Members see the runs as
  chats.
- A stop by another member counts toward the failure limit of the creator's
  job, as a stop by the owner does for a personal job.
- The file snapshot has no selected file, so a run reads library files with
  the project tools and cannot resolve a draft conflict (that needs a selected
  draft).
- Upgrade: a backend of an earlier release runs a project job as a personal
  job ([operations](../operations.md#upgrade-to-project-schedules)).

## Background workers

Every backend instance runs these; `app-bootstrap.ts` starts all but idle
teardown.

- `SCHEDULER_ENABLED=false` stops scheduled jobs.
- The scheduler worker still runs for the retention jobs and the storage cleanup
  queues (always on; `build-scheduler-worker.ts`).

| Worker | Code | Runs |
|---|---|---|
| Scheduler: jobs, session trash, scheduled session, project file and dataset snapshot retention, storage cleanup queues ([stored objects](data.md#stored-objects)) | `services/scheduler-worker.ts`, `build-scheduler-worker.ts` | Every `SCHEDULER_POLL_INTERVAL_MS` |
| Mail outbox | `services/mail/mail-outbox-worker.ts` | Every `MAIL_POLL_INTERVAL_MS` (`MAIL_CLEANUP_INTERVAL_MS` with email off; code constants) |
| Expired session execution leases, then replies left `pending` or `streaming` in a session that is not busy, with no write for `SESSION_EXECUTION_LEASE_MS` (`SessionExecutionStore.sweepOrphanedReplies`) | `app-bootstrap.ts` | At start, then every `SESSION_EXECUTION_HEARTBEAT_MS` |
| `runtime_sessions` rows of a process that is gone: the process renews the owner stamp of its rows, and the sweep terminates rows not renewed for `RUNTIME_OWNER_STALE_MS`, or rows with no owner (older versions) not updated for `UNOWNED_RUNTIME_STALE_MS`. A row whose runtime holds a lease stays. | `app-bootstrap.ts`, `runtime-session-store.ts` | At start, then every `RUNTIME_OWNER_HEARTBEAT_MS` |
| Stale approvals | `services/runtime/stale-approval-sweeper.ts` | At start, then every `APPROVAL_REQUEST_TTL_MS` |
| Stale assistant messages | `services/runtime/stale-message-sweeper.ts` | At start, then at its stale deadline |
| Idle session runtimes | `services/runtime/idle-teardown.ts` | Per session, after `RUNTIME_IDLE_TIMEOUT_MS` |
| Expired in-memory rate-limit entries | `app-bootstrap.ts` (`limits.sweepExpired`) | Every `RATE_LIMIT_SWEEP_INTERVAL_MS` |

Add a worker:

1. Claim rows with `FOR UPDATE SKIP LOCKED`, so that replicas do not take the
   same row (example: `services/mail/mail-outbox-worker.ts`).
2. Give it `start(intervalMs)` with an `unref()` timer, `stop()`, and
   `drain(budgetMs)` that waits for the running pass.
3. Start it in `app-bootstrap.ts`, and stop and drain it in the `preClose` hook
   there, so a shutdown does not cut a pass. Give the drain a stage in
   `SHUTDOWN_STAGE_MS` (`lib/shutdown-budget.ts`). Do not add a `preClose` hook
   in another module: Fastify runs it in registration order, before the drain
   starts, and outside the deadline. Give the pending work to
   `registerAppLifecycle` instead, as `passwordResets` does.

Cross-tenant claims use `privilegedDb` ([database roles](../database-roles.md)).

