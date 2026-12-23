import { expect, test } from "vitest";

import type { Pool } from "../../lib/db.js";
import { createTestConfig } from "../../test-helpers/test-config.js";
import { buildMailWorker } from "./build-mail.js";

const logger = { info: () => {}, warn: () => {}, error: () => {} };
const db = {} as Pool;
const MAIL = { SMTP_URL: "smtps://smtp.example.test", MAIL_FROM: "no-reply@example.test" };

function senderOf(worker: ReturnType<typeof buildMailWorker>): unknown {
  return (worker as unknown as { deps: { sender: unknown } }).deps.sender;
}

test("a worker runs in jwt mode; it has a sender only with SMTP settings", () => {
  // dev-headers mode has no email.
  expect(buildMailWorker(createTestConfig(), db, logger)).toBeNull();

  const cleanupOnly = buildMailWorker(createTestConfig({ AUTH_MODE: "jwt" }), db, logger);
  expect(cleanupOnly).not.toBeNull();
  expect(senderOf(cleanupOnly)).toBeNull();

  const sending = buildMailWorker(createTestConfig({ AUTH_MODE: "jwt", ...MAIL }), db, logger);
  expect(senderOf(sending)).not.toBeNull();
  sending?.close();
});
