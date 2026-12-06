// @vitest-environment jsdom
//
// The two paths that show a CSV file, each from the network to the table:
// - chat: useArtifactActions -> loadArtifactPreview -> fetchArtifactContent
// - Projects: VersionPreview -> getProjectVersionText
// Both end in the shared ArtifactPreviewModal. Only the API client and the
// network are stubs, so the byte limit, the parser and the table are real.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Artifact, ProjectFile } from "@cogniplane/shared-types";

import { ArtifactPreviewModal } from "./artifact-preview-modal";
import { VersionPreview } from "./project-files";
import { useArtifactActions } from "../hooks/use-artifact-actions";
import { fetchWithAuthRetry } from "../lib/api-client";
import { TEXT_PREVIEW_MAX_BYTES, TEXT_PREVIEW_TOO_LARGE_MESSAGE } from "../lib/artifact-preview";
import { CSV_PREVIEW_MAX_ROWS } from "../lib/csv-preview";
import { wireRequest } from "../test-helpers/api-client-mock";
import { countedStream, csvOfBytes } from "../test-helpers/preview-streams";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
// The request functions are stubs. The other exports stay real.
vi.mock("../lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api-client")>()),
  ...(await import("../test-helpers/api-client-mock")).apiClientMock({ fetchWithAuthRetry: vi.fn() }),
}));

