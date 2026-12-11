import { EventType, type BaseEvent } from "@ag-ui/client";
import { A2UI_VERSION, RenderUIArgsStream } from "@copilotkit/shared";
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

  constructor(private readonly replyId: string) {}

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
    const turn = new RenderUiTurn(this.replyId);
    for (const call of this.orderedCalls()) {
      if (call.name === GENERATIVE_UI_RENDER_TOOL && call.input !== null) turn.set(call);
    }
    const activities = turn.activities();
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
      const serialized = JSON.stringify(activity.content);
      if (this.emitted.get(activity.id) === serialized) continue;
      this.emitted.set(activity.id, serialized);
      this.previous.set(activity.id, activity);
      events.push({
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId: activity.id,
        activityType: activity.activityType,
        content: activity.content
      } as BaseEvent);
    }
    return events;
  }
}
