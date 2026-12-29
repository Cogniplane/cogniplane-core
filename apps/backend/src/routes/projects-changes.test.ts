import Fastify from "fastify";
import { describe, expect, onTestFinished, test, vi } from "vitest";

import { registerProjectRoutes, type ProjectRouteStores } from "./projects.js";
import { ProjectAccessError } from "../services/project-access.js";
import { FakePool } from "../test-helpers/fake-pool.js";

// The store SQL is covered by integration/projects.integration.test.ts. These
// tests cover what the routes decide: status codes, checks and their order.
const TENANT_ID = "tenant-0000-0000-0000-000000000001";
const USER_ID = "user-0000-0000-0000-000000000001";
const PROJECT_ID = "00000000-0000-4000-8000-000000000001";
const SESSION_ID = "00000000-0000-4000-8000-000000000002";
const NOW = "2026-01-02T03:04:05.000Z";

const project = {
  projectId: PROJECT_ID, name: "Plan", instructions: "", instructionsRevision: 3, referenceSessionId: "ref-1",
  approvalMode: "manual", agentFileMode: "read-only", archivedAt: null as string | null,
  createdAt: NOW, updatedAt: NOW, canEdit: true, canManage: true
};
const session = {
  sessionId: SESSION_ID, projectId: null as string | null, userId: USER_ID, sessionName: "Chat",
  status: "active", purpose: "normal", createdAt: NOW, updatedAt: NOW
};
type Fakes = Record<string, unknown>;

async function setup(overrides: {
  projects?: Fakes; sessions?: Fakes; limits?: Fakes; activeTurns?: Fakes; runtimeAdapter?: Fakes; auditEvents?: Fakes;
} = {}) {
  const release = vi.fn();
  const projects = {
    getOwned: vi.fn(async () => project as typeof project | null),
    getEditable: vi.fn(async () => project as typeof project | null),
    getReadable: vi.fn(async () => project as typeof project | null),
    getInstructionsStatus: vi.fn(async () => ({ projectId: PROJECT_ID, hasInstructions: true, instructionsRevision: 3 })),
    updateInstructions: vi.fn(async () => true),
    setApprovalMode: vi.fn(async () => true),
    setAgentFileMode: vi.fn(async () => true),
    setArchived: vi.fn(async () => true),
    create: vi.fn(async () => project),
    rename: vi.fn(async () => project),
    createSession: vi.fn(async () => SESSION_ID),
    setSession: vi.fn(async () => true),
    ...overrides.projects
  };
  const sessions = {
    getOwned: vi.fn(async () => session),
    listPage: vi.fn(async () => ({ sessions: [session], nextCursor: null })),
    ...overrides.sessions
  };
  const limits = { consumeRateLimit: vi.fn(async () => null), ...overrides.limits };
  const activeTurns = { reserveMutation: vi.fn(() => release), ...overrides.activeTurns };
  const db = new FakePool().onQuery(/INSERT INTO users/, () => ({ rows: [], rowCount: 1 }));
  const app = Fastify();
  onTestFinished(() => app.close());
  app.decorate("db", db.asPool());
  app.addHook("preHandler", async (request) => {
    request.auth = { tenantId: TENANT_ID, userId: USER_ID, role: "member", isAdmin: false };
  });
  await registerProjectRoutes(app, {
    projects, sessions, limits, activeTurns,
    artifacts: { listByProject: vi.fn(async () => []) },
    runtimeAdapter: { hasActiveTurn: () => false, ...overrides.runtimeAdapter },
    auditEvents: { ...overrides.auditEvents }
  } as unknown as ProjectRouteStores);
  const send = (method: "GET" | "POST" | "PUT", path = "", payload?: object) =>
    app.inject({ method, url: `/projects${path}`, ...(payload ? { payload } : {}) });
  return { send, projects, sessions, limits, activeTurns, release, db };
}

const ONE = `/${PROJECT_ID}`;
const ATTACH = { sessionId: SESSION_ID, confirmAudience: true };

// Each change of a project, with the store method that writes it.
const changes = [
  { name: "instructions", method: "PUT", path: `${ONE}/instructions`, body: { instructions: "Be brief", expectedRevision: 3 }, write: "updateInstructions", args: ["Be brief", 3] },
  { name: "approval mode", method: "PUT", path: `${ONE}/approval-mode`, body: { approvalMode: "automatic" }, write: "setApprovalMode", args: ["automatic"] },
  { name: "agent file mode", method: "PUT", path: `${ONE}/agent-file-mode`, body: { agentFileMode: "read-write" }, write: "setAgentFileMode", args: ["read-write"] },
  { name: "name", method: "PUT", path: ONE, body: { name: " New name " }, write: "rename", args: ["New name"] },
] as const;

