// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AdminArtifactRow } from "@cogniplane/shared-types";

import { ApiError } from "../../../lib/api-client";
import { AdminArtifactsSection } from "./admin-artifacts-section";

const api = vi.hoisted(() => ({ list: vi.fn(), download: vi.fn(), replace: vi.fn(), search: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: api.replace }), usePathname: () => "/admin/artifacts",
  useSearchParams: () => new URLSearchParams(api.search)
}));
vi.mock("../../../lib/admin-api", () => ({ listAdminArtifacts: api.list, createAdminArtifactDownload: api.download }));

function file(overrides: Partial<AdminArtifactRow> = {}): AdminArtifactRow {
  return {
    artifactId: "artifact-1", sessionId: "session 1", sessionName: "Forecast chat", projectId: null, projectName: null,
    userId: "member-1",
    userEmail: "one@example.test", artifactType: "upload", artifactName: "forecast.csv", tags: [], description: "",
    mimeType: "text/csv", fileSizeBytes: 2048, status: "ready", pii: null, canDownload: true,
    createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z", ...overrides
  };
}
const second = file({
  artifactId: "artifact-2", sessionId: "session-2", sessionName: "", userId: "member-2", userEmail: null,
  artifactName: "notes.md", artifactType: "generated", tags: ["finance"], description: "Meeting notes"
});

const clients: QueryClient[] = [];
function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  clients.push(client);
  return render(<QueryClientProvider client={client}><AdminArtifactsSection /></QueryClientProvider>);
}
const row = (name: string) => screen.getByText(name).closest("[role=listitem]") as HTMLElement;
const lastParams = () => api.list.mock.calls.at(-1)![0];

beforeEach(() => {
  vi.resetAllMocks();
  api.search = "";
  api.list.mockResolvedValue({ items: [file(), second], nextCursor: null });
});
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); vi.useRealTimers(); });

it("names the project of a file of a project chat, and says that project files are listed", async () => {
  api.list.mockResolvedValue({
    items: [
      file({ projectId: "project-1", projectName: "Research" }),
      // A project with no name in the response: the id shows.
      file({ artifactId: "artifact-3", artifactName: "plan.md", projectId: "project-2", projectName: null }),
      second
    ],
    nextCursor: null
  });
  mount();

  expect(within(await waitFor(() => row("forecast.csv"))).getByText(/Project: Research/)).toBeTruthy();
  expect(within(row("plan.md")).getByText(/Project: project-2/)).toBeTruthy();
  // A file of a personal chat shows no project.
  expect(within(row("notes.md")).queryByText(/Project:/)).toBeNull();
  expect(screen.getByText(/also when you have no role in the project/)).toBeTruthy();
});

it("lists the files of two members with the owner, the session link and the file details", async () => {
  mount();

  const first = within(await waitFor(() => row("forecast.csv")));
  expect(first.getByText(/one@example\.test/)).toBeTruthy();
  expect(first.getByRole("link", { name: "Forecast chat" }).getAttribute("href")).toBe("/admin/sessions/session%201");
  expect(first.getByText("Uploaded")).toBeTruthy();
  expect(first.getByText("2.0 KB")).toBeTruthy();
  const other = within(row("notes.md"));
  // A member with no email shows the user ID. A session with no name still has a link.
  expect(other.getByText(/member-2/)).toBeTruthy();
  expect(other.getByRole("link", { name: "Open session" }).getAttribute("href")).toBe("/admin/sessions/session-2");
  expect(other.getByText("Meeting notes")).toBeTruthy();
  expect(within(other.getByRole("list", { name: "Tags" })).getByText("finance")).toBeTruthy();
  expect(screen.getByText("Showing 2 files")).toBeTruthy();
  expect(api.list).toHaveBeenCalledExactlyOnceWith({ sort: "created_desc", cursor: undefined });
});

it("starts from the filters of a bookmark, debounces typed filters and clears them at once", async () => {
  api.search = "userId=member-1&status=failed&sort=name_asc";
  mount();
  await screen.findByText("forecast.csv");
  expect(lastParams()).toEqual({ userId: "member-1", status: ["failed"], sort: "name_asc", cursor: undefined });
  expect((screen.getByRole("textbox", { name: "Filter by member user ID" }) as HTMLInputElement).value).toBe("member-1");

  vi.useFakeTimers();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "budget" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Filter by exact tag" }), { target: { value: "q4" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Filter by member user ID" }), { target: { value: "member-2" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(299); });
  expect(api.list).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(lastParams()).toEqual({ userId: "member-2", q: "budget", tag: "q4", status: ["failed"], sort: "name_asc", cursor: undefined });
  expect(api.replace).toHaveBeenLastCalledWith("/admin/artifacts?q=budget&tag=q4&status=failed&sort=name_asc&userId=member-2");

  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
  expect(api.replace).toHaveBeenLastCalledWith("/admin/artifacts");
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(lastParams()).toEqual({ sort: "created_desc", cursor: undefined });
});

