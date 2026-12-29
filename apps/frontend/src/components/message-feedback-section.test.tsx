// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MessageFeedbackStats } from "@cogniplane/shared-types";
import { MessageFeedbackSection } from "./message-feedback-section";

const api = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../lib/message-feedback-api", () => ({ fetchMessageFeedback: api.fetch }));
const summary = { thumbsUp: 3, thumbsDown: 1, total: 4, ratePercent: 75 };
const empty = { thumbsUp: 0, thumbsDown: 0, total: 0, ratePercent: null };
const stats: MessageFeedbackStats = {
  totals: summary,
  daily: [{ date: "2026-09-21", thumbsUp: 3, thumbsDown: 1 }],
  byModel: [
    { modelName: "Unrated", ...empty },
    { modelName: "Negative", thumbsUp: 0, thumbsDown: 2, total: 2, ratePercent: 0 },
    { modelName: "Mixed", ...summary },
    { modelName: "Positive", thumbsUp: 4, thumbsDown: 0, total: 4, ratePercent: 100 }
  ]
};
const clients: QueryClient[] = [];
function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  clients.push(client);
  render(<QueryClientProvider client={client}><MessageFeedbackSection /></QueryClientProvider>);
}
beforeEach(() => { vi.resetAllMocks(); api.fetch.mockResolvedValue(stats); });
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); });

it("shows totals and keeps the previous report visible while changing the period", async () => {
  let resolve!: (value: MessageFeedbackStats) => void;
  api.fetch.mockResolvedValueOnce(stats).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  mount();
  await screen.findByText("4 rated responses");
  expect(api.fetch).toHaveBeenCalledWith(30);
  fireEvent.click(screen.getByRole("button", { name: "7d" }));
  await screen.findByText("Loading the last 7 days. Showing the previous 30-day report until the read succeeds.");
  expect(screen.getByText("4 rated responses")).toBeTruthy();
  expect(screen.queryByText("No feedback recorded in this period.")).toBeNull();
  await act(async () => resolve({ totals: empty, daily: [], byModel: [] }));
  await screen.findByText("No feedback recorded in the displayed 7-day report.");
  expect(api.fetch).toHaveBeenLastCalledWith(7);
  expect(screen.queryByRole("table")).toBeNull();
});

it("sorts model rates in both directions with unrated models last", async () => {
  mount();
  await screen.findByText("4 rated responses");
  expect(screen.queryByText("Unrated")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "By model" }));
  await screen.findByText("Unrated");
  expect(screen.queryByText("Daily breakdown")).toBeNull();
  const table = screen.getByRole("table");
  const rate = within(table).getByRole("button", { name: "Rate, not sorted" });
  const names = () => within(table).getAllByRole("row").slice(1)
    .map(row => within(row).getAllByRole("cell")[0].textContent);
  fireEvent.click(rate);
  expect(names()).toEqual(["Positive", "Mixed", "Negative", "Unrated"]);
  expect(rate.closest("th")?.getAttribute("aria-sort")).toBe("descending");
  expect(rate.getAttribute("aria-label")).toBe("Rate, sorted descending");
  fireEvent.click(rate);
  expect(names()).toEqual(["Negative", "Mixed", "Positive", "Unrated"]);
  expect(rate.closest("th")?.getAttribute("aria-sort")).toBe("ascending");
  expect(within(table).getByText("0%")).toBeTruthy();
  expect(within(table).getByText("—")).toBeTruthy();
});

it("sorts model names ignoring case and comparing digit runs as numbers", async () => {
  const byModel = ["alpha", "Beta", "model 10", "model 2"].map(modelName => ({ modelName, ...summary }));
  api.fetch.mockResolvedValue({ ...stats, byModel });
  mount();
  await screen.findByText("4 rated responses");
  fireEvent.click(screen.getByRole("button", { name: "By model" }));
  const table = await screen.findByRole("table");
  const label = within(table).getByRole("button", { name: "Model, not sorted" });
  const names = () => within(table).getAllByRole("row").slice(1)
    .map(row => within(row).getAllByRole("cell")[0].textContent);
  fireEvent.click(label);
  expect(names()).toEqual(["alpha", "Beta", "model 2", "model 10"]);
  fireEvent.click(label);
  expect(names()).toEqual(["model 10", "model 2", "Beta", "alpha"]);
});

it("sorts numeric Up/Down columns descending first and supports Shift-click secondary sort", async () => {
  const byModel = [
    { modelName: "TieLow", thumbsUp: 5, thumbsDown: 1, total: 6, ratePercent: 83 },
    { modelName: "TieHigh", thumbsUp: 5, thumbsDown: 4, total: 9, ratePercent: 56 },
    { modelName: "Top", thumbsUp: 9, thumbsDown: 0, total: 9, ratePercent: 100 }
  ];
  api.fetch.mockResolvedValue({ ...stats, byModel });
  mount();
  await screen.findByText("4 rated responses");
  fireEvent.click(screen.getByRole("button", { name: "By model" }));
  const table = await screen.findByRole("table");
  const up = within(table).getByRole("button", { name: "Up, not sorted" });
  const down = within(table).getByRole("button", { name: "Down, not sorted" });
  const names = () => within(table).getAllByRole("row").slice(1)
    .map(row => within(row).getAllByRole("cell")[0].textContent);

  // First click on Up sorts descending (9, 5, 5).
  fireEvent.click(up);
  expect(names()[0]).toBe("Top");
  expect(up.closest("th")?.getAttribute("aria-sort")).toBe("descending");

  // Shift-click on Down sorts tied Up rows by Down descending (4 before 1).
  fireEvent.click(down, { shiftKey: true });
  expect(names()).toEqual(["Top", "TieHigh", "TieLow"]);
});

