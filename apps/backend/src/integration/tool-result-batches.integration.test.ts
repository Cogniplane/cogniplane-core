import { describe, expect, test } from "vitest";

import { MessageStore, type UpsertToolResultInput } from "../services/message-store.js";
import { adminDatabaseUrl, appPool } from "./support/database.js";
import { seedMembership, seedSession, seedTenant, seedUser } from "./support/fixtures.js";

describe.skipIf(!adminDatabaseUrl())("tool result batches under tenant RLS", () => {
  test("keeps insertion order, offsets and redaction across updates and rolls back a failed batch", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const store = new MessageStore(appPool());
    const { messageId } = await store.create({ tenantId, userId, sessionId, role: "assistant", status: "streaming", content: "" });
    const tool = (suffix: string, textOffset: number): UpsertToolResultInput => ({
      tenantId, userId, sessionId, messageId, toolResultId: messageId + suffix, textOffset,
      title: "Read", kind: "command", toolName: "read", status: "in_progress",
      command: null, cwd: null, server: null, exitCode: null, durationMs: null,
      input: "Bearer example-value-for-test-only", output: ""
    });
    const a = tool("z", 1);
    const b = tool("a", 4);
    await store.upsertToolResults([a, b]);
    await store.upsertToolResults([
      { ...b, status: "completed", output: "second" },
      { ...a, status: "failed", output: "Bearer example-value-for-test-only" }
    ]);
    const other = await seedTenant();
    await expect(store.upsertToolResults([a, { ...b, tenantId: other }])).rejects.toThrow("same message");
    await expect(store.upsertToolResults([a, b, a])).rejects.toThrow();
    const read = await store.listBySession(tenantId, sessionId, userId);
    const rows = read.messages[0]!.toolResults;
    expect(rows.map(({ toolResultId, textOffset, status }) => [toolResultId, textOffset, status])).toEqual([
      [a.toolResultId, 1, "failed"], [b.toolResultId, 4, "completed"]
    ]);
    expect(rows[1]!.output).toBe("second");
    expect(JSON.stringify(rows)).not.toContain("example-value-for-test-only");
  });
});