describe.each(changes)("change of the project $name", ({ method, path, body, write, args }) => {
  test("writes the change as the caller and returns the project", async () => {
    const h = await setup();
    const response = await h.send(method, path, body);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ projectId: PROJECT_ID, name: "Plan" });
    expect(h.projects[write]).toHaveBeenCalledExactlyOnceWith(TENANT_ID, USER_ID, PROJECT_ID, ...args);
  });

  test("refuses an invalid body, a bad project ID and an archived project before it writes", async () => {
    const h = await setup({ projects: { getOwned: async () => ({ ...project, archivedAt: NOW }) } });
    expect((await h.send(method, path, { other: true })).statusCode).toBe(400);
    expect((await h.send(method, path.replace(PROJECT_ID, "bad"), body)).statusCode).toBe(400);
    const archived = await h.send(method, path, body);
    expect([archived.statusCode, archived.json().error]).toEqual([409, "project_archived"]);
    expect(h.projects[write]).not.toHaveBeenCalled();
  });

  test("tells a reader that the role is missing, and tells another person nothing", async () => {
    const reader = await setup({ projects: { getOwned: async () => null } });
    const refused = await reader.send(method, path, body);
    expect([refused.statusCode, refused.json().error]).toEqual([403, "project_role_required"]);
    const stranger = await setup({ projects: { getOwned: async () => null, getReadable: async () => null } });
    const hidden = await stranger.send(method, path, body);
    expect([hidden.statusCode, hidden.json().error]).toEqual([404, "project_not_found"]);
    expect(reader.projects[write]).not.toHaveBeenCalled();
    expect(stranger.projects[write]).not.toHaveBeenCalled();
  });
});

test.each(changes.slice(0, 3))("access that ends during the change of the $name answers 404", async ({ method, path, body }) => {
  const getOwned = vi.fn<() => Promise<typeof project | null>>().mockResolvedValueOnce(project).mockResolvedValue(null);
  const h = await setup({ projects: { getOwned } });
  expect((await h.send(method, path, body)).statusCode).toBe(404);
});

test("a change that the store does not apply is reported", async () => {
  const h = await setup({ projects: {
    updateInstructions: async () => false, setApprovalMode: async () => false, setAgentFileMode: async () => false,
    setArchived: async () => false, rename: async () => null
  } });
  const conflict = await h.send("PUT", changes[0].path, changes[0].body);
  expect([conflict.statusCode, conflict.json().error]).toEqual([409, "project_instructions_conflict"]);
  for (const { method, path, body } of changes.slice(1)) expect((await h.send(method, path, body)).statusCode).toBe(404);
  expect((await h.send("PUT", `${ONE}/archive`, { archived: true })).statusCode).toBe(404);
});

test("an archived project can be restored", async () => {
  const h = await setup({ projects: { getOwned: async () => ({ ...project, archivedAt: NOW }) } });
  expect((await h.send("PUT", `${ONE}/archive`, { archived: "no" })).statusCode).toBe(400);
  expect((await h.send("PUT", `${ONE}/archive`, { archived: false })).statusCode).toBe(204);
  expect(h.projects.setArchived).toHaveBeenCalledExactlyOnceWith(TENANT_ID, USER_ID, PROJECT_ID, false);
});

test("the instructions status needs a readable project", async () => {
  const h = await setup();
  expect((await h.send("GET", `${ONE}/instructions/status`)).json())
    .toEqual({ projectId: PROJECT_ID, hasInstructions: true, instructionsRevision: 3 });
  expect((await h.send("GET", "/bad/instructions/status")).statusCode).toBe(400);
  const hidden = await setup({ projects: { getInstructionsStatus: async () => null } });
  expect((await hidden.send("GET", `${ONE}/instructions/status`)).statusCode).toBe(404);
});

test("an access error of the store keeps its status and code", async () => {
  const h = await setup({ projects: {
    setArchived: async () => { throw new ProjectAccessError("project_last_owner", "Add an owner first.", 409); }
  } });
  const response = await h.send("PUT", `${ONE}/archive`, { archived: true });
  expect(response.statusCode).toBe(409);
  expect(response.json()).toMatchObject({ error: "project_last_owner", message: "Add an owner first." });
});

