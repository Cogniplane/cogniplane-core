import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Standard Webhooks signatures (https://www.standardwebhooks.com): HMAC-SHA256
// over `<webhook-id>.<webhook-timestamp>.<raw body>`. The signature header can
// hold several space-separated `v1,<base64>` values; one match is enough.

export const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;
const SECRET_PREFIX = "whsec_";
const SECRET_BYTES = 32;
/** The ID is the deduplication key, so its form and length are fixed. */
const WEBHOOK_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_SIGNATURES = 10;

export function generateWebhookSecret(): string {
  return `${SECRET_PREFIX}${randomBytes(SECRET_BYTES).toString("base64")}`;
}

function secretKey(secret: string): Buffer {
  return Buffer.from(secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret, "base64");
}

export function signWebhook(secret: string, webhookId: string, timestamp: number, body: Buffer): string {
  const digest = createHmac("sha256", secretKey(secret))
    .update(`${webhookId}.${timestamp}.`, "utf8")
    .update(body)
    .digest("base64");
  return `v1,${digest}`;
}

export type WebhookHeaders = { webhookId: string; timestamp: number; signatures: string[] };

/** Reads the three headers. Null when one is missing, repeated or malformed. */
export function parseWebhookHeaders(headers: Record<string, string | string[] | undefined>): WebhookHeaders | null {
  const webhookId = headers["webhook-id"];
  const timestamp = headers["webhook-timestamp"];
  const signature = headers["webhook-signature"];
  if (typeof webhookId !== "string" || typeof timestamp !== "string" || typeof signature !== "string") return null;
  if (!WEBHOOK_ID.test(webhookId) || !/^\d{1,12}$/.test(timestamp)) return null;
  const signatures = signature.split(" ").filter((part) => part.startsWith("v1,"));
  if (signatures.length === 0 || signatures.length > MAX_SIGNATURES) return null;
  return { webhookId, timestamp: Number(timestamp), signatures };
}

/** True when the time is inside the tolerance and one signature matches one secret. */
export function verifyWebhook(
  headers: WebhookHeaders,
  body: Buffer,
  secrets: readonly string[],
  nowMs: number = Date.now()
): boolean {
  if (Math.abs(Math.floor(nowMs / 1000) - headers.timestamp) > WEBHOOK_TOLERANCE_SECONDS) return false;
  let valid = false;
  for (const secret of secrets) {
    const expected = Buffer.from(signWebhook(secret, headers.webhookId, headers.timestamp, body), "utf8");
    for (const signature of headers.signatures) {
      const provided = Buffer.from(signature, "utf8");
      if (provided.length === expected.length && timingSafeEqual(provided, expected)) valid = true;
    }
  }
  return valid;
}
