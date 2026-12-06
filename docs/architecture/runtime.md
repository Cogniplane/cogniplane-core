# Agent runtime

Scope: the in-process Deep Agents runtime, session types and turn lifecycle, the
streaming contract, and the scheduler. The sandbox is in [sandbox](sandbox.md).
[Configuration](../configuration.md) owns the defaults of the environment
variables named here.

## Runtime adapter and graph

- `DeepAgentsRuntimeAdapter`
  (`services/deep-agents/deep-agents-runtime-adapter.ts`) implements
  `RuntimeAdapter`. It is the only runtime. It builds a `createDeepAgent` graph
  per session on demand and runs each turn as a LangGraph `streamEvents` v2
  stream. `getAgentForModel` (`deep-agents-graph.ts`) caches the compiled graph
  by model, effort and spending metering; a capability refresh drops it.
- `deep-agents-graph.ts` builds the graph:
  - Model: see [models](models.md).
  - State: see [Session types](#session-types).
  - Sandbox: the E2B backend when the tenant allows command execution. Otherwise
    there is no sandbox and no `execute` tool, and file tools use the deepagents
    `StateBackend` (graph state).
  - MCP tools: `GatewayMcpClient` (one `@langchain/mcp-adapters` adapter per
    server) calls the backend gateway over streamable HTTP. Servers load in
    parallel; a broken server drops only its own tools. A tool name that
    collides with a deepagents built-in (`RESERVED_BUILTIN_TOOL_NAMES`) or with
    another server is dropped with a warning.
  - Approvals: an `interruptOn` map. See [approvals](approvals.md).
  - Skills: a read-only `/skills/` library. See [skills](skills.md).
- Subagents: deepagents does not add custom middleware to its default
  `general-purpose` subagent, so `deep-agents-graph.ts` redefines it. When you
  add a guard or middleware to the root agent, add it to that override too
  (`generativeUiContextMiddleware` and `turnImagesMiddleware` stay root-only on
  purpose).
- The system prompt is built at session start: tenant developer instructions,
  the memory tool rule, and skill names and descriptions. Project instructions,
  saved memories, generative-UI context and the images of the turn
  ([image input](projects-and-files.md#image-input)) enter the model input
  through middleware, not through the system prompt. They are not saved in the
  checkpoint.
- `deep-agents-graph.test.ts` pins the deepagents built-in tool names. A library
  update that changes them fails this test. Update the test and the reserved
  list together.

## Session types

| | Normal chat | Project chat |
|---|---|---|
| Graph state | Postgres checkpointer, `thread_id` = session id | In-memory checkpoints for the life of the runtime; each turn rebuilds history from saved user and assistant messages |
| Runtime | Kept between turns until idle teardown or invalidation | New runtime for each turn, under the identity of the member who sends it |
| Sandbox binding | Sandbox id saved; any replica reconnects while it exists; archive, delete, purge and a security change of the owner's account kill it ([sandbox](sandbox.md#e2b-sandbox)) | Not saved; disposing the runtime kills its sandbox |
| Workspace files | Kept across turns while the sandbox exists | Kept for one turn only |
| Personal skills and defaults | Yes | No |
| Saved memories, own chats, personal connections and credentials | Yes | No ([project chats and personal data](projects-and-files.md#project-chats-and-personal-data)) |
| History authorship | Not labelled | Each rebuilt user message has a server-written author label |

A project chat gives each turn its own runtime, runtime token and sandbox, also
when the same member sends two turns in a row. So the files of a turn are gone
at the next turn:

- When command execution is on, the workspace note in the system prompt tells
  the model (`workspaceLifetime: "turn"`, `deep-agents-graph.ts`).
- When the saved tool results show that the previous turn ran `write_file`,
  `edit_file` or `execute`, the first turn of the new runtime shows a
  `Workspace reset` notice (`previousTurnWithWorkspaceWrites`,
  `deep-agents-runtime-adapter.ts`). The check reads the saved transcript, so
  it works on every replica and after an idle teardown. A reset notice that an
  administrator action queued replaces it.
- Limits: there is no notice when the previous turn has no saved tool results,
  wrote files only through a subagent (subagent tool calls are not saved), or
  failed before its run started.

## Checkpointer

- `deep-agents-checkpointer.ts` runs LangGraph `PostgresSaver` in schema
  `deep_agents` on its own named `app_user` pool. `migrate.ts` creates the
  tables.
- The checkpoint tables have no tenant column and no RLS. Before any code reads
  or writes a checkpoint, it must resolve the session through the RLS-scoped
  `sessions` table and check access.
- Idle teardown keeps the thread. Permanent session deletion purges it.
- `deepagents` stores `messages` as deltas: a checkpoint holds a full copy only
  every 50 updates, and LangGraph rebuilds the list from the rows of
  `checkpoint_writes` of the earlier checkpoints
  (`getDeltaChannelHistory`). Read messages through the graph, not from
  `channel_values`. Delete the checkpoints of a thread only all together
  (`deleteThread`): a thread that lost earlier rows loses messages.

### Write fence

A turn writes checkpoints only while its execution holds the session lease.

- When a turn starts, the adapter copies its execution: tenant, session, user,
  execution id, owner and runtime id (`CheckpointWriteFence`). It passes the
  copy in the LangGraph `configurable` of every stream pass of the turn,
  including the resume after an approval (`CHECKPOINT_FENCE_KEY`,
  `deep-agents-agui-backend.ts`). LangGraph copies it into the config of every
  `put` and `putWrites`, also in subgraphs and subagents. A later turn on the
  same warm runtime has its own copy, so late work of an earlier turn keeps
  the earlier execution.
- `ExecutionFencedCheckpointSaver` runs each `put` and `putWrites` in one
  transaction. `PostgresSaver` sends most writes as one statement with no
  transaction of its own, and the others as its own transaction; the saver
  fences both (`fencedPool`). The first statement after `BEGIN` is
  `lockExecutionForCheckpointWrite` (`session-execution-store.ts`). It locks
  the lease row `FOR SHARE` and continues only if that execution is `active`,
  not expired, with the same owner, user and runtime. Otherwise the write rolls
  back with `execution_stopped`. A write with no fence, or for another thread
  than the session of its fence, fails before it connects.
- Guarantee: every change of the lease updates that row. A stop, a release, an
  expiry, the replacement in `acquire`, a security change and the revocation
  triggers all wait for a write in progress. A write that comes after the change
  waits for it, then fails. A write that passed the check before a change
  commits before it. After the change, no write of the earlier execution
  commits. A `stopping` lease writes nothing.
- Reads and `deleteThread` take no fence. Deletion runs after the session row is
  gone; deleting it also deletes the lease row, so a later write fails.
- Project sessions use an in-memory saver per runtime and are not fenced. Their
  history comes from the saved transcript.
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
- Error text (`clientSafeTurnFailureMessage`): `Error` instances with a 4xx
  status and `ToolContextUnverifiedError` (also when wrapped in `cause`) pass
  their message to the client. Other errors get a generic message;
  `GraphRecursionError` and `ModelRefusalError` (the model refused the request;
  also when wrapped in `cause`) each have a fixed one. A 4xx status does not
  prove that provider text is safe to show.
- A refusal in a subagent is not a turn error. deepagents returns a notice as
  the result of the `task` tool, with the category and the explanation from the
  provider. The main model uses it to continue, and the client gets it as a
  tool result. The fixed refusal text does not apply there.

### Turn finalization

`TurnTranscript` (`services/turn-transcript.ts`) finalizes interactive and
scheduled turns:

- It classifies the outcome as `completed`, `interrupted`, or `error`, and saves
  text and status first. If that write fails or updates no row, the turn cannot
  report success.
- Reasoning, plan, notices and tool results follow as best-effort writes.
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
list returns pages ([job list](data.md#scheduled-job-list)).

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
  store, a PII provider outage, an owner security change (before the turn, or
  a stop of the running turn), a failure after shutdown began
  (`refuseNewTurns`), and a job timeout before the runtime turn started. An
  owner edit sets the counter to 0 and adds 1 to `scheduled_jobs.revision`. A
  run keeps the revision of its claim; its outcome changes the counter only
  while the job has that revision.
- Auto-disable: the `finishJobRun` write that takes the counter to
  `SCHEDULER_MAX_CONSECUTIVE_FAILURES` also turns the job off, under the job
  row lock. No claim can start a run after that failure, and a delayed step of
  an older run cannot turn off a job that a newer run fixed. The auto-disable
  changes only a job that is on, so a job paused for a security change keeps
  its review prompt. The worker writes a `scheduler.job.disabled` event only
  when the finish turned the job off.
- Admission is the same as for an interactive turn, in this order: the session
  execution lease with the running-turn caps (`turn_context` is `scheduled` in
  memory only), the prompt PII check, then one unit of the daily turn quota
  (`TURN_QUOTA_PER_*_PER_DAY`). A blocked prompt spends no quota. The
  `message_turn` rate limit applies to requests only. A refusal by a cap, the
  quota or an unavailable limit store fails the run with a fixed message, and
  the job runs again at its next time.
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

## Background workers

Every backend instance runs these; `app-bootstrap.ts` starts all but idle
teardown.

- `SCHEDULER_ENABLED=false` stops scheduled jobs.
- The scheduler worker still runs for the PII scan drain (on by default), the
  retention jobs and the storage cleanup queues (always on;
  `build-scheduler-worker.ts`).
- Between ticks, the scheduler worker claims PII scan jobs for its free slots
  every `PII_CLAIM_INTERVAL_MS` (2 seconds, `scheduler-worker.ts`). The
  recovery of stalled scans stays on the tick ([PII](pii.md#scan-paths)).

| Worker | Code | Runs |
|---|---|---|
| Scheduler: jobs, PII scan jobs, session trash, scheduled session and project file retention, storage cleanup queues ([stored objects](data.md#stored-objects)) | `services/scheduler-worker.ts`, `build-scheduler-worker.ts` | Every `SCHEDULER_POLL_INTERVAL_MS` |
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

