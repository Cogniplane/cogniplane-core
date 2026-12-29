import { randomBytes } from "node:crypto";
import type { Pool } from "../lib/db.js";
import { hashActionToken, LocalAccountError } from "../services/auth/local-account-service.js";

/** Operator only. Rotation invalidates every unfinished ceremony. */
export async function rotateInstallationCode(db: Pool): Promise<string> {
  const code = randomBytes(32).toString("base64url");
  const updated = await db.query(
    `UPDATE installation_setup SET code_hash = $1, expires_at = clock_timestamp() + interval '30 minutes'
     WHERE singleton AND closed_at IS NULL`, [hashActionToken(code)]
  );
  if (!updated.rowCount) throw new LocalAccountError("setup_closed");
  return code;
}
