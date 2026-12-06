import { DeltaChannel, messagesDeltaReducer, type BaseCheckpointSaver } from "@langchain/langgraph";
import type { BaseMessage } from "@langchain/core/messages";

type ThreadConfig = Parameters<BaseCheckpointSaver["getTuple"]>[0];

/**
 * The `messages` that a thread holds in its saver, as the next turn loads them.
 *
 * deepagents stores `messages` as deltas. Most checkpoints have no `messages`
 * value: LangGraph rebuilds the list from the last full copy and the writes of
 * the checkpoints after it. This helper does the same steps as LangGraph
 * (`channelsFromCheckpoint`), so a test must not read
 * `checkpoint.channel_values.messages` directly.
 */
export async function savedMessages(saver: BaseCheckpointSaver, config: ThreadConfig): Promise<BaseMessage[]> {
  const tuple = await saver.getTuple(config);
  if (!tuple) throw new Error("The thread has no checkpoint.");
  const spec = new DeltaChannel(messagesDeltaReducer);
  const values = tuple.checkpoint.channel_values;
  // A full copy (every 50 updates), or a thread from before the delta format.
  if (Object.hasOwn(values, "messages")) return spec.fromCheckpoint(values.messages as BaseMessage[]).get();
  const history = (await saver.getDeltaChannelHistory({ config: tuple.config, channels: ["messages"] })).messages;
  const channel = spec.fromCheckpoint(history?.seed as BaseMessage[] | undefined);
  channel.replayWrites(history?.writes ?? []);
  return channel.get();
}