describe("creation of projects and chats", () => {
  test("creates the project after the user row", async () => {
    const h = await setup();
    expect((await h.send("POST", "", { name: "" })).statusCode).toBe(400);
    expect((await h.send("POST", "", { name: "Plan" })).statusCode).toBe(201);
    expect(h.db.queries.map((query) => query.values)).toEqual([[USER_ID]]);
    expect(h.projects.create).toHaveBeenCalledExactlyOnceWith(TENANT_ID, USER_ID, "Plan", undefined);
  });

  test("creates a chat for an editor", async () => {
    const h = await setup();
    const response = await h.send("POST", `${ONE}/sessions`, { name: "Chat" });
    expect(response.statusCode).toBe(201);
    expect(response.json().session.sessionId).toBe(SESSION_ID);
    expect(h.projects.getOwned).not.toHaveBeenCalled();
    expect(h.projects.createSession).toHaveBeenCalledExactlyOnceWith(TENANT_ID, USER_ID, PROJECT_ID, "Chat");
    expect(h.sessions.getOwned).toHaveBeenCalledWith(TENANT_ID, SESSION_ID, USER_ID);
  });

  test("refuses a chat with no name, for a reader, or when the project is gone", async () => {
    const h = await setup({ projects: { createSession: async () => null } });
    expect((await h.send("POST", `${ONE}/sessions`, {})).statusCode).toBe(400);
    expect((await h.send("POST", `${ONE}/sessions`, { name: "Chat" })).statusCode).toBe(404);
    const reader = await setup({ projects: { getEditable: async () => null } });
    expect((await reader.send("POST", `${ONE}/sessions`, { name: "Chat" })).statusCode).toBe(403);
    expect(reader.projects.createSession).not.toHaveBeenCalled();
  });

  test("over the limit, both routes answer 429 with Retry-After and create nothing", async () => {
    const h = await setup({ limits: {
      consumeRateLimit: vi.fn(async () => ({ error: "rate_limited", message: "Wait.", retryAfterMs: 1500 }))
    } });
    for (const path of ["", `${ONE}/sessions`]) {
      const response = await h.send("POST", path, { name: "Plan" });
      expect([response.statusCode, response.headers["retry-after"]]).toEqual([429, "2"]);
    }
    expect(h.limits.consumeRateLimit).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_ID, resource: "session_create" }));
    expect(h.projects.create).not.toHaveBeenCalled();
    expect(h.projects.createSession).not.toHaveBeenCalled();
  });
});

describe("GET /projects/:projectId/sessions", () => {
  test("passes the filters and the decoded cursor to the store", async () => {
    const h = await setup();
    const cursor = { updatedAt: NOW, sessionId: SESSION_ID };
    const encoded = Buffer.from(JSON.stringify(cursor)).toString("base64url");
    const response = await h.send("GET", `${ONE}/sessions?status=archived&limit=5&cursor=${encoded}`);
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.json()).toMatchObject({ sessions: [{ sessionId: SESSION_ID }], nextCursor: null, trashRetentionDays: 30 });
    expect(h.sessions.listPage).toHaveBeenCalledExactlyOnceWith(TENANT_ID, USER_ID, {
      status: "archived", limit: 5, cursor, projectId: PROJECT_ID, purposes: ["normal", "scheduled"]
    });
  });

  test("refuses a bad cursor, a bad project ID and an unreadable project", async () => {
    const h = await setup({ projects: { getReadable: async () => null } });
    expect((await h.send("GET", `${ONE}/sessions?cursor=abc`)).statusCode).toBe(400);
    expect((await h.send("GET", "/bad/sessions")).statusCode).toBe(400);
    expect((await h.send("GET", `${ONE}/sessions`)).statusCode).toBe(404);
    expect(h.sessions.listPage).not.toHaveBeenCalled();
  });

  test("the trash is for editors, and is empty when the retention is zero", async () => {
    const reader = await setup({ projects: { getReadable: async () => ({ ...project, canEdit: false }) } });
    const refused = await reader.send("GET", `${ONE}/sessions?status=deleted`);
    expect([refused.statusCode, refused.json().error]).toEqual([403, "project_edit_required"]);
    const editor = await setup({ sessions: { getRetentionDays: () => 0 } });
    expect((await editor.send("GET", `${ONE}/sessions?status=deleted`)).json())
      .toEqual({ sessions: [], nextCursor: null, trashRetentionDays: 0 });
    expect(editor.sessions.listPage).not.toHaveBeenCalled();
  });
});

