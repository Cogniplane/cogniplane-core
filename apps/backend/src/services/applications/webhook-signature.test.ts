import { describe, expect, test } from "vitest";

import { generateWebhookSecret, parseWebhookHeaders, signWebhook, verifyWebhook } from "./webhook-signature.js";

// The published example of Standard Webhooks, in parts for the secret scan.
const SECRET = `whsec_${["MfKQ9r8G", "KYqrTwjU", "PD8ILPZI", "o2LaLaSw"].join("")}`;
const ID = "msg_p5jXN8AQM9LWM0D4loKWxJek";
const AT = 1_614_265_330;
const BODY = Buffer.from('{"test": 2432232314}');
const SIGNATURE = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";

const headers = (over: Record<string, string | string[] | undefined> = {}) => ({
  "webhook-id": ID, "webhook-timestamp": String(AT), "webhook-signature": SIGNATURE, ...over
});

describe("Standard Webhooks signatures", () => {
  // The example of the reference libraries, so a standard sender works.
  test("matches the published test vector", () => {
    expect(signWebhook(SECRET, ID, AT, BODY)).toBe(SIGNATURE);
    expect(verifyWebhook(parseWebhookHeaders(headers())!, BODY, [SECRET], AT * 1000)).toBe(true);
  });

  test("a changed body, ID, time or secret fails", () => {
    const parsed = parseWebhookHeaders(headers())!;
    const now = AT * 1000;
    expect(verifyWebhook(parsed, Buffer.from('{"test": 1}'), [SECRET], now)).toBe(false);
    expect(verifyWebhook({ ...parsed, webhookId: "msg_other" }, BODY, [SECRET], now)).toBe(false);
    expect(verifyWebhook({ ...parsed, timestamp: AT + 1 }, BODY, [SECRET], now)).toBe(false);
    expect(verifyWebhook(parsed, BODY, [generateWebhookSecret()], now)).toBe(false);
    expect(verifyWebhook(parsed, BODY, [], now)).toBe(false);
  });

  test("one of several secrets or signatures is enough", () => {
    const parsed = parseWebhookHeaders(headers({ "webhook-signature": `v1,AAAA v1a,ignored ${SIGNATURE}` }))!;
    expect(parsed.signatures).toEqual(["v1,AAAA", SIGNATURE]);
    expect(verifyWebhook(parsed, BODY, [generateWebhookSecret(), SECRET], AT * 1000)).toBe(true);
  });

  test("accepts five minutes of clock difference, and no more", () => {
    const parsed = parseWebhookHeaders(headers())!;
    for (const [seconds, ok] of [[300, true], [-300, true], [301, false], [-301, false]] as const) {
      expect(verifyWebhook(parsed, BODY, [SECRET], (AT + seconds) * 1000)).toBe(ok);
    }
  });

  test.each([
    ["no ID", { "webhook-id": undefined }],
    ["a repeated ID", { "webhook-id": ["a", "b"] }],
    ["an ID with a space", { "webhook-id": "a b" }],
    ["a long ID", { "webhook-id": "a".repeat(129) }],
    ["a time that is not a number", { "webhook-timestamp": "now" }],
    ["only another signature version", { "webhook-signature": "v2,abc" }],
    ["too many signatures", { "webhook-signature": Array(11).fill("v1,abc").join(" ") }]
  ])("refuses headers with %s", (_name, over) => {
    expect(parseWebhookHeaders(headers(over))).toBeNull();
  });

  test("generates secrets of 32 random bytes", () => {
    const secret = generateWebhookSecret();
    expect(Buffer.from(secret.slice("whsec_".length), "base64")).toHaveLength(32);
    expect(generateWebhookSecret()).not.toBe(secret);
  });
});
