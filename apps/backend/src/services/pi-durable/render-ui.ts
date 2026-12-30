import {
  A2UI_VERSION,
  GENERATIVE_UI_ACTIVITY_TYPE,
  GENERATIVE_UI_RENDER_TOOL,
  generativeUISurfaceMessageId,
  getOperationKind,
  getOperationSurfaceId,
  type A2UIOperation,
  type GenerativeUIRejectedOperation,
  type GenerativeUISurfaceContent
} from "@copilotkit/shared";
import {
  GENERATIVE_UI_CATALOG_ID,
  GENERATIVE_UI_TARGETS,
  MAX_RENDER_UI_ARGS_CHARS,
  MAX_RENDER_UI_OPERATIONS,
  type GenerativeUiTarget
} from "@cogniplane/shared-types";
import { z } from "zod";

export { GENERATIVE_UI_RENDER_TOOL };

const id = z.string().min(1).max(200);
const components = z.array(z.object({ id, component: id }).passthrough()).min(1).max(200);
const payload = z.object({ surfaceId: id });
const operationSchemas = {
  createSurface: z.object({
    version: z.literal(A2UI_VERSION),
    createSurface: payload
      .extend({
        catalogId: z.literal(GENERATIVE_UI_CATALOG_ID).optional(),
        components: components.optional(),
        dataModel: z.record(z.string(), z.unknown()).optional(),
        sendDataModel: z.boolean().optional(),
        metadata: z.record(z.string(), z.unknown()).optional()
      })
      .strict()
  }).strict(),
  updateComponents: z.object({ version: z.literal(A2UI_VERSION), updateComponents: payload.extend({ components }).strict() }).strict(),
  updateDataModel: z.object({
    version: z.literal(A2UI_VERSION),
    updateDataModel: payload
      .extend({ path: z.string().optional(), value: z.unknown() })
      .strict()
      .refine((v) => Object.hasOwn(v, "value"))
  }).strict(),
  deleteSurface: z.object({ version: z.literal(A2UI_VERSION), deleteSurface: payload.strict() }).strict()
};

export const renderUiArgsSchema = z
  .object({
    target: z.unknown().optional().describe(
      "A target that the browser guide lists. Updates keep the target of the createSurface."
    ),
    operations: z.unknown().optional().describe(
      `An array of A2UI ${A2UI_VERSION} operations. Create a surface before updating it. At most ${MAX_RENDER_UI_OPERATIONS} operations.`
    )
  })
  .passthrough();

export const RENDER_UI_TRANSPORT_DISABLED = "Browser UI transport is not enabled for this turn.";

export type RenderUiCall = {
  id: string;
  input: unknown;
  status: "streaming" | "ready" | "error";
  output?: string;
};