const assign = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.test");
  vi.stubGlobal("location", { ...window.location, assign });
  // The answer of POST /artifacts/:id/download-token.
  wireRequest.mockResolvedValue({
    download: { token: "tok", url: "/downloads/tok", expiresAt: "2026-12-06T00:00:00.000Z" },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** A CSV text with `rows` data rows. One row has a quoted delimiter and a quoted line break. */
function csvWithRows(rows: number): string {
  const lines = ["id,name,note", '0,"Doe, Ana","two\nlines"'];
  for (let i = 1; i < rows; i++) lines.push(`${i},name ${i},note ${i}`);
  return lines.join("\n");
}

const partNotice = (rows: number) =>
  `This preview shows only a part of the table: the first ${CSV_PREVIEW_MAX_ROWS} of ${rows} rows. Download the file to see all of it.`;

function expectTable(dialog: HTMLElement, name: string) {
  const table = within(dialog).getByRole("table", { name });
  expect(within(table).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["id", "name", "note"]);
  const firstRow = within(table).getAllByRole("row")[1]!;
  expect(within(firstRow).getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["0", "Doe, Ana", "two\nlines"]);
  return table;
}

describe("chat path", () => {
  const artifact = (fileSizeBytes: number) =>
    ({ artifactId: "a1", artifactName: "people.csv", mimeType: "text/csv", fileSizeBytes, status: "ready" }) as Artifact;

  // The same wiring as the preview modal of the chat shell.
  function ChatPreview(props: { artifact: Artifact }) {
    const actions = useArtifactActions({ onError: vi.fn() });
    return (
      <>
        <button type="button" onClick={() => void actions.openPreview(props.artifact)}>Preview</button>
        {actions.previewArtifactId ? (
          <ArtifactPreviewModal artifactName={actions.previewName} mimeType={actions.previewMimeType}
            content={actions.previewContent} imageUrl={actions.previewImageUrl} error={actions.previewError}
            pdf={actions.previewPdfSource} office={actions.previewOfficeSource} downloadError={actions.downloadError}
            onDownload={() => {
              if (actions.previewArtifactId) void actions.handleDownloadArtifact(actions.previewArtifactId);
            }}
            onClose={actions.closePreview} />
        ) : null}
      </>
    );
  }

  function serve(text: string) {
    const body = countedStream(text, 64 * 1024);
    const fetchMock = vi.fn(async () => new Response(body.stream));
    vi.stubGlobal("fetch", fetchMock);
    return { body, fetchMock };
  }

  it("shows a CSV artifact as a table and says when the row limit cuts it", async () => {
    const csv = csvWithRows(CSV_PREVIEW_MAX_ROWS + 1);
    const { fetchMock } = serve(csv);
    render(<ChatPreview artifact={artifact(csv.length)} />);

    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const dialog = await screen.findByRole("dialog", { name: "people.csv" });
    await within(dialog).findByRole("table");

    const table = expectTable(dialog, "people.csv");
    expect(within(table).getAllByRole("row").length).toBe(CSV_PREVIEW_MAX_ROWS + 1);
    expect(within(dialog).getByRole("status").textContent).toBe(partNotice(CSV_PREVIEW_MAX_ROWS + 1));
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("https://api.test/downloads/tok", expect.anything());
  });

  it("shows a CSV artifact of exactly the byte limit", async () => {
    const { body } = serve(csvOfBytes(TEXT_PREVIEW_MAX_BYTES));
    render(<ChatPreview artifact={artifact(TEXT_PREVIEW_MAX_BYTES)} />);

    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("table", {}, { timeout: 5_000 });

    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(body.cancelled()).toBe(false);
  });

  it("stops a stream that exceeds the limit, explains the limit and offers the authorized download", async () => {
    const { body } = serve(csvOfBytes(TEXT_PREVIEW_MAX_BYTES * 3));
    // The recorded size is wrong: it is under the limit.
    render(<ChatPreview artifact={artifact(512)} />);

    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const dialog = await screen.findByRole("dialog");
    expect((await within(dialog).findByRole("alert")).textContent).toBe(TEXT_PREVIEW_TOO_LARGE_MESSAGE);
    expect(within(dialog).queryByRole("table")).toBeNull();
    expect(body.cancelled()).toBe(true);
    expect(body.bytesPulled()).toBeLessThan(TEXT_PREVIEW_MAX_BYTES * 2);

    // The download asks the backend for a new token, so the backend applies its access checks.
    wireRequest.mockClear();
    fireEvent.click(within(dialog).getByRole("button", { name: "Download file" }));
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith("https://api.test/downloads/tok"));
    expect(wireRequest).toHaveBeenCalledExactlyOnceWith(
      "/artifacts/a1/download-token",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("refuses a CSV artifact with a recorded size over the limit and asks for no token", async () => {
    const { fetchMock } = serve("id\n1\n");
    render(<ChatPreview artifact={artifact(TEXT_PREVIEW_MAX_BYTES + 1)} />);

    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const dialog = await screen.findByRole("dialog");
    expect((await within(dialog).findByRole("alert")).textContent).toBe(TEXT_PREVIEW_TOO_LARGE_MESSAGE);
    expect(wireRequest).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("button", { name: "Download file" })).toBeTruthy();
  });

  it("shows in the dialog that the download failed", async () => {
    serve("id\n1\n");
    render(<ChatPreview artifact={artifact(TEXT_PREVIEW_MAX_BYTES + 1)} />);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("alert");

    wireRequest.mockRejectedValue(new Error("refused"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Download file" }));

    await waitFor(() => expect(within(dialog).getAllByRole("alert").map((alert) => alert.textContent)).toEqual([
      "Failed to download artifact.",
      TEXT_PREVIEW_TOO_LARGE_MESSAGE,
    ]));
    expect(assign).not.toHaveBeenCalled();
  });
});

describe("Projects path", () => {
  const file = (fileSizeBytes: number): ProjectFile => ({
    fileId: "f",
    folderId: null,
    name: "people.csv",
    kind: "published",
    targetFileId: null,
    baseVersionId: null,
    createdByType: "user",
    trashedAt: null,
    updatedAt: "2026-12-06T00:00:00Z",
    version: {
      versionId: "v1",
      fileId: "f",
      versionNumber: 2,
      mimeType: "text/csv",
      fileSizeBytes,
      checksumSha256: "hash",
      createdBy: "u",
      createdAt: "2026-12-06T00:00:00Z",
      restoredFromVersionId: null,
    },
  });

  function serve(text: string) {
    const body = countedStream(text, 64 * 1024);
    // The version content route sends no Content-Length.
    vi.mocked(fetchWithAuthRetry).mockResolvedValue(new Response(body.stream));
    return body;
  }

  function renderPreview(fileSizeBytes: number) {
    const onDownload = vi.fn();
    const current = file(fileSizeBytes);
    render(<VersionPreview projectId="p" file={current} version={current.version}
      onClose={vi.fn()} onDownload={onDownload} />);
    return onDownload;
  }

  it("shows a CSV version as a table and says when the row limit cuts it", async () => {
    const csv = csvWithRows(CSV_PREVIEW_MAX_ROWS + 1);
    serve(csv);
    renderPreview(csv.length);

    const dialog = await screen.findByRole("dialog", { name: "people.csv · Version 2" });
    await within(dialog).findByRole("table");

    const table = expectTable(dialog, "people.csv · Version 2");
    expect(within(table).getAllByRole("row").length).toBe(CSV_PREVIEW_MAX_ROWS + 1);
    expect(within(dialog).getByRole("status").textContent).toBe(partNotice(CSV_PREVIEW_MAX_ROWS + 1));
    expect(fetchWithAuthRetry).toHaveBeenCalledExactlyOnceWith(
      "/projects/p/library/files/f/versions/v1/content",
      { signal: expect.any(AbortSignal) },
    );
  });

  it("shows a CSV version of exactly the byte limit", async () => {
    const body = serve(csvOfBytes(TEXT_PREVIEW_MAX_BYTES));
    renderPreview(TEXT_PREVIEW_MAX_BYTES);

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("table", {}, { timeout: 5_000 });

    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(body.cancelled()).toBe(false);
  });

  it("stops a stream that exceeds the limit, explains the limit and offers the download", async () => {
    const body = serve(csvOfBytes(TEXT_PREVIEW_MAX_BYTES * 3));
    // The recorded size is wrong: it is under the limit.
    const onDownload = renderPreview(512);

    const dialog = await screen.findByRole("dialog");
    expect((await within(dialog).findByRole("alert")).textContent).toBe(TEXT_PREVIEW_TOO_LARGE_MESSAGE);
    expect(within(dialog).queryByRole("table")).toBeNull();
    expect(body.cancelled()).toBe(true);
    expect(body.bytesPulled()).toBeLessThan(TEXT_PREVIEW_MAX_BYTES * 2);

    fireEvent.click(within(dialog).getByRole("button", { name: "Download file" }));
    expect(onDownload).toHaveBeenCalledTimes(1);
  });

  it("refuses a CSV version with a recorded size over the limit and makes no request", async () => {
    serve("id\n1\n");
    const onDownload = renderPreview(TEXT_PREVIEW_MAX_BYTES + 1);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("alert").textContent).toBe(TEXT_PREVIEW_TOO_LARGE_MESSAGE);
    expect(fetchWithAuthRetry).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Download file" }));
    expect(onDownload).toHaveBeenCalledTimes(1);
  });
});
