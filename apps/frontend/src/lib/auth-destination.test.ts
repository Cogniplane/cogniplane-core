import { expect, test } from "vitest";
import { authDestination, authHref, invitationDestination, resolveDestination } from "./auth-destination";

test("accepts reordered selections without silently dropping unknown fields", () => {
  expect(invitationDestination("/projects?view=list&project=p1")).toBe("/projects?project=p1&view=list");
  expect(invitationDestination("/projects?token=private")).toBeNull();
  expect(invitationDestination("//outside.test")).toBeNull();
});

test.each([
  "/artifacts?type=file&type=report&status=ready&mimeClass=image&mimeClass=text",
  "/admin/token-usage?budget=edit", "/admin/token-usage?budget=recovery",
  "/teams", "/teams?team=t2", "/access?team=Finance+%26+Ops", "/applications/weekly-1/publication", "/reports/weekly-1", "/reports/weekly-1/periods/edition_2",
  "/projects?project=acme&view=settings", "/applications/01abc-123", "/applications/weekly?run=failed-2", "/settings/security", "/?chat=1",
  "/?session=old-2", "/?newSession=1", "/admin/users/alex?tab=activity", "/artifacts?tag=report&q=a%26b"
])("keeps the selection through each auth page for %s", target => {
  for (const page of ["/login", "/auth/forgot-password"] as const) {
    const url = new URL(authHref(page, target), "https://app.test");
    expect(url.pathname).toBe(page);
    expect(authDestination(url.searchParams)).toBe(target);
  }
});

test.each([
  null, "", "https://other.test", "//other.test", "/\\other.test", "/%2f%2fother.test",
  "javascript:alert(1)", "/login?returnTo=/projects", "/auth/setup", "/auth/reset-password", "/api/test",
  "/applications/a/publication/other", "/reports/../admin", "/reports/a/periods/extra/part", "/reports/a/periods/%2fb",
  "/projects/../login", "/projects#token=secret", "/admin/%252e%252e/login", "/projects\n", "/other",
  "/?session=" + "x".repeat(2048)
])("rejects unsafe or unknown destinations (%#)", target => {
  expect(resolveDestination(target)).toBe("/");
});

test("strips private and ambiguous inputs and re-encodes filter values once", () => {
  expect(authDestination(new URLSearchParams("returnTo=/projects&returnTo=/admin"))).toBe("/");
  expect(resolveDestination("/teams?team=a&team=b")).toBe("/teams");
  expect(resolveDestination("/access?team=Orders&token=secret")).toBe("/access?team=Orders");
  expect(authHref("/login", "/?session=a&session=b&token=secret")).toBe("/login");
  expect(resolveDestination("/projects?project=x&code=secret&returnTo=/login&_rsc=next")).toBe("/projects?project=x");
  expect(resolveDestination("/artifacts?q=a%26tag%3Dtest")).toBe("/artifacts?q=a%26tag%3Dtest");
});
