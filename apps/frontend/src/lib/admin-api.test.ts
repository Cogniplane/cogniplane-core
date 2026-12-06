import { beforeEach, expect, it, vi } from "vitest";

import { DEFAULT_PII_PROTECTION, type PiiRecentResponse } from "@cogniplane/shared-types";

import { changeAdminMcpWidgetDomain, changeMemberRole, getAdminMcpWidgetDomains, getAdminPiiRecent, getAdminSessionDetail, listAdminSessionMessages, listAdminSessionToolEvents, listAdminSessionToolResults, listAdminSessions, listPolicyDecisions, saveAdminMcpConnection, updateTenantPiiProtection } from "./admin-api";
import { wireRequest as request, wireRequestOptionalOn404 as requestOptionalOn404 } from "../test-helpers/api-client-mock";

vi.mock("./api-client", async () => (await import("../test-helpers/api-client-mock")).apiClientMock());
beforeEach(() => {
  vi.mocked(request).mockReset();
  vi.mocked(requestOptionalOn404).mockReset();
});

function requestedUrl(): URL {
  return new URL(vi.mocked(request).mock.calls[0]![0], "http://localhost");
}

it("sends no query string for policy decisions without filters", async () => {
  vi.mocked(request).mockResolvedValue({ decisions: [], total: 0, hasMore: false, limit: 50, offset: 0 });

  await listPolicyDecisions();

  expect(vi.mocked(request).mock.calls[0]![0]).toBe("/admin/policy/decisions");
});

it("joins multi-value decision filters and keeps false and zero values", async () => {
  vi.mocked(request).mockResolvedValue({ decisions: [], total: 0, hasMore: false, limit: 50, offset: 0 });

  await listPolicyDecisions({
    sessionId: "s1",
    matchedRuleId: "",
    outcomes: ["allow", "block"],
    toolNames: [],
    severities: ["command_execution"],
    enforced: false,
    before: "2026-10-01T00:00:00.000Z",
    limit: 50,
    offset: 0
  });

  const url = requestedUrl();
  expect(url.pathname).toBe("/admin/policy/decisions");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    sessionId: "s1",
    outcomes: "allow,block",
    severities: "command_execution",
    enforced: "false",
    before: "2026-10-01T00:00:00.000Z",
    limit: "50",
    offset: "0"
  });
});

it("serializes admin session filters and skips empty ones", async () => {
  vi.mocked(request).mockResolvedValue({ items: [], nextCursor: null });

  await listAdminSessions({ userId: "u1", status: "active", alert: [], cursor: "c+/=", limit: 25 });

  const url = requestedUrl();
  expect(url.pathname).toBe("/admin/sessions");
  expect(Object.fromEntries(url.searchParams)).toEqual({ userId: "u1", status: "active", cursor: "c+/=", limit: "25" });

  vi.mocked(request).mockClear();
  await listAdminSessions({ alert: ["pii-blocked", "approval-rejected"] });
  expect(requestedUrl().searchParams.get("alert")).toBe("pii-blocked,approval-rejected");
});

it.each([
  ["messages", listAdminSessionMessages],
  ["tool-results", listAdminSessionToolResults],
  ["tool-events", listAdminSessionToolEvents]
] as const)("reads the next page of the session %s with the cursor", async (segment, readPage) => {
  vi.mocked(request).mockResolvedValue({ items: [], nextCursor: "next" });

  expect(await readPage("s1", "c+/=")).toEqual({ items: [], nextCursor: "next" });

  const url = requestedUrl();
  expect(url.pathname).toBe(`/admin/sessions/s1/${segment}`);
  expect(Object.fromEntries(url.searchParams)).toEqual({ cursor: "c+/=" });
});

