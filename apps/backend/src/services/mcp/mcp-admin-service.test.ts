import { describe, expect, test, vi } from "vitest";

import { createTestConfig } from "../../test-helpers/test-config.js";
import { McpAdminService } from "./mcp-admin-service.js";

type Stores = ConstructorParameters<typeof McpAdminService>[1];

function makeService(overrides: { mcpServers?: Partial<Stores["mcpServers"]>; tenantSettings?: Partial<Stores["tenantSettings"]> } = {}) {
  return new McpAdminService(createTestConfig(), {
    mcpServers: {
      async listMcpServers() { return []; },
      async getAdminMcpServer() { return null; },
      async createMcpServer() { throw new Error("createMcpServer should not be called"); },
      async updateMcpServer() { throw new Error("updateMcpServer should not be called"); },
      async disableMcpServer() { return null; },
      async setMcpServerPublished() { return null; },
      async withTransaction(_tenantId, run) { return run({} as Parameters<typeof run>[0]); },
      ...overrides.mcpServers
    },
    tenantSettings: {
      async get() { return null; },
      async upsert() { throw new Error("upsert should not be called"); },
      async setMcpServerAllowed() { throw new Error("setMcpServerAllowed should not be called"); },
      ...overrides.tenantSettings
    }
  });
}

test("blocks disabling default MCP servers before tenant settings exist", async () => {
  let disableCalls = 0;
  const service = makeService({
    mcpServers: {
      async disableMcpServer() {
        disableCalls += 1;
        return null;
      }
    }
  });

  await expect(() => service.disableMcpServer("tenant-1", "managed-session-context")).rejects.toThrow(/referenced by the tenant's active settings/);
  expect(disableCalls).toBe(0);
});

test("lists disabled servers too, and reads the allowlist of a tenant with no settings row from a new row", async () => {
  const listed: unknown[][] = [];
  const upserts: unknown[][] = [];
  const service = makeService({
    mcpServers: {
      async listMcpServers(...args) { listed.push(args); return []; }
    },
    tenantSettings: {
      async upsert(...args) {
        upserts.push(args);
        return { enabledMcpServerIds: ["managed-session-context"] } as Awaited<ReturnType<Stores["tenantSettings"]["upsert"]>>;
      }
    }
  });

  await service.listMcpServers("tenant-1");
  expect(listed).toEqual([["tenant-1", true]]);
  await expect(service.listAllowedMcpServerIds("tenant-1")).resolves.toEqual(["managed-session-context"]);
  expect(upserts).toEqual([["tenant-1", {}]]);
});

describe("changes with their audit event", () => {
  const server = {
    serverId: "crm", ownerTenantId: "tenant-1", mode: "proxy", version: 4, enabled: true, isPublished: false
  } as Awaited<ReturnType<Stores["mcpServers"]["createMcpServer"]>>;
  const input = {
    serverId: "crm", serverName: "CRM", description: null, transportKind: "http" as const, mode: "proxy" as const,
    routePath: "/mcp/crm", upstreamUrl: "https://crm.example.com/mcp", upstreamAuthType: "none" as const,
    upstreamAuthName: null, upstreamAuthSecret: null, enabled: true, actorUserId: "user-1"
  };
  const audit = (saved: { serverId: string }) => ({
    tenantId: "tenant-1", sessionId: null, userId: "user-1", type: "admin.mcp_server.updated" as const,
    payload: { serverId: saved.serverId }
  });

  // One client for each transaction: a write or an audit event that uses
  // another client would not commit with the change.
  function setup(mcpServers: Partial<Stores["mcpServers"]> = {}, enabledMcpServerIds: string[] = []) {
    const query = vi.fn(async (_sql: string, _values: unknown[]) => ({ rows: [], rowCount: 1 }));
    const client = { query } as never;
    const setMcpServerAllowed = vi.fn(async () => undefined);
    const stores = {
      createMcpServer: vi.fn(async () => server),
      updateMcpServer: vi.fn(async () => server as typeof server | null),
      disableMcpServer: vi.fn(async () => ({ ...server, enabled: false }) as typeof server | null),
      setMcpServerPublished: vi.fn(async (_tenant: string, _id: string, isPublished: boolean) =>
        ({ ...server, isPublished }) as typeof server | null),
      getAdminMcpServer: vi.fn(async () => server as typeof server | null),
      ...mcpServers
    };
    const service = makeService({
      mcpServers: { ...stores, async withTransaction(_tenantId, run) { return run(client); } },
      tenantSettings: {
        async get() { return { enabledMcpServerIds } as Awaited<ReturnType<Stores["tenantSettings"]["get"]>>; },
        setMcpServerAllowed: setMcpServerAllowed as never
      }
    });
    const auditCount = () => query.mock.calls.filter(([sql]) => sql.includes("INSERT INTO audit_events")).length;
    return { service, stores, client, setMcpServerAllowed, auditCount };
  }

  test("each single-step change writes one event in its transaction", async () => {
    const h = setup();
    await expect(h.service.createMcpServer("tenant-1", input, audit)).resolves.toBe(server);
    await expect(h.service.updateMcpServer("tenant-1", input, audit)).resolves.toBe(server);
    await expect(h.service.disableMcpServer("tenant-1", "crm", audit)).resolves.toMatchObject({ enabled: false });
    await expect(h.service.setMcpServerPublished("tenant-1", "crm", true, audit)).resolves.toMatchObject({ isPublished: true });
    expect(h.auditCount()).toBe(4);
    expect(h.stores.disableMcpServer).toHaveBeenCalledWith("tenant-1", "crm", h.client);
    expect(h.stores.setMcpServerPublished).toHaveBeenCalledWith("tenant-1", "crm", true, h.client);
  });

  test("a change of an unknown server writes no event", async () => {
    const missing = async () => null;
    const h = setup({ updateMcpServer: missing, disableMcpServer: missing, setMcpServerPublished: missing });
    await expect(h.service.updateMcpServer("tenant-1", input, audit)).resolves.toBeNull();
    await expect(h.service.disableMcpServer("tenant-1", "crm", audit)).resolves.toBeNull();
    await expect(h.service.setMcpServerPublished("tenant-1", "crm", true, audit)).resolves.toBeNull();
    await expect(h.service.saveMcpServerWithAudience("tenant-1", input, "members",
      { serverId: "crm", expectedVersion: 3 }, audit)).resolves.toBeNull();
    expect(h.setMcpServerAllowed).not.toHaveBeenCalled();
    expect(h.auditCount()).toBe(0);
  });

  test.each([
    ["off", false, false],
    ["test_users", true, false],
    ["members", true, true],
  ] as const)("a new connection for the audience %s is saved, published and allowed together", async (audience, enabled, published) => {
    const h = setup();
    const saved = await h.service.saveMcpServerWithAudience("tenant-1", {
      ...input, upstreamAuthType: undefined, upstreamAuthName: undefined, upstreamAuthSecret: undefined
    }, audience, undefined, audit);
    expect(saved).toMatchObject({ isPublished: published });
    expect(h.stores.createMcpServer).toHaveBeenCalledExactlyOnceWith("tenant-1", expect.objectContaining({
      enabled, createdBy: "user-1", upstreamAuthType: "none", upstreamAuthName: null, upstreamAuthSecret: null
    }), h.client);
    expect(h.stores.setMcpServerPublished).toHaveBeenCalledExactlyOnceWith("tenant-1", "crm", published, h.client);
    expect(h.setMcpServerAllowed).toHaveBeenCalledExactlyOnceWith("tenant-1", "crm", enabled, h.client);
    expect(h.auditCount()).toBe(1);
  });

  test("an edit names the version that the draft started from", async () => {
    const h = setup();
    await h.service.saveMcpServerWithAudience("tenant-1", input, "off", { serverId: "crm", expectedVersion: 3 });
    expect(h.stores.updateMcpServer).toHaveBeenCalledExactlyOnceWith("tenant-1",
      expect.objectContaining({ serverId: "crm", expectedVersion: 3, enabled: false }), h.client);
    expect(h.stores.createMcpServer).not.toHaveBeenCalled();
    expect(h.auditCount()).toBe(0);
  });

  test("a private address is refused before the transaction, and a lost server fails it", async () => {
    const h = setup({ setMcpServerPublished: async () => null });
    await expect(h.service.saveMcpServerWithAudience("tenant-1",
      { ...input, upstreamUrl: "http://169.254.169.254/latest" }, "members")).rejects.toThrow(/permitted address/);
    expect(h.stores.createMcpServer).not.toHaveBeenCalled();
    await expect(h.service.saveMcpServerWithAudience("tenant-1", input, "members")).rejects.toThrow("MCP server was not saved.");
    expect(h.setMcpServerAllowed).not.toHaveBeenCalled();
  });

  test("the audience of an inherited connection changes only the allowlist", async () => {
    const inherited = { ...server, ownerTenantId: "system", isPublished: true };
    const h = setup({ getAdminMcpServer: async () => inherited });
    await expect(h.service.setInheritedMcpAudience("tenant-1", "crm", "members", audit)).resolves.toBe(inherited);
    await h.service.setInheritedMcpAudience("tenant-1", "crm", "off");
    expect(h.setMcpServerAllowed.mock.calls).toEqual([
      ["tenant-1", "crm", true, h.client], ["tenant-1", "crm", false, h.client]
    ]);
    expect(h.auditCount()).toBe(1);
  });

  test.each([
    ["is unknown", null, "tenant-1", "members", /not an inherited/],
    ["belongs to the tenant", {}, "tenant-1", "members", /not an inherited/],
    ["is changed by the system tenant", { ownerTenantId: "system" }, "system", "off", /not an inherited/],
    ["is disabled", { ownerTenantId: "system", enabled: false }, "tenant-1", "test_users", /disabled by the system/],
    ["is for test users only", { ownerTenantId: "system" }, "tenant-1", "members", /only to test users/],
    ["is published", { ownerTenantId: "system", isPublished: true }, "tenant-1", "test_users", /published for all members/],
  ] as const)("the audience does not change when the connection %s", async (_name, state, tenantId, audience, message) => {
    const h = setup({ getAdminMcpServer: async () => (state ? { ...server, ...state } : null) });
    await expect(h.service.setInheritedMcpAudience(tenantId, "crm", audience, audit)).rejects.toThrow(message);
    expect(h.setMcpServerAllowed).not.toHaveBeenCalled();
    expect(h.auditCount()).toBe(0);
  });
});
