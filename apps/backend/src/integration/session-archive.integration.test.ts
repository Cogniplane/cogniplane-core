import { readFile } from "node:fs/promises";
import { describe, expect, test } from "vitest";
import { SessionStore } from "../services/session-store.js";
import { PostgresDurableStorage } from "../services/pi-durable/postgres-durable-storage.js";
import { adminDatabaseUrl, appPool, superuserPool } from "./support/database.js";
import { seedTenant, seedUser, seedSession, seedMessage, seedRuntimeSession, seedApproval } from "./support/fixtures.js";

describe.skipIf(!adminDatabaseUrl())("session archive persistence", () => {
  test("archive and restore retain messages and durable entries, filter lists, and enforce ownership", async () => {
    const tenant = await seedTenant();
    const foreignTenant = await seedTenant();
    const user = await seedUser();
    const foreignUser = await seedUser();
    const id = await seedSession(tenant, user);
    const messageId = await seedMessage(tenant, user, id);
    const store = new SessionStore(appPool());
    await superuserPool().query(
      "INSERT INTO pi_durable_sessions (tenant_id, session_id) VALUES ($1, $2)",
      [tenant, id]
    );
    await superuserPool().query(
      "INSERT INTO pi_durable_conversations (tenant_id, session_id, id, record) VALUES ($1, $2, 1, '{\"id\":1}')",
      [tenant, id]
    );
    await superuserPool().query(
      "INSERT INTO pi_durable_entries (tenant_id, session_id, id, conversation_id, commit_seq, record) VALUES ($1, $2, 2, 1, 1, '{\"id\":2,\"data\":\"preserved history\"}')",
      [tenant, id]
    );

    expect(await store.setArchived(foreignTenant, id, user, true)).toBeNull();
    expect(await store.setArchived(tenant, id, foreignUser, true)).toBeNull();
    const archived = (await store.setArchived(tenant, id, user, true))?.session;
    expect(archived).toMatchObject({ status: "archived", archivedAt: expect.any(String) });
    expect((await store.listPage(tenant, user)).sessions).toEqual([]);
    expect((await store.listPage(tenant, user, { status: "archived" })).sessions).toEqual([{
      ...archived,
      hasPendingApprovals: false,
      canEdit: true,
      isRunning: false
    }]);
    expect((await store.listPage(foreignTenant, user, { status: "archived" })).sessions).toEqual([]);
    expect((await store.listPage(tenant, foreignUser, { status: "archived" })).sessions).toEqual([]);
    expect(await store.setArchived(foreignTenant, id, user, false)).toBeNull();
    expect(await store.setArchived(tenant, id, foreignUser, false)).toBeNull();
    expect(
      (await superuserPool().query("SELECT record FROM pi_durable_entries WHERE tenant_id = $1 AND session_id = $2", [tenant, id])).rows
    ).toEqual([{ record: '{"id":2,"data":"preserved history"}' }]);
    expect((await superuserPool().query("SELECT message_id FROM messages WHERE session_id = $1", [id])).rows).toEqual([{ message_id: messageId }]);

    const restored = (await store.setArchived(tenant, id, user, false))?.session;
    expect(restored?.status).toBe("active");
    expect(restored).not.toHaveProperty("archivedAt");
    expect((await store.listPage(tenant, user, { status: "archived" })).sessions).toEqual([]);
    expect((await store.listPage(tenant, user)).sessions.map((row) => row.sessionId)).toEqual([id]);
    expect(
      (await superuserPool().query("SELECT record FROM pi_durable_entries WHERE tenant_id = $1 AND session_id = $2", [tenant, id])).rows
    ).toEqual([{ record: '{"id":2,"data":"preserved history"}' }]);
    await store.setArchived(tenant, id, user, true);
    expect(await store.remove(foreignTenant, id, user)).toBeNull();
    expect(await store.remove(tenant, id, foreignUser)).toBeNull();
    expect(await store.remove(tenant, id, user)).toEqual({ releasedSandboxId: null });
    expect(await store.setArchived(tenant, id, user, false)).toBeNull();
    expect((await store.listPage(tenant, user, { status: "archived" })).sessions).toEqual([]);
    await PostgresDurableStorage.purgeSession(appPool(), tenant, id);
    expect(
      (await superuserPool().query("SELECT 1 FROM pi_durable_entries WHERE tenant_id = $1 AND session_id = $2", [tenant, id])).rowCount
    ).toBe(0);
  });

  test("chat archive scope retains skill improvements and excludes scheduled runs even after restore", async () => {
    const tenant = await seedTenant();
    const user = await seedUser();
    const store = new SessionStore(appPool());
    const normal = await store.create(tenant, user, "Chat");
    const improvement = await store.create(tenant, user, "Improve a skill", { purpose: "skill_improvement" });
    const scheduled = await store.create(tenant, user, "[Scheduled] Report", { purpose: "scheduled" });
    for (const session of [normal, improvement, scheduled]) {
      await store.setArchived(tenant, session.sessionId, user, true);
    }
    const purposes = ["normal", "skill_improvement"];
    const archived = (await store.listPage(tenant, user, { status: "archived", purposes })).sessions;
    expect(archived.map((session) => session.sessionId).sort()).toEqual([normal.sessionId, improvement.sessionId].sort());
    expect((await store.listPage(tenant, user, { status: "archived", purposes: "all" })).sessions).toHaveLength(3);
    const restored = (await store.setArchived(tenant, scheduled.sessionId, user, false))?.session;
    expect(restored?.purpose).toBe("scheduled");
    expect((await store.listPage(tenant, user, { purposes })).sessions).toEqual([]);
  });

  test("migration 013 can be replayed without losing archive metadata or status validation", async () => {
    const client = await superuserPool().connect();
    try {
      // Shadow the real table so replay tests do not change concurrent integration fixtures.
      await client.query(`CREATE TEMP TABLE sessions (
        tenant_id text, user_id text, status text NOT NULL DEFAULT 'active', updated_at timestamptz
      )`);
      const sql = await readFile(new URL("../../db/migrations/013_session_archive.sql", import.meta.url), "utf8");
      await client.query(sql);
      await client.query("INSERT INTO sessions VALUES ('tenant', 'user', 'archived', NOW(), '2026-09-01T00:00:00Z')");
      await client.query(sql);
      const result = await client.query("SELECT status, archived_at FROM sessions");
      expect(result.rows[0]).toEqual({ status: "archived", archived_at: new Date("2026-09-01T00:00:00Z") });
      await expect(client.query("UPDATE sessions SET status = 'invalid'"))
        .rejects.toMatchObject({ code: "23514", constraint: "sessions_status_check" });
    } finally {
      await client.query("DROP TABLE IF EXISTS pg_temp.sessions");
      client.release();
    }
  });

  test("the database rejects unknown session statuses", async () => {
    const tenant = await seedTenant();
    const user = await seedUser();
    const id = await seedSession(tenant, user);
    await expect(superuserPool().query("UPDATE sessions SET status = 'archvied' WHERE session_id = $1", [id]))
      .rejects.toMatchObject({ code: "23514", constraint: "sessions_status_check" });
    expect((await new SessionStore(appPool()).getOwned(tenant, id, user))?.status).toBe("active");
  });

  test("pending approvals prevent archive, including after runtime teardown", async () => {
    const tenant = await seedTenant();
    const user = await seedUser();
    const id = await seedSession(tenant, user);
    const runtimeId = await seedRuntimeSession(tenant, user, id);
    const approval = await seedApproval({ tenantId: tenant, userId: user, sessionId: id, runtimeId });
    const store = new SessionStore(appPool());
    await expect(store.setArchived(tenant, id, user, true)).rejects.toMatchObject({ code: "session_busy", statusCode: 409 });
    expect((await store.getOwned(tenant, id, user))?.status).toBe("active");
    await superuserPool().query("UPDATE approvals SET status = 'rejected' WHERE approval_id = $1", [approval]);
    expect((await store.setArchived(tenant, id, user, true))?.session.status).toBe("archived");
  });
});