it("reads a session detail of a backend that does not page: no list has a next page", async () => {
  const overview = {
    sessionId: "s1", userId: "u1", userEmail: null, tenantId: "t1", sessionName: "S", status: "active",
    runtimeProvider: null, createdAt: "2026-10-01T10:00:00.000Z", lastActivityAt: "2026-10-01T10:00:00.000Z",
    messageCount: 0, totalCostUsd: 0, totalTokens: 0
  };
  const toolResult = {
    toolResultId: "r1", messageId: "m1", kind: "command", title: "Run", status: "in_progress", serverName: "",
    toolName: "", commandText: "", inputText: "", cwd: "", outputText: "", exitCode: null, durationMs: null,
    createdAt: "2026-10-01T10:00:00.000Z"
  };
  // The body of a backend before the paged lists: no `nextCursors`, no `messageStatus`.
  vi.mocked(request).mockResolvedValue({
    overview, messages: [], approvals: [], piiRuns: [], auditEvents: [], toolEvents: [],
    messageToolResults: [toolResult], artifacts: [], skills: [], mcpServers: []
  });

  const detail = await getAdminSessionDetail("s1");

  expect(detail.nextCursors).toEqual({ messages: null, messageToolResults: null, toolEvents: null });
  expect(detail.messageToolResults[0]!.messageStatus).toBeNull();
});

const recent: PiiRecentResponse = {
  range: { preset: "custom", from: "2026-09-01T00:00:00Z", to: "2026-09-30T23:59:59Z" }, actions: ["block"], rows: []
};
const optionalUrl = () => new URL(vi.mocked(requestOptionalOn404).mock.calls[0]![0], "http://localhost");

it("asks for recent PII activity of a custom range, with the chosen actions and limit", async () => {
  vi.mocked(requestOptionalOn404).mockResolvedValue(recent);

  expect(await getAdminPiiRecent({
    // limit 0 only checks that a zero is serialized; the backend requires at least 1.
    range: "custom", from: "2026-09-01T00:00:00Z", to: "2026-09-30T23:59:59Z", actions: ["block", "failed"], limit: 0
  })).toEqual(recent);

  const url = optionalUrl();
  expect(url.pathname).toBe("/admin/pii/recent");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    range: "custom", from: "2026-09-01T00:00:00Z", to: "2026-09-30T23:59:59Z", actions: "block,failed", limit: "0"
  });
});

it("leaves out empty actions and a missing limit", async () => {
  vi.mocked(requestOptionalOn404).mockResolvedValue({ ...recent, range: { preset: "7d", from: "a", to: "b" } });

  await getAdminPiiRecent({ range: "7d", actions: [] });

  expect(Object.fromEntries(optionalUrl().searchParams)).toEqual({ range: "7d" });
});

it("returns null when the deployment has no recent-activity route", async () => {
  vi.mocked(requestOptionalOn404).mockResolvedValue(undefined);

  expect(await getAdminPiiRecent({ range: "7d" })).toBeNull();
});

const widgetDomains = {
  serverId: "research",
  approved: [{ directive: "connectDomains", source: "https://api.vendor.com", approvedBy: "admin-a", approvedAt: "2026-10-14T10:00:00.000Z" }],
  requested: []
};

it("reads the widget domains of one server with its ID escaped in the path", async () => {
  vi.mocked(request).mockResolvedValue({ widgetDomains });

  expect(await getAdminMcpWidgetDomains("research")).toEqual(widgetDomains);

  expect(vi.mocked(request).mock.calls[0]).toEqual(["/admin/mcp-servers/research/widget-domains"]);
});

it("posts an approval or a removal and returns the new list", async () => {
  vi.mocked(request).mockResolvedValue({ widgetDomains });
  const input = { directive: "connectDomains" as const, source: "https://api.vendor.com" };

  expect(await changeAdminMcpWidgetDomain("research", "approve", input)).toEqual(widgetDomains);
  await changeAdminMcpWidgetDomain("research", "revoke", input);

  expect(vi.mocked(request).mock.calls).toEqual([
    ["/admin/mcp-servers/research/widget-domains/approve", { method: "POST", body: JSON.stringify(input) }],
    ["/admin/mcp-servers/research/widget-domains/revoke", { method: "POST", body: JSON.stringify(input) }]
  ]);
});

