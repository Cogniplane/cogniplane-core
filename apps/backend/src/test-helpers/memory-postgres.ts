import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { applyMigrations } from "../scripts/migrate-lib.js";

// One in-memory connection for sequential domain tests. Only the integration
// suite tests concurrent connections, runtime roles and row-level security.
export async function memoryPostgres() {
  const db = new PGlite();
  const client = {
    async query(sql: string, values?: unknown[]) {
      if (!values) return (await db.exec(sql)).at(-1);
      return db.query(sql, values);
    },
    release() {}
  };
  const pool = { ...client, connect: async () => client, end: () => db.close() } as unknown as Pool;
  try {
    await applyMigrations(pool, fileURLToPath(new URL("../../db/migrations/", import.meta.url)), () => {});
    return pool;
  } catch (error) {
    await db.close();
    throw error;
  }
}
