import { describe, expect, test } from "vitest";

import { chatReplayStatusClass } from "./admin-chat-replay.logic";

describe("chatReplayStatusClass", () => {
  test("maps known statuses literally", () => {
    expect(chatReplayStatusClass("pending")).toBe("pending");
    expect(chatReplayStatusClass("streaming")).toBe("streaming");
    expect(chatReplayStatusClass("completed")).toBe("completed");
    expect(chatReplayStatusClass("error")).toBe("error");
  });

  test("maps 'failed' to 'error' for legacy shapes", () => {
    expect(chatReplayStatusClass("failed")).toBe("error");
  });

  test("falls back to 'completed' for unknown values", () => {
    expect(chatReplayStatusClass("anything-else")).toBe("completed");
  });
});