it("rejects a widget domains response that has an unknown source list", async () => {
  vi.mocked(request).mockResolvedValue({
    widgetDomains: { ...widgetDomains, approved: [{ ...widgetDomains.approved[0], directive: "scriptDomains" }] }
  });

  await expect(getAdminMcpWidgetDomains("research")).rejects.toThrow();
});

it("sends the PII settings with the revision that the form loaded", async () => {
  vi.mocked(request).mockResolvedValue({ ok: true, piiProtection: DEFAULT_PII_PROTECTION, piiProtectionRevision: 4 });

  expect(await updateTenantPiiProtection(DEFAULT_PII_PROTECTION, 3)).toEqual({ ok: true, piiProtection: DEFAULT_PII_PROTECTION, piiProtectionRevision: 4 });
  const [path, init] = vi.mocked(request).mock.calls[0]!;
  expect(path).toBe("/tenant/settings/pii");
  expect(init?.method).toBe("PUT");
  expect(JSON.parse(String(init?.body))).toEqual({ ...DEFAULT_PII_PROTECTION, expectedRevision: 3 });
});

it("sends no revision when the server sent none, so an older server accepts the save", async () => {
  vi.mocked(request).mockResolvedValue({ ok: true, piiProtection: DEFAULT_PII_PROTECTION });

  await updateTenantPiiProtection(DEFAULT_PII_PROTECTION, undefined);
  expect(JSON.parse(String(vi.mocked(request).mock.calls[0]![1]?.body))).toEqual(DEFAULT_PII_PROTECTION);
});

// A local account's role change needs the manager's step-up token; a WorkOS
// member's role change sends no step-up header.
it("sends the step-up token with a role change only when there is one", async () => {
  vi.mocked(request).mockResolvedValue({});

  await changeMemberRole("dana", "owner", "step-up-token");
  await changeMemberRole("lee", "admin");

  expect(vi.mocked(request).mock.calls[0]).toEqual(["/tenant/members/dana/role", {
    method: "PUT", body: JSON.stringify({ role: "owner" }), headers: { "X-Step-Up": "step-up-token" }
  }]);
  expect(vi.mocked(request).mock.calls[1]).toEqual(["/tenant/members/lee/role", { method: "PUT", body: JSON.stringify({ role: "admin" }) }]);
});

// An edit saves the whole draft, so it names the saved version that the draft
// started from; the backend refuses an older one. A new connection has none.
it("sends the draft's saved version with a connection edit and none with a create", async () => {
  const saved = {
    serverId: "research", serverName: "Research", description: null, transportKind: "http", mode: "proxy",
    routePath: "/mcp/research", upstreamUrl: "https://research.example/mcp", upstreamAuthType: "none",
    upstreamAuthName: null, upstreamAuthConfigured: false, version: 6, configHash: "h", enabled: true,
    isPublished: true, createdBy: "u1", createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z"
  };
  vi.mocked(request).mockResolvedValue({ mcpServer: saved });
  const input = {
    serverId: "research", serverName: "Research", mode: "proxy" as const, routePath: "/mcp/research",
    upstreamUrl: "https://research.example/mcp", audience: "members" as const
  };

  await saveAdminMcpConnection(input, { serverId: "research", expectedVersion: 4 });
  await saveAdminMcpConnection(input, null);

  expect(vi.mocked(request).mock.calls[0]).toEqual(["/admin/mcp-servers/research/setup", {
    method: "PUT", body: JSON.stringify({ ...input, expectedVersion: 4 })
  }]);
  expect(vi.mocked(request).mock.calls[1]).toEqual(["/admin/mcp-servers/setup", {
    method: "POST", body: JSON.stringify(input)
  }]);
});
