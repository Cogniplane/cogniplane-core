// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { DepartureReview } from "./departure-review";

const preview = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/admin-api", () => ({ previewDeparture: preview }));
afterEach(cleanup);

test("archive warns about the current review and upload dependency without assigning a new reviewer", async () => {
  preview.mockResolvedValue({
    role: "member",
    revision: "current",
    resources: [],
    candidates: [],
    connections: [],
    jobs: 1,
    reviews: 0,
    invitations: 0,
    publications: [
      {
        name: "Weekly revenue",
        revision: 3,
        scheduled: true,
        reads: true,
        reviews: true,
        uploads: true,
        otherUploader: false
      },
      { name: "Team report", revision: 1, reads: true, reviews: false, readerImpact: "team_remaining" },
      { name: "Suspended report", revision: 4, scheduled: false, reads: true, historyOnly: true },
      { name: "Previous report", revision: 2, scheduled: false, reviews: true, retired: true }
    ]
  });
  const confirm = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DepartureReview userId="reviewer" owner confirm={confirm} cancel={vi.fn()} />
    </QueryClientProvider>
  );
  await screen.findByText("Weekly revenue · Revision 3");
  expect(screen.getByText(/Future publication needs a new review/)).toBeTruthy();
  expect(screen.getByText(/Report retired/)).toBeTruthy();
  expect(screen.getAllByText(/Access to all published periods ends/)).toHaveLength(3);
  expect(screen.getByText(/can still read saved results until archive/)).toBeTruthy();
  expect(screen.queryByText(/This member is a named reader/)).toBeNull();
  expect(screen.getByText(/Other eligible team readers keep access/)).toBeTruthy();
  expect(screen.getByText(/No other active member can upload/)).toBeTruthy();
  expect(screen.queryByRole("combobox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Continue to archive" }));
  expect(confirm).toHaveBeenCalledWith({ revision: "current", successors: [] });
});
