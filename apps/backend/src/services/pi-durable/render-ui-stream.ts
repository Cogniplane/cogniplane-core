import { EventType, type ActivityDeltaEvent, type BaseEvent } from "@ag-ui/core";
import { A2UI_VERSION, GENERATIVE_UI_ACTIVITY_TYPE, RenderUIArgsStream } from "@copilotkit/shared";
import { MAX_RENDER_UI_ARGS_CHARS } from "@cogniplane/shared-types";
import {
  GENERATIVE_UI_RENDER_TOOL,
  isCallErrorSurface,
  isGenerativeUiTarget,
  RenderUiTurn,
  type RenderUiActivity,
  type RenderUiCall
} from "./render-ui.js";

type StreamCall = RenderUiCall & {
  scanner?: RenderUIArgsStream;
  operations?: unknown[];
  name?: string;
  claimed?: boolean;
  oversized?: boolean;
  modelCallId?: string;
  order: number;
  index: number;
};

/** Send the first snapshot immediately. Within one event-loop turn combine
 * consecutive patches for the same surface, in order, before replay and SSE.
 * Every other event (including errors and run completion) flushes the batch. */
export function batchUiDeltas(emit: (event: BaseEvent) => void): (event: BaseEvent) => void {
  let pending: ActivityDeltaEvent | undefined;
  let scheduled: NodeJS.Immediate | undefined;
  const flush = () => {
    if (!pending) return;
    if (scheduled) clearImmediate(scheduled);
    scheduled = undefined;
    const event = pending;
    pending = undefined;
    emit(event);
  };

  return (event) => {
    if (event.type !== EventType.ACTIVITY_DELTA ||
        (event as ActivityDeltaEvent).activityType !== GENERATIVE_UI_ACTIVITY_TYPE) {
      flush();
      emit(event);
      return;
    }
    const delta = event as ActivityDeltaEvent;
    if (pending && (pending.messageId !== delta.messageId || pending.patch.length + delta.patch.length > 32)) {
      flush();
    }
    if (pending) {
      pending.patch.push(...delta.patch);
    } else {
      pending = { ...delta, patch: [...delta.patch] };
      scheduled = setImmediate(flush);
    }
  };
}

export class RenderUiStream {
  private readonly calls = new Map<string, StreamCall>();
  private readonly emitted = new Map<string, string>();
  private readonly previous = new Map<string, RenderUiActivity>();
  private readonly modelOrder = new Map<string, number>();
  private readonly callKeysByIndex = new Map<string, string>();
  private nextOrder = 0;

  private orderedCalls(): StreamCall[] {
    return [...this.calls.values()].sort((a, b) => a.order - b.order || a.index - b.index);
  }

  private readonly turn: RenderUiTurn;

  constructor(replyId: string) {
    this.turn = new RenderUiTurn(replyId);
  }

  priorCompletedCalls(): RenderUiCall[] {
    return this.orderedCalls()
      .filter((entry) => entry.name === GENERATIVE_UI_RENDER_TOOL && entry.claimed && entry.status !== "streaming")
      .map(({ id, input, status, output }) => ({ id, input, status, output }));
  }

  push(modelRun: string, chunks: unknown[]): BaseEvent[] {
    let changed = false;
    for (const raw of chunks) {
      if (!raw || typeof raw !== "object") continue;
      const chunk = raw as { id?: string; index?: number; name?: string; args?: string };
      const indexKey = `${modelRun}:index:${chunk.index ?? 0}`;
      const key = chunk.id ? `${modelRun}:id:${chunk.id}` : this.callKeysByIndex.get(indexKey) ?? indexKey;
      let call = this.calls.get(key);
      if (!call && chunk.id) {
        const unnamed = this.calls.get(indexKey);
        if (unnamed && !unnamed.modelCallId) {
          call = unnamed;
          this.calls.delete(indexKey);
          this.calls.set(key, call);
        }
      }
      if (!call) {
        if (!this.modelOrder.has(modelRun)) this.modelOrder.set(modelRun, this.nextOrder++);
        call = {
          id: key,
          input: null,
          status: "streaming",
          scanner: new RenderUIArgsStream(),
          operations: [],
          order: this.modelOrder.get(modelRun)!,
          index: chunk.index ?? this.calls.size
        };
        this.calls.set(key, call);
      }
      if (chunk.id) call.modelCallId = chunk.id;
      this.callKeysByIndex.set(indexKey, key);
      const newlyNamed = call.name !== GENERATIVE_UI_RENDER_TOOL && chunk.name === GENERATIVE_UI_RENDER_TOOL;
      if (chunk.name) call.name = chunk.name;
      if ((call.name !== undefined && call.name !== GENERATIVE_UI_RENDER_TOOL) || call.oversized) continue;
      if (!chunk.args && !(call.name === GENERATIVE_UI_RENDER_TOOL && call.operations!.length > 0)) continue;
      const remaining = MAX_RENDER_UI_ARGS_CHARS + 1 - call.scanner!.text.length;
      const result = call.scanner!.push((chunk.args ?? "").slice(0, remaining));
      if (call.scanner!.text.length > MAX_RENDER_UI_ARGS_CHARS) {
        call.oversized = true;
        call.input = call.scanner!.text;
        call.status = "error";
        changed = true;
        continue;
      }
      call.operations!.push(...result.newOperations);
      if (
        call.name === GENERATIVE_UI_RENDER_TOOL &&
        isGenerativeUiTarget(result.target) &&
        call.operations!.length > 0 &&
        (call.input === null || newlyNamed || result.newOperations.length > 0)
      ) {
        call.input = { target: result.target, operations: call.operations };
        changed = true;
      }
    }
    return changed ? this.snapshots() : [];
  }