describe("GET /projects/:projectId", () => {
  test("gives an editor the active and archived chats, the trash and the activity", async () => {
    const listPage = vi.fn(async (_tenant: string, _user: string, options: { status?: string }) => ({
      sessions: [{ ...session, sessionId: options.status ?? "active" }], nextCursor: `${options.status ?? "active"}-next`
    }));
    const listProjectActivity = vi.fn(async () => [{ eventId: "1", type: "project.created", userId: USER_ID, createdAt: NOW }]);
    const h = await setup({ sessions: { listPage }, auditEvents: { listProjectActivity } });
    const detail = (await h.send("GET", ONE)).json();
    expect(detail.sessions.map((item: { sessionId: string }) => item.sessionId)).toEqual(["active", "archived"]);
    expect(detail.sessionCursors).toEqual({ active: "active-next", archived: "archived-next" });
    expect(detail.trash).toMatchObject({ sessions: [{ sessionId: "deleted" }], nextCursor: "deleted-next", retentionDays: 30 });
    expect(detail.activity).toHaveLength(1);
    expect(detail).toMatchObject({ canManage: true, canEdit: true, files: [] });
  });

  test("does not read the trash for a reader", async () => {
    const h = await setup({ projects: { getReadable: async () => ({ ...project, canEdit: false, canManage: false }) } });
    const detail = (await h.send("GET", ONE)).json();
    expect(detail).toMatchObject({ canManage: false, canEdit: false, activity: [], trash: { sessions: [], nextCursor: null } });
    expect(h.sessions.listPage).toHaveBeenCalledTimes(2);
  });

  test("answers 404 for an unreadable project and 400 for a bad ID", async () => {
    const h = await setup({ projects: { getReadable: async () => null } });
    expect((await h.send("GET", ONE)).statusCode).toBe(404);
    expect((await h.send("GET", "/bad")).statusCode).toBe(400);
  });
});

describe("PUT /projects/:projectId/sessions", () => {
  test("adds a chat and releases its reservation", async () => {
    const h = await setup();
    expect((await h.send("PUT", `${ONE}/sessions`, ATTACH)).statusCode).toBe(204);
    expect(h.activeTurns.reserveMutation).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
    expect(h.projects.setSession).toHaveBeenCalledExactlyOnceWith(TENANT_ID, USER_ID, PROJECT_ID, SESSION_ID);
    expect(h.release).toHaveBeenCalledOnce();
  });

  test.each([
    ["the caller has no such chat", { session: null }, ATTACH, 404, "session_not_found"],
    ["the chat is archived", { session: { ...session, status: "archived" } }, ATTACH, 404, "session_not_found"],
    ["the chat belongs to a schedule", { session: { ...session, purpose: "scheduled" } }, ATTACH, 404, "session_not_found"],
    ["the request detaches the chat", {}, { ...ATTACH, attach: false }, 409, "project_session_detach_forbidden"],
    ["the chat is in another project", { session: { ...session, projectId: "other" } }, ATTACH, 409, "project_session_move_forbidden"],
    ["the project is archived", { archivedAt: NOW }, ATTACH, 409, "project_archived"],
    ["the caller did not confirm the audience", {}, { sessionId: SESSION_ID }, 409, "project_audience_confirmation_required"],
    ["a turn runs in this process", { activeTurn: true }, ATTACH, 409, "session_busy"],
    ["another change holds the chat", { reserved: true }, ATTACH, 409, "session_busy"],
  ])("refuses when %s", async (_name, state: {
    session?: object | null; archivedAt?: string; activeTurn?: boolean; reserved?: boolean;
  }, body, status, error) => {
    const h = await setup({
      projects: { getEditable: async () => ({ ...project, archivedAt: state.archivedAt ?? null }) },
      sessions: { getOwned: async () => (state.session === undefined ? session : state.session) },
      runtimeAdapter: { hasActiveTurn: () => state.activeTurn ?? false },
      ...(state.reserved ? { activeTurns: { reserveMutation: () => null } } : {})
    });
    const response = await h.send("PUT", `${ONE}/sessions`, body);
    expect([response.statusCode, response.json().error]).toEqual([status, error]);
    expect(h.projects.setSession).not.toHaveBeenCalled();
  });

  test.each([["busy", "session_busy"], [false, "project_conflict"]])(
    "releases the reservation when the store answers %s", async (result, error) => {
      const h = await setup({ projects: { setSession: async () => result } });
      const response = await h.send("PUT", `${ONE}/sessions`, ATTACH);
      expect([response.statusCode, response.json().error]).toEqual([409, error]);
      expect(h.release).toHaveBeenCalledOnce();
    });

  test("refuses an unknown field and a caller who cannot edit", async () => {
    const h = await setup();
    expect((await h.send("PUT", `${ONE}/sessions`, { ...ATTACH, other: 1 })).statusCode).toBe(400);
    const reader = await setup({ projects: { getEditable: async () => null } });
    expect((await reader.send("PUT", `${ONE}/sessions`, ATTACH)).statusCode).toBe(403);
  });
});
