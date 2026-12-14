# Approvals

Scope: native and Policy Center approvals, approval cards and the approval
proof. The gateway is in [tools](tools.md).

Native approvals and Policy Center approvals use one durable task pause
(`ToolTask` `beforeTool` + `StepApprovalSignal`), one `approvals` row, one AG-UI
event and one decision route.

- `resolveTurnApprovalSettings` (`runtime-contracts.ts`) decides the gate from
  `tenant_settings.approval_policy` and, in a project chat, the project's
  `approval_mode`:
  - `organization_default` and `automatic`: the tenant policy; `never` turns the
    gate off. `automatic` cannot weaken the tenant policy.
  - `manual`: the gate is on and read-only auto-approve is off, even when the
    tenant policy is `never`.
- `createApprovalsExtension` (`services/pi-durable/pi-extensions.ts`) evaluates
  `evaluateToolApprovalGate` (`services/pi-durable/approval-gate.ts`) for
  every call in a step. It covers:
  - all gateway tools, and the workspace built-ins in `MUTATING_BUILTIN_TOOLS`;
  - the built-ins in `READ_ONLY_BUILTIN_TOOLS`, when
    `auto_approve_read_only_tools` is off.
- With `auto_approve_read_only_tools` on, a managed server's tool skips native
  approval when the catalog marks it read-only. A proxy tool still requires
  native approval if it has the same name or sets `readOnlyHint`.
- When a step needs approval, `beforeTool` parks the tool tasks on
  `StepApprovalSignal`. The adapter saves an `approvals` row per gated call,
  emits the `CUSTOM` event `approval_required`, and signals the parked tasks
  after `POST /approvals/:approvalId/decision` (`{ decision: "approve" |
  "reject", rememberForTurn? }`).
- Step approval keys include the conversation id, so parallel subagent approvals
  stay apart.
- A decision and its audit event (`approval.approved` or `approval.rejected`)
  commit in one transaction (`ApprovalStore.resolve`) before the turn resumes.
  When the write fails, the route returns the error, the turn keeps waiting, and
  the user can decide again.
- Expiry: `APPROVAL_REQUEST_TTL_MS`. On expiry the row becomes `expired` and the
  audit event `approval.expired` is written in the same transaction
  (`ApprovalStore.expire`), a `runtime_notice` event
  (`approval-expired:<approvalId>`, `APPROVAL_EXPIRED_NOTICE_PREFIX` in
  shared-types) goes to the turn, and the graph resumes with a reject. The
  browser also reads the legacy prefix `policy-approval-expired:` in saved
  notices; the current backend does not send it. `stale-approval-sweeper.ts`
  expires rows after a process stops: each batch and its audit events commit
  together, and a failed batch stays `pending` for the next sweep.
- Approvals are step-atomic: if any call in a step is declined, expired or
  refused, sibling calls in that same step do not run and return a declined
  result.

## Tool calls and approval cards

- `PiLiveToAguiBridge` (`services/pi-durable/pi-live-agui-bridge.ts`) and
  `AguiTurnEmitter` (`services/pi-durable/agui-emitter.ts`) give each
  main-agent tool call a server id when the step's calls are observed. Models
  repeat call ids, so a model call id is never an identity. Cards, results
  (`tool_result_id`) and approvals use the server id.
- An approval links to a card only through `approvals.tool_call_id` (migration
  `085`), set from the HITL description of a main-agent interrupt. Delegated
  (subagent) interrupts get no link. Never link by `itemId`, tool name,
  arguments or position.
- Approval reads return public fields only, never proofs, payloads or runtime
  identity.
- The decision route answers from the `approvals` row, so each replica gives
  the same answer, also after a restart:
  - 200 `{ status: "resolved" }` when the caller decides an open approval, or
    when the caller already saved an equivalent decision. The repeated request
    does nothing more: it does not resume the turn again, write a second audit
    event or make a consumed proof usable again.
  - 409 `approval_conflict` when the caller already saved a different decision.
    "Allow for this turn" is part of the decision only when the approval allows
    turn scope (`approvalAllowsTurnScope`); a rejection ignores it.
  - 404 `approval_not_found` when the approval does not exist, belongs to
    another user or tenant, expired, or is pending but cannot be decided (its
    expiry passed or its turn lease ended). It is also 404 when the caller can
    no longer run a turn in the session, for example after the session is
    archived or the caller lost editor access (`ApprovalStore.getDecided`).
  - The replica that runs the turn gives the same answers. When its local
    check refuses the caller (for example, the turn lease stopped), it does
    not write a decision, but it reads the saved decision as other replicas do.
    That read does not resume the local wait; the wait reads the row itself.
- A native approval in a turn without an execution lease (`durableNative` off)
  also writes the row before the local wait resumes. When the write changes no
  row, the request reads the saved decision: a concurrent request can have
  saved one first, and that request resumes the wait. When no decision is
  saved, the local wait accepts the decision.
- In the browser (`use-agui-custom-events.ts`), a failed decision shows an error
  notice and enables the controls again. After a 404, 409 or 410, the browser
  reads the pending approvals again and shows that list.
- Tests: `pi-durable-runtime-adapter.test.ts` and
  `pi-durable-runtime.integration.test.ts` exercise step-atomic approvals and
  card linking end to end.

## Policy Center approval proof

- On an interactive turn, a `require_approval` match uses the same interrupt.
  The runtime keeps a proof (random approval id) in memory keyed by tool-call
  id. The proof never enters tool arguments, and a rebuilt runtime does not
  restore it.
- After approval, the runtime sends `policyApprovalId` in `_meta`. The gateway
  accepts it only when the row matches session, user, tool, server, tool context
  and the canonical argument hash (`policyArgsHash`, which ignores the transport
  keys at the argument root only).
- The gateway claims the approval once (`consumed_at`) before dispatch. A
  missing, rejected, expired, mismatched or used proof returns
  `PolicyBlockedError` (`-32004`). When the last context check before the
  action refuses the call ([tools](tools.md#mcp-gateway)), the approval stays
  used.
- Managed tools with `requiresUserApproval` use the same proof under stricter
  rules: [memory consent](memory.md).
