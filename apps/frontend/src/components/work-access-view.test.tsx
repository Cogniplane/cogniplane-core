// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { WorkAccessView } from "./work-access-view";

const call = vi.hoisted(() => vi.fn());
vi.mock("../lib/api-client", async (original) => ({
  ...(await original<typeof import("../lib/api-client")>()),
  requestJson: call
}));
vi.mock("../lib/auth-context", () => ({ useAuth: () => ({ user: { tenantId: "tenant", userId: "alex" } }) }));
vi.mock("../lib/dev-mode", () => ({ DEV_MODE: false }));

afterEach(cleanup);
test("finds work by permission and keeps the destination scoped to the project", async () => {
  call.mockResolvedValue([
    {
      name: "Q1",
      assignments: [{ team: "Finance", through: ["Orders"], role: "viewer", via: "team", until: null }],
      access: {
        resource: { kind: "file", id: "f", projectId: "p", tenantId: "t" },
        decisions: [{ action: "open", via: "project" }]
      }
    },
    {
      name: "Meeting",
      access: {
        resource: { kind: "conversation", id: "s", tenantId: "t" },
        decisions: [{ action: "open", via: "personal" }]
      }
    }
  ]);
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <WorkAccessView />
    </QueryClientProvider>
  );
  expect((await screen.findByText("Q1")).getAttribute("href")).toBe("/projects?project=p");
  view.rerender(
    <QueryClientProvider client={client}>
      <WorkAccessView team="Orders" />
    </QueryClientProvider>
  );
  expect(screen.getByText("Q1")).toBeTruthy();
  expect(screen.queryByText("Meeting")).toBeNull();
  view.rerender(
    <QueryClientProvider client={client}>
      <WorkAccessView />
    </QueryClientProvider>
  );
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "personal" } });
  expect(screen.queryByText("Q1")).toBeNull();
  expect(screen.getByText("Meeting").getAttribute("href")).toBe("/?session=s");
});