it("filters to the member of a row without a pause, and then offers no member action", async () => {
  api.list.mockResolvedValueOnce({ items: [file(), second], nextCursor: null })
    .mockResolvedValueOnce({ items: [second], nextCursor: null });
  mount();
  await screen.findByText("forecast.csv");

  fireEvent.click(screen.getByRole("button", { name: "Member's files: member-2" }));

  expect(await screen.findByText("Showing 1 file")).toBeTruthy();
  expect(screen.queryByText("forecast.csv")).toBeNull();
  expect(lastParams()).toEqual({ userId: "member-2", sort: "created_desc", cursor: undefined });
  expect((screen.getByRole("textbox", { name: "Filter by member user ID" }) as HTMLInputElement).value).toBe("member-2");
  expect(api.replace).toHaveBeenLastCalledWith("/admin/artifacts?userId=member-2");
  expect(within(row("notes.md")).queryByRole("button", { name: /Member's files/ })).toBeNull();
});

it("loads the next page from the cursor and appends it", async () => {
  api.list.mockResolvedValueOnce({ items: [file()], nextCursor: "page-2" })
    .mockResolvedValueOnce({ items: [second], nextCursor: null });
  mount();
  await screen.findByText("forecast.csv");
  expect(screen.getByText("Showing 1 file+")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Load more" }));

  await screen.findByText("notes.md");
  expect(screen.getByText("forecast.csv")).toBeTruthy();
  expect(lastParams()).toEqual({ sort: "created_desc", cursor: "page-2" });
  expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  expect(screen.getByText("Showing 2 files")).toBeTruthy();
});

it("keeps the loaded files when the next page fails and retries the same cursor", async () => {
  api.list.mockResolvedValueOnce({ items: [file()], nextCursor: "page-2" })
    .mockRejectedValueOnce(new Error("Page unavailable"))
    .mockResolvedValueOnce({ items: [second], nextCursor: null });
  mount();
  await screen.findByText("forecast.csv");
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));

  expect((await screen.findByRole("alert")).textContent).toContain("Page unavailable");
  expect(screen.getByText("The loaded files are still shown.")).toBeTruthy();
  expect(screen.getByText("forecast.csv")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Retry loading more" }));
  await screen.findByText("notes.md");
  expect(api.list.mock.calls.slice(1).map(([params]) => params.cursor)).toEqual(["page-2", "page-2"]);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("shows a first-load failure with a retry, and no empty state", async () => {
  api.list.mockRejectedValueOnce(new Error("Temporarily unavailable"));
  mount();

  expect((await screen.findByRole("alert")).textContent).toContain("Temporarily unavailable");
  expect(screen.queryByText("No files yet.")).toBeNull();
  expect(screen.queryByText(/Showing/)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText("forecast.csv");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("says that the index is not available on a backend without the route, with no retry", async () => {
  api.list.mockRejectedValue(new ApiError({ status: 404, code: "not_found", method: "GET", path: "/admin/artifacts", message: "Not found" }));
  mount();

  expect((await screen.findByRole("alert")).textContent).toBe("The admin file index is not available on this deployment yet.");
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.queryByRole("list", { name: "Files" })).toBeNull();
});

it("tells an empty organization from an empty filter result", async () => {
  api.list.mockResolvedValue({ items: [], nextCursor: null });
  mount();
  expect(await screen.findByText("No files yet.")).toBeTruthy();
  cleanup();

  api.search = "q=missing";
  mount();
  expect(await screen.findByText("No files match these filters.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(await screen.findByText("No files yet.")).toBeTruthy();
});

it("does not offer a download that the backend refuses, and gives the reason", async () => {
  api.list.mockResolvedValue({
    items: [
      file({ artifactName: "blocked.pdf", pii: { status: "blocked" }, canDownload: false }),
      file({ artifactId: "artifact-3", artifactName: "pending.pdf", status: "pending", pii: { status: "pending" }, canDownload: false })
    ],
    nextCursor: null
  });
  mount();

  const blocked = within(await waitFor(() => row("blocked.pdf")));
  const button = blocked.getByRole("button", { name: "Download blocked.pdf" }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent)
    .toBe("Download is unavailable because the PII policy blocked this file.");
  const pending = within(row("pending.pdf"));
  expect((pending.getByRole("button", { name: "Download pending.pdf" }) as HTMLButtonElement).disabled).toBe(true);
  expect(pending.getByText("Pending")).toBeTruthy();
  expect(pending.getByText("Download will be available when the file is ready.")).toBeTruthy();
  fireEvent.click(button);
  expect(api.download).not.toHaveBeenCalled();
});

it("starts one download for each file and keeps a failure in the row of its file", async () => {
  const reject: Record<string, (error: Error) => void> = {};
  api.download.mockImplementation((id: string) => new Promise((_resolve, fail) => { reject[id] = fail; }));
  mount();
  const first = within(await waitFor(() => row("forecast.csv")));

  fireEvent.click(first.getByRole("button", { name: "Download forecast.csv" }));
  const busy = await first.findByRole("button", { name: "Preparing download of forecast.csv" }) as HTMLButtonElement;
  expect(busy.disabled).toBe(true);
  expect(api.download).toHaveBeenCalledExactlyOnceWith("artifact-1");
  expect((within(row("notes.md")).getByRole("button", { name: "Download notes.md" }) as HTMLButtonElement).disabled).toBe(false);

  await act(async () => reject["artifact-1"]!(new Error("This file is not ready.")));
  expect(first.getByRole("alert").textContent).toBe("This file is not ready.");
  expect(within(row("notes.md")).queryByRole("alert")).toBeNull();
  expect((first.getByRole("button", { name: "Download forecast.csv" }) as HTMLButtonElement).disabled).toBe(false);
});