export type RenderUiActivity = {
  id: string;
  role: "activity";
  activityType: typeof GENERATIVE_UI_ACTIVITY_TYPE;
  content: GenerativeUISurfaceContent;
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isGenerativeUiTarget(value: unknown): value is GenerativeUiTarget {
  return (GENERATIVE_UI_TARGETS as readonly unknown[]).includes(value);
}

const CALL_ERROR_PREFIX = "error:";

export function isCallErrorSurface(surfaceId: string): boolean {
  return surfaceId.startsWith(CALL_ERROR_PREFIX);
}

function parseInput(input: unknown): unknown {
  if (typeof input !== "string") return input;
  try {
    return JSON.parse(input);
  } catch {
    return null;
  }
}

type SurfaceState = {
  known: Set<string>;
  created: Set<string>;
  targets: Map<string, GenerativeUiTarget>;
  activities: Map<string, RenderUiActivity>;
};

export class RenderUiTurn {
  private readonly calls = new Map<string, RenderUiCall>();
  private completed?: { calls: RenderUiCall[]; state: SurfaceState };

  constructor(private readonly replyId: string) {}

  set(call: RenderUiCall): void {
    this.calls.set(call.id, call);
  }

  result(callId: string): { rendered: string[]; rejected: GenerativeUIRejectedOperation[] } {
    return this.build().results.get(callId) ?? { rendered: [], rejected: [] };
  }

  activities(): RenderUiActivity[] {
    return [...this.build().activities.values()];
  }

  /** Each activity stays at the call that created it, with all later updates applied. */
  activitiesByCall(): Map<string, RenderUiActivity[]> {
    const placements = new Map<string, RenderUiActivity[]>();
    this.build(placements);
    return placements;
  }

  /** A late provider ID or parallel call can change earlier placements. Only
   * reuse a contiguous, unchanged prefix with immutable, completed input. */
  streamActivities(ordered: RenderUiCall[]): RenderUiActivity[] {
    const calls = [...new Map(ordered.map((call) => [call.id, call])).values()];
    if (this.completed?.calls.some((old, index) => {
      const call = calls[index];
      return !call || old.id !== call.id || old.input !== call.input ||
        old.status !== call.status || old.output !== call.output;
    })) this.completed = undefined;

    const start = this.completed?.calls.length ?? 0;
    let end = start;
    while (end < calls.length && calls[end]!.status !== "streaming" && typeof calls[end]!.input === "string") end++;
    if (end > start) {
      const state = this.build(undefined, calls.slice(start, end), this.completed?.state);
      const prefix = calls.slice(0, end).map(({ id, status, input, output }) => ({ id, status, input, output }));
      this.completed = { calls: prefix, state };
    }
    const state = end === calls.length && this.completed
      ? this.completed.state
      : this.build(undefined, calls.slice(end), this.completed?.state);
    return [...state.activities.values()];
  }

  private build(
    placements?: Map<string, RenderUiActivity[]>,
    calls: Iterable<RenderUiCall> = this.calls.values(),
    base?: SurfaceState
  ) {
    const known = new Set(base?.known);
    const created = new Set(base?.created);
    const targets = new Map(base?.targets);
    const activities = new Map(base?.activities);
    function addActivity(key: string, callId: string, activity: RenderUiActivity) {
      activities.set(key, activity);
      if (!placements) return;
      const group = placements.get(callId);
      if (group) group.push(activity);
      else placements.set(callId, [activity]);
    }
    const results = new Map<string, { rendered: string[]; rejected: GenerativeUIRejectedOperation[] }>();
    for (const call of calls) {
      const input = parseInput(call.input);
      const rejected: GenerativeUIRejectedOperation[] = [];
      const rendered = new Set<string>();
      let invalid: string | undefined;
      const size = typeof call.input === "string" ? call.input.length : JSON.stringify(call.input ?? null).length;
      if (call.output === RENDER_UI_TRANSPORT_DISABLED) invalid = RENDER_UI_TRANSPORT_DISABLED;
      else if (size > MAX_RENDER_UI_ARGS_CHARS) invalid = `Arguments exceed ${MAX_RENDER_UI_ARGS_CHARS} characters`;
      else if (!record(input) || !isGenerativeUiTarget(input.target) || !Array.isArray(input.operations)) {
        invalid = `Expected target ${GENERATIVE_UI_TARGETS.map((target) => `"${target}"`).join(" or ")} and an operations array`;
      } else if (input.operations.length === 0 || input.operations.length > MAX_RENDER_UI_OPERATIONS) {
        invalid = `Use 1 to ${MAX_RENDER_UI_OPERATIONS} operations`;
      }
      if (invalid) {
        rejected.push({ index: 0, reason: invalid });
      } else {
        const { operations, target } = input as { operations: unknown[]; target: GenerativeUiTarget };
        for (const [index, raw] of operations.entries()) {
          const kind = getOperationKind(raw);
          const parsed = kind && kind !== "callRendererFunction" ? operationSchemas[kind].safeParse(raw) : undefined;
          if (!parsed?.success) {
            rejected.push({
              index,
              reason: `Use one supported ${A2UI_VERSION} surface operation with valid fields; renderer functions are disabled`
            });
            continue;
          }
          const surfaceId = getOperationSurfaceId(raw);
          let reason: string | undefined;
          if (kind === "createSurface" && created.has(surfaceId!)) {
            reason = "Surface id already used in this turn";
          } else if (kind !== "createSurface" && !known.has(surfaceId!)) {
            reason = "Create this surface in the current turn first";
          } else if (kind !== "createSurface" && targets.get(surfaceId!) !== target) {
            reason = `This surface has target "${targets.get(surfaceId!)}". Keep its target, or create a new surface`;
          }
          if (reason) {
            rejected.push({ index, reason });
            continue;
          }
          const ns = `turn:${this.replyId}:${surfaceId}`;
          if (kind === "createSurface") {
            known.add(surfaceId!);
            created.add(surfaceId!);
            targets.set(surfaceId!, target);
          }
          if (kind === "deleteSurface") known.delete(surfaceId!);
          const key = `surface:${surfaceId}`;
          let activity = activities.get(key);
          // A preview must never mutate a completed surface or an earlier event.
          if (activity && activity === base?.activities.get(key)) {
            const content = activity.content;
            activity = { ...activity, content: { ...content, operations: content.operations.slice(), rejected: content.rejected.slice() } };
            activities.set(key, activity);
          }
          if (!activity) {
            activity = {
              id: generativeUISurfaceMessageId(ns),
              role: "activity",
              activityType: GENERATIVE_UI_ACTIVITY_TYPE,
              content: {
                surfaceId: ns,
                target: targets.get(surfaceId!)!,
                catalogId: GENERATIVE_UI_CATALOG_ID,
                operations: [],
                status: call.status,
                rejected: []
              }
            };
            addActivity(key, call.id, activity);
          }
          const op = parsed.data as A2UIOperation;
          const operationPayload = (op as unknown as Record<string, Record<string, unknown>>)[kind!]!;
          activity.content.operations.push({ ...op, [kind!]: { ...operationPayload, surfaceId: ns } } as A2UIOperation);
          activity.content.status = call.status;
          rendered.add(surfaceId!);
        }
      }
      if (call.status === "error" && rejected.length === 0) {
        rejected.push({ index: 0, reason: "The UI tool did not complete successfully" });
      }
      if (rendered.size === 0 && (rejected.length > 0 || call.status === "error")) {
        const ns = `${CALL_ERROR_PREFIX}turn:${this.replyId}:${call.id}`;
        addActivity(`error:${call.id}`, call.id, {
          id: generativeUISurfaceMessageId(ns),
          role: "activity",
          activityType: GENERATIVE_UI_ACTIVITY_TYPE,
          content: {
            surfaceId: ns,
            target: "chat",
            catalogId: GENERATIVE_UI_CATALOG_ID,
            operations: [],
            status: "error",
            rejected
          }
        });
      }
      for (const surfaceId of rendered) {
        const content = activities.get(`surface:${surfaceId}`)!.content;
        content.rejected.push(...rejected);
        if (rejected.length > 0) content.status = "error";
      }
      results.set(call.id, { rendered: [...rendered], rejected });
    }
    return { known, created, targets, activities, results };
  }
}

export const RENDER_UI_INPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    target: {
      description: "A target that the browser guide lists. Updates keep the target of the createSurface."
    },
    operations: {
      type: "array",
      description: `An array of A2UI ${A2UI_VERSION} operations. Create a surface before updating it. At most ${MAX_RENDER_UI_OPERATIONS} operations.`
    }
  },
  additionalProperties: true
};

export const RENDER_UI_TOOL_DESCRIPTION =
  `Render or update a generative UI surface in the browser. Send A2UI ${A2UI_VERSION} operations targeting one of the surfaces listed in the browser UI guide.`;

export function executeRenderUiTool(
  replyId: string,
  priorCalls: readonly RenderUiCall[],
  currentCallId: string,
  args: Record<string, unknown>,
  enabled: boolean
): { output: string; isError: boolean } {
  if (!enabled) {
    return { output: RENDER_UI_TRANSPORT_DISABLED, isError: true };
  }
  const turn = new RenderUiTurn(replyId);
  for (const prior of priorCalls) turn.set(prior);
  turn.set({ id: currentCallId, input: args, status: "ready" });
  const result = turn.result(currentCallId);
  return {
    output: JSON.stringify(result),
    isError: result.rejected.length > 0
  };
}
