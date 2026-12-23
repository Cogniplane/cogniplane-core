import { afterEach, expect, test, vi } from "vitest";
import type { AdminHistoryEvent } from "@cogniplane/shared-types";
import { getAdminHistoryEvent, listAdminHistory } from "./admin-history-api";
import { wireRequest as request } from "../test-helpers/api-client-mock";

vi.mock("./api-client", async () => (await import("../test-helpers/api-client-mock")).apiClientMock());
const event: AdminHistoryEvent = {
  eventId: "9007199254740993", type: "admin.policy_rule.updated", category: "policies",
  title: "Policy rule changed", createdAt: "2026-11-04T14:30:00.000001Z",
  actor: { userId: null, name: "Actor no longer available" }, details: [], settingsVersion: null,
  target: { label: "Open policies", href: "/admin/policy" }
};
afterEach(() => vi.resetAllMocks());

test("sends the filters, the cursor and the signal, and returns the events of the backend", async () => {
  vi.mocked(request).mockResolvedValueOnce({ items: [event], nextCursor: "opaque-cursor" })
    .mockResolvedValueOnce({ event, comparison: null });
  const signal = new AbortController().signal;
  expect(await listAdminHistory({ category: "policies", cursor: "scope-bound", limit: 25 }, signal))
    .toEqual({ items: [event], nextCursor: "opaque-cursor" });
  expect((await getAdminHistoryEvent(event.eventId, undefined, signal)).event).toEqual(event);
  expect(request).toHaveBeenCalledWith("/admin/history?category=policies&cursor=scope-bound&limit=25", { signal });
  expect(request).toHaveBeenCalledWith(`/admin/history/${event.eventId}`, { signal });
});

test("rejects a target outside the admin contract", async () => {
  vi.mocked(request).mockResolvedValue({ event: { ...event, target: { label: "Unsafe", href: "https://fictional.example" } }, comparison: null });
  await expect(getAdminHistoryEvent(event.eventId)).rejects.toThrow();
});
