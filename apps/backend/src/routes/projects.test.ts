import Fastify from "fastify";
import { expect, onTestFinished, test, vi } from "vitest";

import { registerProjectRoutes, type ProjectRouteStores } from "./projects.js";
import { encodeProjectListCursor, projectListFilter } from "../services/project-store.js";

const TENANT_ID = "tenant-0000-0000-0000-000000000001";
const USER_ID = "user-0000-0000-0000-000000000001";

// The paging SQL is covered by integration/project-file-job-paging.integration.test.ts.
async function listProjects(query: string) {
  const list = vi.fn(async () => ({ projects: [], nextCursor: "next" }));
  const app = Fastify();
  onTestFinished(() => app.close());
  app.addHook("preHandler", async (request) => {
    request.auth = { tenantId: TENANT_ID, userId: USER_ID, role: "member", isAdmin: false };
  });
  await registerProjectRoutes(app, { projects: { list } } as unknown as ProjectRouteStores);
  const response = await app.inject({ method: "GET", url: `/projects${query}` });
  return { response, list };
}

const at = "2026-01-02T03:04:05.123456Z";

test("the project list returns one page with the default limit and its cursor", async () => {
  const { response, list } = await listProjects("");
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ projects: [], nextCursor: "next" });
  expect(list).toHaveBeenCalledExactlyOnceWith(TENANT_ID, USER_ID,
    { archived: false, q: undefined, limit: 100, cursor: null });
});

test("the project list passes a cursor of the same filters to the store", async () => {
  const cursor = { at, projectId: "0196f7ca-8d4b-7a70-9f3f-111111111111", filter: projectListFilter({ archived: true, q: "plan" }) };
  const { response, list } = await listProjects(`?archived=true&q=%20plan%20&limit=5&cursor=${encodeProjectListCursor(cursor)}`);
  expect(response.statusCode).toBe(200);
  expect(list).toHaveBeenCalledWith(TENANT_ID, USER_ID, { archived: true, q: "plan", limit: 5, cursor });
});

test.each([
  ["not base64 JSON", "abc"],
  ["a day that does not exist", encodeProjectListCursor({ at: "2026-02-31T00:00:00.000000Z", projectId: "p1", filter: projectListFilter({}) })],
  ["a time with no microseconds", encodeProjectListCursor({ at: "2026-01-02T03:04:05Z", projectId: "p1", filter: projectListFilter({}) })],
  ["an id with other characters", encodeProjectListCursor({ at, projectId: "p1'; --", filter: projectListFilter({}) })],
  ["a cursor of other filters", encodeProjectListCursor({ at, projectId: "p1", filter: projectListFilter({ archived: true }) })],
])("the project list refuses %s with invalid_cursor", async (_name, cursor) => {
  const { response, list } = await listProjects(`?cursor=${cursor}`);
  expect(response.statusCode).toBe(400);
  expect(response.json().error).toBe("invalid_cursor");
  expect(list).not.toHaveBeenCalled();
});

test.each(["?limit=0", "?limit=201", "?limit=x", "?page=2"])("the project list refuses %s", async (query) => {
  const { response, list } = await listProjects(query);
  expect(response.statusCode).toBe(400);
  expect(list).not.toHaveBeenCalled();
});

test("the project list passes the editable filter to the store, and a cursor follows its filter", async () => {
  const { response, list } = await listProjects("?editable=true");
  expect(response.statusCode).toBe(200);
  expect(list).toHaveBeenCalledExactlyOnceWith(TENANT_ID, USER_ID,
    { archived: false, q: undefined, editable: true, limit: 100, cursor: null });

  // A cursor of the list of all readable projects is not a cursor of the editable list.
  const cursor = encodeProjectListCursor({ at, projectId: "p1", filter: projectListFilter({}) });
  expect((await listProjects(`?editable=true&cursor=${cursor}`)).response.statusCode).toBe(400);
  expect((await listProjects(`?editable=false&cursor=${cursor}`)).response.statusCode).toBe(200);
  expect((await listProjects("?editable=yes")).response.statusCode).toBe(400);
});
