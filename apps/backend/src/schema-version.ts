import { readdir } from "node:fs/promises";
import type { Pool } from "./lib/db.js";

export async function assertSchemaCurrent(db: Pick<Pool, "query">): Promise<void> {
  // The source, compiled server and bundled server all sit next to ../db.
  const files = (await readdir(new URL("../db/migrations/", import.meta.url)))
    .filter(file => file.endsWith(".sql")).sort();
  if (!files.length) throw new Error("The backend has no packaged SQL migrations.");

  let applied: Set<string>;
  try {
    const result = await db.query<{ version: string }>("SELECT version FROM public.applied_migration_versions");
    applied = new Set(result.rows.map(row => row.version));
  } catch (cause) {
    throw new Error("Cannot read the database schema version. Run the backend migration job and check the application role grants.", { cause });
  }
  const missing = files.find(file => !applied.has(file));
  if (missing) throw new Error(`Database migration ${missing} is missing. Run the backend migration job before startup.`);
}