  start(id: string, input: string, modelCallId?: string): BaseEvent[] {
    const canonical = (text: string) => {
      try {
        return JSON.stringify(JSON.parse(text));
      } catch {
        return text;
      }
    };
    const call =
      (modelCallId
        ? this.orderedCalls().find(
            (entry) =>
              entry.name === GENERATIVE_UI_RENDER_TOOL && !entry.claimed && entry.modelCallId === modelCallId
          )
        : undefined) ??
      this.orderedCalls().find(
        (entry) =>
          entry.name === GENERATIVE_UI_RENDER_TOOL &&
          !entry.claimed &&
          entry.scanner &&
          canonical(entry.scanner.text) === canonical(input)
      );
    if (call) {
      call.id = id;
      call.input = input;
      call.claimed = true;
      call.status = "streaming";
    } else {
      this.calls.set(`tool:${id}`, {
        id,
        input,
        status: "streaming",
        name: GENERATIVE_UI_RENDER_TOOL,
        claimed: true,
        order: this.nextOrder++,
        index: 0
      });
    }
    return this.snapshots();
  }

  end(id: string, failed: boolean, output?: string): BaseEvent[] {
    const call = this.orderedCalls().find((entry) => entry.id === id);
    if (!call) return [];
    call.status = failed ? "error" : "ready";
    call.output = output;
    return this.snapshots();
  }

  finish(): BaseEvent[] {
    for (const [key, call] of this.calls) {
      if (!call.claimed) this.calls.delete(key);
      else if (call.status === "streaming") call.status = "error";
    }
    return this.snapshots(true);
  }

  private snapshots(final = false): BaseEvent[] {
    const activities = this.turn.streamActivities(this.orderedCalls().filter(
      (call) => call.name === GENERATIVE_UI_RENDER_TOOL && call.input !== null
    ));
    const currentIds = new Set(activities.map((activity) => activity.id));
    for (const [id, old] of this.previous) {
      if (currentIds.has(id)) continue;
      const remove = final || isCallErrorSurface(old.content.surfaceId);
      activities.push({
        ...old,
        content: {
          ...old.content,
          operations: remove
            ? [
                ...old.content.operations.filter((operation) => !("deleteSurface" in operation)),
                { version: A2UI_VERSION, deleteSurface: { surfaceId: old.content.surfaceId } }
              ]
            : [],
          status: remove ? "ready" : "error",
          rejected: []
        }
      });
    }
    const events: BaseEvent[] = [];
    for (const activity of activities) {
      const previous = this.previous.get(activity.id);
      if (previous === activity) continue;
      const serialized = JSON.stringify(activity.content);
      if (this.emitted.get(activity.id) === serialized) continue;
      this.emitted.set(activity.id, serialized);
      this.previous.set(activity.id, activity);
      events.push(appendDelta(previous, activity) ?? {
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId: activity.id,
        activityType: activity.activityType,
        content: activity.content
      } as BaseEvent);
    }
    return events;
  }
}

// Send a full snapshot on creation, correction, withdrawal or failure. Only
// append to an exact prefix, since a provider can revise its streamed input.
function appendDelta(previous: RenderUiActivity | undefined, activity: RenderUiActivity): ActivityDeltaEvent | undefined {
  const before = previous?.content;
  const after = activity.content;
  if (!before || before.target !== after.target || before.rejected.length || after.rejected.length ||
      before.operations.length === 0 || before.operations.length > after.operations.length ||
      after.status === "error" || before.status === "error") return;
  // A single create followed by its ready status stays self-contained.
  if (after.operations.length === 1) return;
  const patch: ActivityDeltaEvent["patch"] = [];
  for (const [index, op] of before.operations.entries()) {
    const next = after.operations[index];
    if (op !== next && JSON.stringify(op) !== JSON.stringify(next)) return;
  }
  for (const value of after.operations.slice(before.operations.length)) {
    if ("deleteSurface" in value) return;
    patch.push({ op: "add", path: "/operations/-", value });
  }
  if (before.status !== after.status) patch.push({ op: "replace", path: "/status", value: after.status });
  if (patch.length) return {
    type: EventType.ACTIVITY_DELTA, messageId: activity.id, activityType: activity.activityType, patch
  };
}
