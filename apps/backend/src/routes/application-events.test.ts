import Fastify from "fastify";
import { expect, onTestFinished, test, vi } from "vitest";

import type { ApplicationActionStore } from "../services/applications/application-action-store.js";
import { ApplicationDomainError } from "../services/applications/application-errors.js";
import type { ApplicationTriggerStore } from "../services/applications/application-trigger-store.js";
import type { DataRouteControl } from "../services/data-route-control.js";
import { registerApplicationActionRoutes, registerApplicationTriggerRoutes } from "./application-events.js";

const NOW = "2026-12-22T00:00:00.000Z";
const TRIGGER = {
  triggerId: "trg-1", tenantId: "t-1", applicationId: "app-1", kind: "webhook" as const, name: "Tickets", enabled: false,
  datasetId: null, webhookPath: "/webhooks/t-1/trg-1", previousSecretExpiresAt: null, createdByUserId: "u-1", createdAt: NOW, updatedAt: NOW
};

async function build(role: "owner" | "admin" | "member", over: { stepUp?: boolean; kind?: "webhook" | "dataset_refresh" } = {}) {
  const trigger = over.kind === "dataset_refresh"
    ? { ...TRIGGER, kind: "dataset_refresh" as const, datasetId: "ds-1", webhookPath: null }
    : TRIGGER;
  const triggers = {
    listTriggers: vi.fn(async () => ({ triggers: [trigger], recentEvents: [] })),
    getEvent: vi.fn(async () => null),
    getTrigger: vi.fn(async () => trigger),
    createTrigger: vi.fn(async () => ({ trigger, secret: over.kind === "dataset_refresh" ? null : "whsec_x" })),
    setEnabled: vi.fn(async (_t: string, _a: string, _id: string, enabled: boolean) => ({ ...trigger, enabled })),
    rotateSecret: vi.fn(async () => ({ trigger, secret: "whsec_y" }))
  };
  const actions = {
    listActions: vi.fn(async () => []),
    decide: vi.fn(async () => {
      throw new ApplicationDomainError(409, "action_approval_expired", "Too late.");
    })
  };
  const requireStepUpForAction = vi.fn(async (_request: unknown, reply: { code(status: number): { send(body: unknown): unknown } }) => {
    if (over.stepUp !== false) return true;
    reply.code(403).send({ error: "step_up_required" });
    return false;
  });
  const app = Fastify();
  onTestFinished(() => app.close());
  app.addHook("onRequest", async (request) => {
    request.auth = { userId: "u-1", tenantId: "t-1", role } as never;
  });
  const db = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } as never;
  registerApplicationTriggerRoutes(app, {
    db,
    triggers: triggers as unknown as ApplicationTriggerStore,
    dataRoutes: { requireStepUpForAction, ownerNotice: () => undefined } as unknown as DataRouteControl
  });
  registerApplicationActionRoutes(app, { db, actions: actions as unknown as ApplicationActionStore, coolingOffMs: 1_000 });
  return { app, triggers, actions, requireStepUpForAction };
}

const ROUTES = [
  ["GET", "/applications/app-1/triggers", undefined],
  ["GET", "/applications/app-1/trigger-events/evt-1", undefined],
  ["POST", "/applications/app-1/triggers", { kind: "webhook", name: "Tickets" }],
  ["PUT", "/applications/app-1/triggers/trg-1", { enabled: true }],
  ["POST", "/applications/app-1/triggers/trg-1/rotate-secret", {}],
  ["GET", "/application-actions", undefined],
  ["POST", "/application-actions/act-1/decision", { decision: "approve" }]
] as const;

test.each(ROUTES)("a member cannot use %s %s", async (method, url, payload) => {
  const { app, triggers, actions } = await build("member");
  const res = await app.inject({ method, url, payload });
  expect(res.statusCode).toBe(403);
  for (const store of [triggers, actions]) for (const fn of Object.values(store)) expect(fn).not.toHaveBeenCalled();
});

test("a webhook is not created, turned on or given a new secret without step-up, and it can be turned off", async () => {
  const { app, triggers } = await build("owner", { stepUp: false });
  for (const [method, url, payload] of ROUTES.slice(2, 5)) {
    expect((await app.inject({ method, url, payload })).statusCode).toBe(403);
  }
  expect(triggers.createTrigger).not.toHaveBeenCalled();
  expect(triggers.setEnabled).not.toHaveBeenCalled();
  expect(triggers.rotateSecret).not.toHaveBeenCalled();
  const off = await app.inject({ method: "PUT", url: "/applications/app-1/triggers/trg-1", payload: { enabled: false } });
  expect([off.statusCode, off.json().enabled]).toEqual([200, false]);
});

test("a dataset refresh trigger needs no step-up", async () => {
  const { app, requireStepUpForAction } = await build("admin", { stepUp: false, kind: "dataset_refresh" });
  const created = await app.inject({
    method: "POST", url: "/applications/app-1/triggers", payload: { kind: "dataset_refresh", name: "Refresh", datasetId: "ds-1" }
  });
  const on = await app.inject({ method: "PUT", url: "/applications/app-1/triggers/trg-1", payload: { enabled: true } });
  expect([created.statusCode, on.statusCode]).toEqual([201, 200]);
  expect(requireStepUpForAction).not.toHaveBeenCalled();
});

test("the answer that holds a webhook secret is not cached", async () => {
  const { app } = await build("owner");
  const res = await app.inject({ method: "POST", url: "/applications/app-1/triggers", payload: { kind: "webhook", name: "Tickets" } });
  expect([res.statusCode, res.json().secret, res.headers["cache-control"]]).toEqual([201, "whsec_x", "no-store"]);
});

test("a decision passes the live identity on, and an expired request answers 409", async () => {
  const { app, actions } = await build("owner");
  const res = await app.inject({ method: "POST", url: "/application-actions/act-1/decision", payload: { decision: "approve" } });
  expect([res.statusCode, res.json().error]).toEqual([409, "action_approval_expired"]);
  expect(actions.decide).toHaveBeenCalledWith("t-1", "act-1", { decision: "approve" }, expect.objectContaining({ userId: "u-1", role: "owner", coolingOffMs: 1_000 }));
});
