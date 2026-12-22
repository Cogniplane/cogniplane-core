import { test, expect } from "vitest";

import { isPublicAuthPath, isPublicWebhookRequest } from "./auth-public-paths.js";

const ALLOWLIST: ReadonlySet<string> = new Set([
  "/auth/login",
  "/auth/callback",
  "/integrations/example/callback"
]);

test("isPublicAuthPath accepts an exact path match", () => {
  expect(isPublicAuthPath("/auth/login", ALLOWLIST)).toBe(true);
  expect(isPublicAuthPath("/integrations/example/callback", ALLOWLIST)).toBe(true);
});

test("isPublicAuthPath strips the query string before matching", () => {
  expect(isPublicAuthPath("/auth/login?next=/admin", ALLOWLIST)).toBe(true);
  expect(isPublicAuthPath("/integrations/example/callback?code=abc&state=xyz", ALLOWLIST)).toBe(true);
});

test("isPublicAuthPath rejects prefix-smuggling attempts", () => {
  for (const url of [
    "/auth/login.attack",
    "/auth/loginextra",
    "/auth/login/admin",
    "/integrations/example/callbackXYZ",
    "/integrations/example/callback/secret",
    "/auth/callback-spoof"
  ]) {
    expect(isPublicAuthPath(url, ALLOWLIST)).toBe(false);
  }
});

test("isPublicAuthPath rejects paths not on the allowlist", () => {
  expect(isPublicAuthPath("/auth/me", ALLOWLIST)).toBe(false);
  expect(isPublicAuthPath("/admin/users", ALLOWLIST)).toBe(false);
  expect(isPublicAuthPath("/", ALLOWLIST)).toBe(false);
});

test("isPublicWebhookRequest accepts only a POST to one webhook endpoint", () => {
  expect(isPublicWebhookRequest("POST", "/webhooks/tenant-1/trg-1")).toBe(true);
  expect(isPublicWebhookRequest("POST", "/webhooks/tenant-1/trg-1?x=1")).toBe(true);
  for (const url of ["/webhooks", "/webhooks/tenant-1", "/webhooks/tenant-1/trg-1/secret", "/webhooks//trg-1", "/admin/webhooks/a/b", "/webhooksx/a/b"]) {
    expect(isPublicWebhookRequest("POST", url)).toBe(false);
  }
  expect(isPublicWebhookRequest("GET", "/webhooks/tenant-1/trg-1")).toBe(false);
});
