import { expect, test } from "vitest";
import { ArtifactStore } from "../services/artifacts/artifact-store.js";
import { adminDatabaseUrl } from "./support/database.js";
import { withStagedDatabase } from "./support/staged-migrations.js";

test.skipIf(!adminDatabaseUrl())("migration 099 gives existing artifacts empty metadata", async () => {
  await withStagedDatabase(async ({ db, migrate }) => {
    await migrate(file => Number.parseInt(file, 10) < 99);
    await db.query("INSERT INTO tenants (tenant_id, tenant_name, slug) VALUES ('t', 'Test', 'test')");
    await db.query("INSERT INTO users (user_id, email) VALUES ('u', 'u@example.test')");
    await db.query("INSERT INTO sessions (session_id, tenant_id, user_id, session_name) VALUES ('s', 't', 'u', 'Test')");
    await db.query(`INSERT INTO artifacts
      (artifact_id, tenant_id, session_id, user_id, artifact_type, artifact_name, mime_type, storage_backend, storage_key, status)
      VALUES ('old', 't', 's', 'u', 'upload', 'old.txt', 'text/plain', 'local', 'old.txt', 'ready')`);
    await migrate(file => file.startsWith("099_"));
    expect((await db.query("SELECT tags,description FROM artifacts WHERE artifact_id='old'")).rows)
      .toEqual([{tags:[],description:""}]);
    // The current reader also checks project and team grants.
    await migrate(() => true);
    const result = await new ArtifactStore(db).listForUser("t", "u", { q: "old" });
    expect(result.items).toMatchObject([{ artifactId: "old", tags: [], description: "" }]);
    await expect(db.query("UPDATE artifacts SET tags = $1 WHERE artifact_id = 'old'",
      [Array.from({ length: 13 }, (_, i) => String(i))])).rejects.toMatchObject({
      code: "23514", constraint: "artifacts_tag_count_check"
    });
  });
}, 120_000);
