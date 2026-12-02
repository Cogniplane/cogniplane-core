// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Artifact } from "@cogniplane/shared-types";
import { ApiError } from "../lib/api-client";
import { ArtifactBrowser } from "./artifact-browser";
import {
  ArtifactPreviewTooLargeError, TEXT_PREVIEW_MAX_BYTES, TEXT_PREVIEW_TOO_LARGE_MESSAGE
} from "../lib/artifact-preview";

const api = vi.hoisted(() => ({
  relationships: vi.fn(), browse: vi.fn(), remove: vi.fn(), preview: vi.fn(), download: vi.fn(), replace: vi.fn(), error: vi.fn(), search: ""
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: api.replace }), usePathname: () => "/artifacts",
  useSearchParams: () => new URLSearchParams(api.search)
}));
vi.mock("../lib/artifact-api", () => ({
  browseArtifacts: api.browse, getArtifactRelationships: api.relationships,
  createArtifactDownload: api.download, deleteArtifact: api.remove
}));
vi.mock("../lib/artifact-preview-loader", () => ({ loadArtifactPreview: api.preview, artifactApiBase: () => "http://localhost:3001" }));
vi.mock("sonner", () => ({ toast: { error: api.error } }));

const artifact: Artifact = {
  artifactId: "artifact-1", sessionId: "session-1", userId: "user-1", artifactType: "generated",
  sourceArtifactId: null, artifactName: "notes.md", mimeType: "text/markdown", storageBackend: "local",
  storageKey: "artifact-1/notes.md", fileSizeBytes: 42, checksumSha256: "checksum", status: "ready",
  createdByType: "user", createdByRef: "user-1", detail: {},
  createdAt: "2026-09-04T12:00:00.000Z", updatedAt: "2026-09-04T12:00:00.000Z"
};
const clients: QueryClient[] = [];
function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  clients.push(client);
  return render(<QueryClientProvider client={client}><ArtifactBrowser /></QueryClientProvider>);
}
beforeEach(() => {
  vi.resetAllMocks();
  api.search = "";
  api.browse.mockResolvedValue({ items: [artifact], nextCursor: null });
});
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); vi.useRealTimers(); });