it("keeps the local reload mounted and focused through a failed-first-read retry and blocks duplicate reads", async () => {
  let resolve!: (value: MessageFeedbackStats) => void;
  api.fetch.mockRejectedValueOnce(new Error("Reporting unavailable"))
    .mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  mount();
  await screen.findByRole("alert");
  const reload = screen.getByRole("button", { name: "Reload feedback" });
  reload.focus();
  fireEvent.click(reload);
  fireEvent.click(reload);
  await waitFor(() => expect(api.fetch).toHaveBeenCalledTimes(2));
  expect(screen.getByRole("button", { name: "Reload feedback" })).toBe(reload);
  expect(document.activeElement).toBe(reload);
  expect(reload.getAttribute("aria-disabled")).toBe("true");
  expect(screen.queryByText("0 rated responses")).toBeNull();
  await act(async () => resolve(stats));
  await screen.findByText("4 rated responses");
  expect(document.activeElement).toBe(reload);
  expect(reload.getAttribute("aria-disabled")).toBe("false");
});

it("names the retained report's period after a different period fails without claiming zero", async () => {
  api.fetch.mockResolvedValueOnce(stats).mockRejectedValueOnce(new Error("Try later"));
  mount();
  await screen.findByText("4 rated responses");
  fireEvent.click(screen.getByRole("button", { name: "7d" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("The last 7 days could not be loaded. The 30-day report below has not been updated.");
  expect(screen.getByText("4 rated responses")).toBeTruthy();
  expect(screen.getByRole("button", { name: "7d" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.queryByText(/No feedback recorded/)).toBeNull();
  expect(screen.getByRole("button", { name: "Reload feedback" }).getAttribute("aria-describedby")).toBe(alert.id);
});

it("does not take focus back after a reload finishes", async () => {
  let resolve!: (value: MessageFeedbackStats) => void;
  api.fetch.mockRejectedValueOnce(new Error("Retry later"))
    .mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  mount();
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", { name: "Reload feedback" }));
  const period = screen.getByRole("button", { name: "30d" });
  period.focus();
  await act(async () => resolve(stats));
  await screen.findByText("4 rated responses");
  expect(document.activeElement).toBe(period);
});

it("shows a request failure and can recover by selecting another period", async () => {
  api.fetch.mockRejectedValueOnce(new Error("Reporting unavailable"));
  mount();
  await screen.findByText("Reporting unavailable");
  expect(screen.queryByText("No feedback recorded in this period.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "7d" }));
  await screen.findByText("4 rated responses");
  expect(screen.queryByText("Reporting unavailable")).toBeNull();
});

it("explains an unavailable route without showing empty report controls", async () => {
  api.fetch.mockRejectedValue(new Error("Route GET:/admin/message-feedback?days=30 not found"));
  mount();
  await screen.findByText("Message feedback reporting is not available on this deployment yet.");
  expect(screen.queryByRole("button", { name: "7d" })).toBeNull();
  expect(screen.queryByText("No feedback recorded in this period.")).toBeNull();
});

it("preserves primary sort column priority when shift-toggling an existing column", async () => {
  api.fetch.mockResolvedValue({
    ...stats,
    byModel: [
      { modelName: "model-low-up-mid-down", thumbsUp: 1, thumbsDown: 3, total: 4, ratePercent: 25 },
      { modelName: "model-high-up-low-down", thumbsUp: 5, thumbsDown: 1, total: 6, ratePercent: 83 },
      { modelName: "model-high-up-high-down", thumbsUp: 5, thumbsDown: 8, total: 13, ratePercent: 38 }
    ]
  });
  mount();
  await screen.findByText("4 rated responses");
  fireEvent.click(screen.getByRole("button", { name: "By model" }));
  await screen.findByText("model-low-up-mid-down");

  const byModelTable = screen.getByRole("table");
  const upHeader = within(byModelTable).getByRole("columnheader", { name: /^Up/ });
  const downHeader = within(byModelTable).getByRole("columnheader", { name: /^Down/ });

  // Click Up (desc), Shift-click Down (secondary desc), then Shift-click Up (flip Up to asc while keeping Up primary).
  fireEvent.click(within(upHeader).getByRole("button"));
  fireEvent.click(within(downHeader).getByRole("button"), { shiftKey: true });
  fireEvent.click(within(upHeader).getByRole("button"), { shiftKey: true });

  const modelOrder = within(byModelTable)
    .getAllByRole("row")
    .slice(1)
    .map((row) => row.querySelector("td")?.textContent);
  expect(modelOrder).toEqual([
    "model-low-up-mid-down",
    "model-high-up-high-down",
    "model-high-up-low-down"
  ]);
});