it("keeps loaded rows when the next page fails and retries the same cursor", async () => {
  api.browse.mockResolvedValueOnce({ items: [artifact], nextCursor: "page-2" })
    .mockRejectedValueOnce(new Error("Page unavailable"))
    .mockResolvedValueOnce({ items: [{ ...artifact, artifactId: "artifact-2", artifactName: "second.md" }], nextCursor: null });
  mount();
  await screen.findByText("notes.md");
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  await screen.findByText("Page unavailable");
  expect(screen.getByText("notes.md")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Retry loading more" }));
  await screen.findByText("second.md");
  expect(screen.getByText("notes.md")).toBeTruthy();
  expect(api.browse.mock.calls.slice(1).map(([params]) => params.cursor)).toEqual(["page-2", "page-2"]);
  expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
});

it("recovers an initial fetch failure without reloading the page", async () => {
  api.browse.mockRejectedValueOnce(new Error("Temporarily unavailable"));
  mount();
  await screen.findByText("Temporarily unavailable");
  expect(screen.queryByText("No artifacts yet.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText("notes.md");
  expect(screen.queryByText("Temporarily unavailable")).toBeNull();
});

it("debounces search, preserves bookmark filters and clears immediately", async () => {
  api.search = "tag=finance&type=generated&sort=name_asc";
  api.browse.mockResolvedValue({ items: [{ ...artifact, description: "Budget forecast", tags: ["finance"] }], nextCursor: null });
  mount();
  await screen.findByText("notes.md");
  expect(screen.getByText("Budget forecast")).toBeTruthy();
  expect(within(screen.getByRole("list", { name: "Tags" })).getByText("finance")).toBeTruthy();
  expect(api.browse).toHaveBeenLastCalledWith({ tag: "finance", type: ["generated"], sort: "name_asc", cursor: undefined });
  vi.useFakeTimers();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "budget" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Filter by exact tag" }), { target: { value: "q4" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(299); });
  expect(api.browse).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(api.browse).toHaveBeenLastCalledWith({ type: ["generated"], sort: "name_asc", q: "budget", tag: "q4", cursor: undefined });
  expect(api.replace).toHaveBeenLastCalledWith("/artifacts?q=budget&tag=q4&type=generated&sort=name_asc");
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
  expect(api.replace).toHaveBeenLastCalledWith("/artifacts");
});

it("lets the reader expand and collapse a long description", async () => {
  const description = "Forecast by region. ".repeat(20);
  api.browse.mockResolvedValue({ items: [{ ...artifact, description }], nextCursor: null });
  mount();
  const toggle = await screen.findByRole("button", { name: "Show full description" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  const content = document.getElementById(toggle.getAttribute("aria-controls")!);
  expect(content?.textContent).toBe(description);
  expect(content?.classList.contains("line-clamp-2")).toBe(true);
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(content?.classList.contains("line-clamp-2")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Show less" }));
  expect(content?.classList.contains("line-clamp-2")).toBe(true);
});

it("opens and closes a real preview and reports a download failure", async () => {
  api.preview.mockResolvedValue({ kind: "text", text: "Preview contents" });
  api.download.mockRejectedValue(new Error("Download unavailable"));
  mount();
  await screen.findByText("notes.md");
  fireEvent.click(screen.getByRole("button", { name: "Preview notes.md" }));
  expect(await screen.findByRole("dialog")).toBeTruthy();
  await screen.findByText("Preview contents");
  expect(api.preview).toHaveBeenCalledWith(artifact);
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Download notes.md" }));
  await waitFor(() => expect(api.error).toHaveBeenCalledWith("Failed to download artifact."));
  expect(api.download).toHaveBeenCalledWith("artifact-1");
});

it("disables preview and download for a generated artifact still processing", async () => {
  api.browse.mockResolvedValue({ items: [{ ...artifact, status: "processing" }], nextCursor: null });
  mount();
  await screen.findByText("notes.md");
  expect((screen.getByRole("button", { name: "Preview notes.md" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "Download notes.md" }) as HTMLButtonElement).disabled).toBe(true);
});


it("announces loading and explains an empty library, including a sort-only URL", async () => {
  api.search = "sort=name_asc";
  let resolve!: (value: unknown) => void;
  api.browse.mockReturnValue(new Promise(done => { resolve = done; }));
  mount();
  expect(screen.getByRole("status").textContent).toBe("Loading artifacts…");
  await act(async () => { resolve({ items: [], nextCursor: null }); });
  await screen.findByText("No artifacts yet.");
  expect(screen.getByText(/Upload a file in a session/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
});

it("clears a filtered no-match result locally without dropping recovery", async () => {
  api.search = "q=missing&type=upload";
  api.browse.mockResolvedValueOnce({ items: [], nextCursor: null });
  mount();
  await screen.findByText("No artifacts match these filters.");
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  await screen.findByText("notes.md");
  expect(api.replace).toHaveBeenLastCalledWith("/artifacts");
  expect(api.browse).toHaveBeenLastCalledWith({ sort: "created_desc", cursor: undefined });
});

it("names filter purposes and shows readable source values while preserving multiselect enums", async () => {
  mount();
  await screen.findByText("notes.md");
  expect(screen.getByRole("combobox", { name: "Sort artifacts" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "File format" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "File status" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("button", { name: "Source" }), { key: "Enter" });
  const upload = await screen.findByRole("menuitemcheckbox", { name: "Uploaded" });
  fireEvent.click(upload);
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Generated" }));
  await waitFor(() => expect(api.browse).toHaveBeenLastCalledWith({ sort: "created_desc", type: ["upload", "generated"], cursor: undefined }));
  expect(screen.getByRole("menuitemcheckbox", { name: "Uploaded" }).getAttribute("aria-checked")).toBe("true");
});

it("explains unsupported formats separately from processing and keeps full contextual names", async () => {
  const fullName = "A very long supporting research archive with customer evidence.zip";
  api.browse.mockResolvedValue({ items: [
    { ...artifact, artifactName: fullName, mimeType: "application/zip" },
    { ...artifact, artifactId: "processing", artifactName: "Processing.pdf", status: "processing" }
  ], nextCursor: null });
  mount();
  await screen.findByText(fullName);
  const row = screen.getByText(fullName).closest('[role="listitem"]') as HTMLElement;
  expect(within(row).getByText(/Preview is not supported/)).toBeTruthy();
  expect((within(row).getByRole("button", { name: `Preview ${fullName}` }) as HTMLButtonElement).disabled).toBe(true);
  expect((within(row).getByRole("button", { name: `Download ${fullName}` }) as HTMLButtonElement).disabled).toBe(false);
  expect(screen.getByText("Preview and download will be available when the file is ready.")).toBeTruthy();
});

it("refuses an oversized text preview with download guidance, no retry, and a working download", async () => {
  const large = { ...artifact, fileSizeBytes: TEXT_PREVIEW_MAX_BYTES + 1 };
  api.browse.mockResolvedValue({ items: [large], nextCursor: null });
  api.preview.mockRejectedValue(new ArtifactPreviewTooLargeError());
  api.download.mockRejectedValue(new Error("Download unavailable"));
  mount();
  await screen.findByText("notes.md");
  fireEvent.click(screen.getByRole("button", { name: "Preview notes.md" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(TEXT_PREVIEW_TOO_LARGE_MESSAGE);
  expect(screen.queryByRole("button", { name: "Retry preview" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Download notes.md" }));
  await waitFor(() => expect(api.download).toHaveBeenCalledWith("artifact-1"));
});

it("announces preview failure and retries the same artifact without changing eligibility", async () => {
  api.preview.mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValueOnce({ kind: "text", text: "Recovered preview" });
  mount();
  await screen.findByText("notes.md");
  fireEvent.click(screen.getByRole("button", { name: "Preview notes.md" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Failed to load preview");
  fireEvent.click(screen.getByRole("button", { name: "Retry preview" }));
  await screen.findByText("Recovered preview");
  expect(api.preview.mock.calls.map(([target]) => target)).toEqual([artifact, artifact]);
  expect(screen.queryByRole("button", { name: "Retry preview" })).toBeNull();
});

it("confirms the exact selection across pages and filters, and retries only failed deletes", async () => {
  const second = { ...artifact, artifactId: "second", artifactName: "second.md" };
  api.browse.mockImplementation(async ({ q, cursor }) => q || cursor
    ? { items: [second], nextCursor: null } : { items: [artifact], nextCursor: "next" });
  api.remove.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Unavailable"))
    .mockResolvedValueOnce(undefined);
  mount();
  fireEvent.click(await screen.findByRole("checkbox", { name: "Select notes.md" }));
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: "Select second.md" }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "second" } });
  await screen.findByText(/2 of 20 selected \(1 outside this view\)/);
  const open = () => fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
  open();
  const dialog = within(await screen.findByRole("alertdialog"));
  expect(dialog.getByText("notes.md")).toBeTruthy();
  expect(dialog.getByText("second.md")).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(api.remove).not.toHaveBeenCalled();
  open();
  fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
  await screen.findByText("second.md — Request failed. Try again.");
  expect(screen.getByText("notes.md — Deleted.")).toBeTruthy();
  expect(screen.getByText("1 of 20 selected.")).toBeTruthy();
  open();
  expect(within(screen.getByRole("alertdialog")).queryByText("notes.md")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
  await screen.findByText("second.md — Deleted.");
  expect(api.remove.mock.calls.map(([id]) => id)).toEqual(["artifact-1", "second", "second"]);
});

it("offers a downloadable ZIP and clears its link when a retry produces no files", async () => {
  const denied = { ...artifact, artifactId: "denied", artifactName: "restricted.md" };
  api.browse.mockResolvedValue({ items: [artifact, denied], nextCursor: null });
  api.download.mockResolvedValueOnce({ url: "/downloads/one" }).mockRejectedValue(new Error("Access changed"));
  vi.stubGlobal("fetch", vi.fn(async () => new Response("allowed")));
  const createUrl = vi.fn(() => "blob:zip");
  const revokeUrl = vi.fn();
  class TestURL extends URL {
    static override createObjectURL = createUrl;
    static override revokeObjectURL = revokeUrl;
  }
  vi.stubGlobal("URL", TestURL);
  try {
    mount();
    for (const name of ["notes.md", "restricted.md"]) {
      fireEvent.click(await screen.findByRole("checkbox", { name: `Select ${name}` }));
    }
    fireEvent.click(screen.getByRole("button", { name: "Export selected" }));
    const link = await screen.findByRole("link", { name: "Download prepared ZIP" });
    expect(link.getAttribute("href")).toBe("blob:zip");
    expect(link.getAttribute("download")).toBe("artifacts.zip");
    expect(createUrl.mock.calls).toHaveLength(1);
    expect(screen.getByText("notes.md — Included in ZIP.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Export selected" }));
    await screen.findByText("restricted.md — Request failed. Try again.");
    expect(screen.queryByRole("link", { name: "Download prepared ZIP" })).toBeNull();
    expect(revokeUrl).toHaveBeenCalledWith("blob:zip");
    expect(api.download.mock.calls.map(([id]) => id)).toEqual(["artifact-1", "denied", "denied"]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(["Stop", "leave"])("finishes one confirmed delete when the user chooses to %s", async action => {
  const second = { ...artifact, artifactId: "later", artifactName: "later.md" };
  api.browse.mockResolvedValue({ items: [artifact, second], nextCursor: null });
  let finish!: () => void;
  api.remove.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const view = mount();
  for (const name of ["notes.md", "later.md"]) fireEvent.click(await screen.findByRole("checkbox", { name: `Select ${name}` }));
  fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
  const confirm = screen.getByRole("button", { name: "Confirm delete" });
  act(() => { confirm.click(); confirm.click(); });
  expect(api.remove.mock.calls.map(([id]) => id)).toEqual(["artifact-1"]);
  if (action === "leave") view.unmount();
  else fireEvent.click(screen.getByRole("button", { name: "Stop after current file" }));
  await act(async () => { finish(); });
  expect(api.remove).toHaveBeenCalledTimes(1);
  if (action === "Stop") {
    expect(await screen.findByText("later.md — Skipped.")).toBeTruthy();
    expect(screen.getByText("notes.md — Deleted.")).toBeTruthy();
  }
});

it("follows related files outside the library filters and uses the selected file for preview and download", async () => {
  api.search = "q=notes";
  const root = { artifactId: artifact.artifactId, artifactName: artifact.artifactName };
  const middle = { artifactId: "middle", artifactName: "summary.md" };
  const leaf = { artifactId: "leaf", artifactName: "restricted.md" };
  const metadata = { mimeType: "text/markdown", fileSizeBytes: 12, canReadContent: true };
  api.relationships.mockImplementation(async (id: string) => {
    if (id === root.artifactId) return { artifact: { ...root, ...metadata }, source: null, derived: [middle], nextCursor: null };
    if (id === middle.artifactId) return { artifact: { ...middle, ...metadata }, source: root, derived: [leaf], nextCursor: null };
    return { artifact: { ...leaf, ...metadata, canReadContent: false }, source: middle, derived: [], nextCursor: null };
  });
  api.preview.mockRejectedValueOnce(new Error("Transient failure")).mockResolvedValueOnce({ kind: "text", text: "Selected content" });
  api.download.mockRejectedValue(new Error("Download unavailable"));
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Related files for notes.md" }));
  const dialog = await screen.findByRole("dialog", { name: "Related files" });
  expect(await within(dialog).findByText("No source file available.")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: middle.artifactName }));
  await within(dialog).findByRole("heading", { name: middle.artifactName });
  fireEvent.click(within(dialog).getByRole("button", { name: "Preview" }));
  const preview = await screen.findByRole("dialog", { name: middle.artifactName });
  fireEvent.click(await within(preview).findByRole("button", { name: "Retry preview" }));
  await within(preview).findByText("Selected content");
  expect(api.preview.mock.calls.map(([file]) => file.artifactId)).toEqual([middle.artifactId, middle.artifactId]);
  fireEvent.click(within(preview).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: middle.artifactName })).toBeNull());
  fireEvent.click(within(dialog).getByRole("button", { name: "Download" }));
  await waitFor(() => expect(api.download).toHaveBeenCalledWith(middle.artifactId));
  fireEvent.click(within(dialog).getByRole("button", { name: leaf.artifactName }));
  await within(dialog).findByRole("heading", { name: leaf.artifactName });
  for (const name of ["Preview", "Download"]) {
    expect((within(dialog).getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
  }
  fireEvent.click(within(dialog).getByRole("button", { name: middle.artifactName }));
  await within(dialog).findByRole("heading", { name: middle.artifactName });
  expect(api.relationships.mock.calls.map(([id]) => id)).toEqual([root.artifactId, middle.artifactId, leaf.artifactId, middle.artifactId]);
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("notes");
});

it("retries a failed relationship page without showing links from the preceding page", async () => {
  const data = { artifact: { ...artifact, canReadContent: true }, source: null };
  const first = { ...data, derived: [{ artifactId: "one", artifactName: "first.md" }], nextCursor: "one" };
  api.relationships.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("Access changed"))
    .mockResolvedValueOnce({ ...data, derived: [{ artifactId: "two", artifactName: "second.md" }], nextCursor: null })
    .mockResolvedValueOnce(first);
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Related files for notes.md" }));
  const dialog = await screen.findByRole("dialog", { name: "Related files" });
  fireEvent.click(await within(dialog).findByRole("button", { name: "Next page" }));
  expect(await within(dialog).findByRole("alert")).toBeTruthy();
  expect(within(dialog).queryByText("first.md")).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
  await within(dialog).findByRole("button", { name: "second.md" });
  fireEvent.click(within(dialog).getByRole("button", { name: "First page" }));
  await within(dialog).findByText("first.md");
  expect(api.relationships.mock.calls.map(([, cursor]) => cursor)).toEqual([null, "one", "one", null]);
});

it("returns to the previous file when a related file becomes unavailable", async () => {
  const link = { artifactId: "removed", artifactName: "older.md" };
  const from = { artifact: { ...artifact, canReadContent: true }, source: link, derived: [], nextCursor: null };
  api.relationships.mockResolvedValueOnce(from)
    .mockRejectedValueOnce(new ApiError({ status: 404, code: "artifact_not_found", method: "GET", path: "/artifacts/removed/relationships", message: "Unavailable" }))
    .mockResolvedValueOnce({ ...from, source: null });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Related files for notes.md" }));
  const dialog = await screen.findByRole("dialog", { name: "Related files" });
  fireEvent.click(await within(dialog).findByRole("button", { name: link.artifactName }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("This file is no longer available.");
  fireEvent.click(within(dialog).getByRole("button", { name: "Back to previous file" }));
  await within(dialog).findByText("No source file available.");
  expect(within(dialog).getByRole("heading", { name: "notes.md" })).toBeTruthy();
  expect(within(dialog).queryByText(link.artifactName)).toBeNull();
});
