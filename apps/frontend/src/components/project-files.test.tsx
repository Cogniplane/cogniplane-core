// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, afterEach, it, expect, onTestFinished, vi } from "vitest";
import type {
  Artifact,
  Project,
  ProjectFile,
  ProjectFolder,
  ProjectFolderDetail,
  ProjectLibraryFile,
} from "@cogniplane/shared-types";
import { ProjectFiles } from "./project-files";
import * as api from "../lib/project-file-api";
import * as projectApi from "../lib/project-api";
import * as apiClient from "../lib/api-client";
import { uploadArtifact } from "../lib/artifact-api";
import { takeDraftResolution } from "../lib/project-draft-resolution";
import { queryKeys } from "../lib/query-keys";
import {
  ArtifactPreviewTooLargeError,
  TEXT_PREVIEW_MAX_BYTES,
  TEXT_PREVIEW_TOO_LARGE_MESSAGE,
} from "../lib/artifact-preview";
const routerPush = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: routerPush }) }));
vi.mock("../lib/artifact-api", () => ({ uploadArtifact: vi.fn() }));
vi.mock("../lib/api-client", () => ({
  fetchModels: vi.fn(async () => ({
    models: [],
    showEffortSelector: false,
    enabledToolIds: ["project_get_conflict_context", "project_reconcile_conflict"]
  }))
}));
vi.mock("../lib/project-file-api", () => ({
  listProjectLibraryFiles: vi.fn(),
  listProjectFolders: vi.fn(),
  getProjectFolder: vi.fn(),
  listProjectFilePicker: vi.fn(),
  getProjectFilePickerSelection: vi.fn(),
  saveProjectFile: vi.fn(),
  promoteProjectDraft: vi.fn(),
  changeProjectFileLocation: vi.fn(),
  trashProjectFile: vi.fn(),
  permanentlyDeleteProjectFile: vi.fn(),
  createProjectFolder: vi.fn(),
  renameProjectFolder: vi.fn(),
  removeProjectFolder: vi.fn(),
  getProjectFileHistory: vi.fn(),
  restoreProjectFileVersion: vi.fn(),
  getProjectVersionBlob: vi.fn(),
  getProjectVersionText: vi.fn(),
  getProjectVersionPdfText: vi.fn(),
  projectVersionOfficePreviewSource: vi.fn((_projectId: string, _fileId: string, versionId: string) => ({
    key: `project-version:${versionId}`,
    load: vi.fn(),
  })),
}));
vi.mock("../lib/project-api", () => ({ createProjectSession: vi.fn(), listProjectArtifacts: vi.fn() }));
vi.mock("./artifact-preview-modal", () => ({
  ArtifactPreviewModal: (props: {
    artifactName: string;
    mimeType: string;
    content: string | null;
    imageUrl: string | null;
    error: string | null;
    office?: { key: string } | null;
    onDownload?: () => void;
    downloadError?: string | null;
    onClose: () => void;
  }) => (
    <div role="dialog" aria-label={props.artifactName} data-mime-type={props.mimeType}
      data-office-key={props.office?.key}>
      {props.downloadError ? <p data-testid="preview-download-error">{props.downloadError}</p> : null}
      {props.error ?? props.content ?? props.imageUrl ?? "Loading preview"}
      <button onClick={props.onDownload}>Download from preview</button>
      <button onClick={props.onClose}>Close preview</button>
    </div>
  ),
}));
const time = "2026-09-14T00:00:00Z";
const project: Project = {
  projectId: "p",
  referenceSessionId: "r",
  approvalMode: "organization_default",
  agentFileMode: "read-only",
  name: "Planning",
  instructions: "",
  instructionsRevision: 0,
  archivedAt: null,
  createdAt: time,
  updatedAt: time,
};
const published: ProjectFile = {
  fileId: "f",
  folderId: null,
  name: "Brief.txt",
  kind: "published",
  targetFileId: null,
  baseVersionId: null,
  createdByType: "user",
  trashedAt: null,
  updatedAt: time,
  version: {
    versionId: "v1",
    fileId: "f",
    versionNumber: 1,
    mimeType: "text/plain",
    fileSizeBytes: 5,
    checksumSha256: "hash",
    createdBy: "u",
    createdAt: time,
    restoredFromVersionId: null,
  },
};
const draft: ProjectFile = {
  ...published,
  fileId: "d",
  name: "Proposal.txt",
  folderId: "folder",
  kind: "draft",
  createdByType: "agent",
  targetFileId: "f",
  baseVersionId: "v1",
  version: { ...published.version, fileId: "d", versionId: "draft-v1" },
};
const source = {
  artifactId: "a",
  artifactName: "Output.txt",
  status: "ready",
  artifactType: "generated",
  detail: {},
} as Artifact;
const research: ProjectFolder = {
  folderId: "folder",
  parentId: null,
  name: "Research",
  deletedAt: null,
};
// In-memory stand-in for the paged library endpoints. It filters, pages, and
// derives folderPath and target like the server, so the component only sees pages.
const library = {
  files: [] as ProjectFile[],
  folders: [] as ProjectFolder[],
  pageSize: 50,
};
function setLibrary(files: ProjectFile[], folders: ProjectFolder[] = []) {
  library.files = files;
  library.folders = folders;
}
function page<T>(items: T[], cursor?: string) {
  const start = Number(cursor ?? 0);
  const end = start + library.pageSize;
  return {
    items: items.slice(start, end),
    nextCursor: end < items.length ? String(end) : null,
  };
}
function folderDetail(folderId: string): ProjectFolderDetail {
  const folder = library.folders.find((entry) => entry.folderId === folderId);
  if (!folder) throw new Error("This folder is unavailable.");
  const ancestors: ProjectFolderDetail["ancestors"] = [];
  let nearestLiveFolderId: string | null = folder.deletedAt ? null : folder.folderId;
  for (let parentId = folder.parentId; parentId; ) {
    const parent = library.folders.find((entry) => entry.folderId === parentId)!;
    ancestors.unshift({ folderId: parent.folderId, name: parent.name });
    if (!nearestLiveFolderId && !parent.deletedAt) nearestLiveFolderId = parent.folderId;
    parentId = parent.parentId;
  }
  return { folder, ancestors, ancestorsTruncated: false, nearestLiveFolderId };
}
function folderPath(folderId: string | null) {
  if (!folderId) return "Files";
  const detail = folderDetail(folderId);
  return detail.folder.deletedAt
    ? "Missing folder"
    : ["Files", ...detail.ancestors.map((entry) => entry.name), detail.folder.name].join(" / ");
}
function row(file: ProjectFile): ProjectLibraryFile {
  const target = library.files.find((entry) => entry.fileId === file.targetFileId);
  return {
    ...file,
    folderPath: file.folderId && !library.folders.some((entry) => entry.folderId === file.folderId)
      ? "Missing folder"
      : folderPath(file.folderId),
    target: target
      ? {
          fileId: target.fileId,
          name: target.name,
          currentVersionId: target.version.versionId,
          available: target.kind === "published" && !target.trashedAt,
        }
      : null,
  };
}
function pickerEntry(file: ProjectFile) {
  return {
    fileId: file.fileId,
    name: file.name,
    kind: file.kind,
    folderId: file.folderId,
    folderPath: row(file).folderPath,
    versionId: file.version.versionId,
    versionNumber: file.version.versionNumber,
  };
}
function mockLibraryApi() {
  vi.mocked(api.listProjectLibraryFiles).mockImplementation(async (_projectId, input) => {
    const q = input.q?.toLowerCase();
    const matches = library.files.filter((file) => {
      if (q && !file.name.toLowerCase().includes(q)) return false;
      if (input.section === "trash") return Boolean(file.trashedAt);
      if (file.trashedAt || file.kind !== input.section) return false;
      return input.section === "draft" || Boolean(q) || (file.folderId ?? undefined) === input.folderId;
    });
    matches.sort((a, b) =>
      input.sort === "name"
        ? a.name.localeCompare(b.name)
        : Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    );
    return page(matches.map(row), input.cursor);
  });
  vi.mocked(api.listProjectFolders).mockImplementation(async (_projectId, input) => {
    const q = input.q?.toLowerCase();
    const matches = library.folders.filter((folder) =>
      !folder.deletedAt &&
      (q ? folder.name.toLowerCase().includes(q) : folder.parentId === (input.parentId ?? null)),
    );
    return page(
      matches.map((folder) => ({ ...folder, path: folderPath(folder.folderId) })),
      input.cursor,
    );
  });
  vi.mocked(api.getProjectFolder).mockImplementation(async (_projectId, folderId) =>
    folderDetail(folderId),
  );
  vi.mocked(api.listProjectFilePicker).mockImplementation(async (_projectId, input) => {
    const q = input.q?.toLowerCase();
    const matches = library.files.filter((file) =>
      !file.trashedAt &&
      (input.kind !== "published" || file.kind === "published") &&
      (!q || file.name.toLowerCase().includes(q)),
    );
    return page(matches.map(pickerEntry), input.cursor);
  });
  vi.mocked(api.getProjectFilePickerSelection).mockImplementation(async (_projectId, ids) => ({
    items: library.files
      .filter((file) => ids.includes(file.fileId) && !file.trashedAt)
      .map(pickerEntry),
  }));
}
let client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(apiClient.fetchModels).mockResolvedValue({
    models: [],
    showEffortSelector: false,
    enabledToolIds: ["project_get_conflict_context", "project_reconcile_conflict"]
  });
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  library.pageSize = 50;
  setLibrary([published, draft], [research]);
  mockLibraryApi();
  vi.mocked(api.getProjectFileHistory).mockResolvedValue({ versions: [published.version], nextCursor: null });
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  client.clear();
});
async function open(current = project, canEdit = true, fileName = "Brief.txt") {
  render(
    <QueryClientProvider client={client}>
      <ProjectFiles project={current} canEdit={canEdit} initialSources={[source]} sourcesUpdatedAt={Date.now()} />
    </QueryClientProvider>,
  );
  await screen.findByText(fileName);
}
function secondaryAction(name: string, fileName = "Brief.txt") {
  const row = screen.getByText(fileName, { selector: "p" }).closest("li")!;
  const details = row.querySelector("details")!;
  if (!details.open) fireEvent.click(within(row).getByText("More actions"));
  return within(row).getByRole("button", { name });
}
it("uploads to the project reference session and waits for checks before publishing a participant's file", async () => {
  const pending: Artifact = { ...source, artifactId: "upload", artifactType: "upload",
    artifactName: "Report.txt", userId: "another-participant", status: "pending", detail: { pii: { status: "pending" } } };
  vi.mocked(uploadArtifact).mockResolvedValue(pending);
  vi.mocked(api.saveProjectFile).mockResolvedValue(published);
  const view = (sources: Artifact[]) => <QueryClientProvider client={client}>
    <ProjectFiles project={project} initialSources={sources} sourcesUpdatedAt={Date.now()} />
  </QueryClientProvider>;
  render(view([]));
  await screen.findByText("Brief.txt");
  fireEvent.click(screen.getByText("Add a file or draft"));
  const file = new File(["Report"], "Report.txt", { type: "text/plain" });
  fireEvent.change(screen.getByLabelText("Upload a file"), { target: { files: [file] } });
  await waitFor(() => expect(uploadArtifact).toHaveBeenCalledWith({ sessionId: "r", file }));
  await screen.findByText(/The selected file is not ready/);
  client.setQueryData(queryKeys.projects.artifacts(project.projectId), [pending]);
  fireEvent.submit(screen.getByRole("form", { name: "Save project file" }));
  expect(api.saveProjectFile).not.toHaveBeenCalled();
  client.setQueryData(queryKeys.projects.artifacts(project.projectId),
    [{ ...pending, status: "ready", detail: { pii: { status: "scanned" } } }]);
  await waitFor(() => expect((screen.getByLabelText("Source file") as HTMLSelectElement).value).toBe("upload"));
  fireEvent.submit(screen.getByRole("form", { name: "Save project file" }));
  await waitFor(() => expect(api.saveProjectFile).toHaveBeenCalledWith("p", expect.objectContaining({
    artifactId: "upload", name: "Report.txt", kind: "published",
  })));
});
it("keeps drafts project-wide and promotes only after an explicit action", async () => {
  await open();
  expect(screen.queryByText("Proposal.txt")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Drafts" }));
  await screen.findByText("Proposal.txt");
  expect(api.promoteProjectDraft).not.toHaveBeenCalled();
  expect(screen.getByText(/Files \/ Research/, { selector: "p" })).toBeTruthy();
  vi.mocked(api.promoteProjectDraft).mockRejectedValue(
    new Error("The published file changed. Your draft is preserved."),
  );
  fireEvent.click(screen.getByRole("button", { name: "Promote draft" }));
  await screen.findByRole("alert");
  expect(screen.getByText("Proposal.txt")).toBeTruthy();
  expect(api.promoteProjectDraft).toHaveBeenCalledWith("p", "d");
});
it.each(["session", "leave"])("binds the resolution click to its destination when navigating to %s", async (destination) => {
  const previousUrl = window.location.href;
  const previousState = window.history.state;
  onTestFinished(() => window.history.replaceState(previousState, "", previousUrl));
  setLibrary([
      { ...draft, baseVersionId: "v1" },
      { ...published, version: { ...published.version, versionId: "v2", versionNumber: 2 } },
    ]);
  const current: Project = { ...project, agentFileMode: "read-write" };
  vi.mocked(projectApi.createProjectSession).mockResolvedValue({ sessionId: "resolve-session" } as never);
  await open(current);
  fireEvent.click(screen.getByRole("button", { name: "Drafts" }));
  const resolve = await screen.findByRole("button", { name: "Resolve with agent" });
  fireEvent.click(resolve);
  await waitFor(() => expect(projectApi.createProjectSession).toHaveBeenCalledWith("p", "Resolve Proposal.txt"));
  await waitFor(() => expect(routerPush).toHaveBeenCalledOnce());
  const href = routerPush.mock.calls[0][0] as string;
  expect(new URL(href, window.location.origin).searchParams.get("session")).toBe("resolve-session");
  window.history.replaceState(null, "", destination === "session" ? href : "/projects");
  cleanup();
  if (destination === "session") {
    expect(takeDraftResolution(client, href)).toMatchObject({ sessionId: "resolve-session", projectId: "p", draftId: "d" });
  }
  expect(takeDraftResolution(client, href)).toBeNull();
  expect(client.getQueryData(queryKeys.sessions.list())).toBeUndefined();
});
it("hides conflict resolution when either managed tool is disabled", async () => {
  vi.mocked(apiClient.fetchModels).mockResolvedValue({
    models: [],
    showEffortSelector: false,
    enabledToolIds: ["project_get_conflict_context"]
  });
  setLibrary([
      { ...draft, baseVersionId: "v1" },
      { ...published, version: { ...published.version, versionId: "v2", versionNumber: 2 } },
    ]);
  await open({ ...project, agentFileMode: "read-write" });
  fireEvent.click(screen.getByRole("button", { name: "Drafts" }));
  expect(screen.queryByRole("button", { name: "Resolve with agent" })).toBeNull();
});
it("opens the existing preview with the selected immutable version", async () => {
  vi.mocked(api.getProjectVersionText).mockResolvedValue("Original content");
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  const dialog = await screen.findByRole("dialog");
  await within(dialog).findByText("Original content");
  // Text loads through the limited read, not as a whole blob.
  expect(api.getProjectVersionText).toHaveBeenCalledExactlyOnceWith(
    "p", "f", "v1", TEXT_PREVIEW_MAX_BYTES, expect.any(AbortSignal),
  );
  expect(api.getProjectVersionBlob).not.toHaveBeenCalled();
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Close preview" }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});
const csvFile = (fileSizeBytes: number): ProjectFile => ({
  ...published,
  name: "Data.csv",
  version: { ...published.version, mimeType: "text/csv", fileSizeBytes },
});
it("gives a CSV version at the byte limit to the shared preview", async () => {
  setLibrary([csvFile(TEXT_PREVIEW_MAX_BYTES)]);
  vi.mocked(api.getProjectVersionText).mockResolvedValue("name,score\nana,3\n");
  await open(project, true, "Data.csv");
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  const dialog = await screen.findByRole("dialog", { name: "Data.csv · Version 1" });
  await waitFor(() => expect(dialog.textContent).toContain("name,score\nana,3\n"));
  expect(dialog.getAttribute("data-mime-type")).toBe("text/csv");
  expect(api.getProjectVersionText).toHaveBeenCalledExactlyOnceWith(
    "p", "f", "v1", TEXT_PREVIEW_MAX_BYTES, expect.any(AbortSignal),
  );
});
it("refuses a CSV version over the byte limit before a request and offers the download", async () => {
  setLibrary([csvFile(TEXT_PREVIEW_MAX_BYTES + 1)]);
  const blob = new Blob(["name,score\n"]);
  vi.mocked(api.getProjectVersionBlob).mockResolvedValue(blob);
  const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:download");
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  onTestFinished(() => {
    createObjectURL.mockRestore();
    click.mockRestore();
  });
  await open(project, true, "Data.csv");
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain(TEXT_PREVIEW_TOO_LARGE_MESSAGE);
  // The recorded size refuses the file: no part of it is read for the preview.
  expect(api.getProjectVersionText).not.toHaveBeenCalled();
  expect(api.getProjectVersionBlob).not.toHaveBeenCalled();
  // The download is the same authorized request as the Download action of the row.
  fireEvent.click(within(dialog).getByRole("button", { name: "Download from preview" }));
  await waitFor(() => expect(api.getProjectVersionBlob).toHaveBeenCalledExactlyOnceWith("p", "f", "v1"));
  await waitFor(() => expect(createObjectURL).toHaveBeenCalledWith(blob));
  expect(click).toHaveBeenCalledTimes(1);
});
it("shows a failed download in the preview, and not the failure of an earlier download", async () => {
  vi.mocked(api.getProjectVersionText).mockResolvedValue("Original content");
  vi.mocked(api.getProjectVersionBlob).mockRejectedValue(new Error("The file is not available."));
  await open();
  // A download from the row fails before the preview opens.
  fireEvent.click(secondaryAction("Download"));
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).queryByTestId("preview-download-error")).toBeNull();
  // The download from the preview fails: the dialog shows why.
  fireEvent.click(within(dialog).getByRole("button", { name: "Download from preview" }));
  expect((await within(dialog).findByTestId("preview-download-error")).textContent).toBe("The file is not available.");
  expect(api.getProjectVersionBlob).toHaveBeenCalledTimes(2);
});
it("starts one download when the preview asks two times before the first one completes", async () => {
  vi.mocked(api.getProjectVersionText).mockResolvedValue("Original content");
  vi.mocked(api.getProjectVersionBlob).mockReturnValue(new Promise(() => undefined));
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  const dialog = await screen.findByRole("dialog");
  const button = within(dialog).getByRole("button", { name: "Download from preview" });
  fireEvent.click(button);
  await waitFor(() => expect(api.getProjectVersionBlob).toHaveBeenCalledTimes(1));
  fireEvent.click(button);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(api.getProjectVersionBlob).toHaveBeenCalledTimes(1);
});
it("explains the limit when a CSV stream exceeds it although the recorded size is small", async () => {
  setLibrary([csvFile(64)]);
  vi.mocked(api.getProjectVersionText).mockRejectedValue(new ArtifactPreviewTooLargeError());
  await open(project, true, "Data.csv");
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  const dialog = await screen.findByRole("dialog");
  await within(dialog).findByText(TEXT_PREVIEW_TOO_LARGE_MESSAGE, { exact: false });
  expect(api.getProjectVersionText).toHaveBeenCalledTimes(1);
});
it("shows the server message when the preview of a version fails", async () => {
  vi.mocked(api.getProjectVersionText).mockRejectedValue(new Error("The file is not available."));
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  await within(await screen.findByRole("dialog")).findByText("The file is not available.", { exact: false });
});
it("stops the text download when the preview closes before it completes", async () => {
  let signal: AbortSignal | undefined;
  vi.mocked(api.getProjectVersionText).mockImplementation((_p, _f, _v, _max, given) => {
    signal = given;
    return new Promise(() => undefined);
  });
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  const dialog = await screen.findByRole("dialog");
  expect(signal?.aborted).toBe(false);
  fireEvent.click(within(dialog).getByRole("button", { name: "Close preview" }));
  expect(signal?.aborted).toBe(true);
});
it("loads an image version as a whole, with no text limit", async () => {
  setLibrary([{ ...published, name: "Chart.png",
    version: { ...published.version, mimeType: "image/png", fileSizeBytes: TEXT_PREVIEW_MAX_BYTES * 4 } }]);
  const blob = new Blob(["PNG"], { type: "image/png" });
  vi.mocked(api.getProjectVersionBlob).mockResolvedValue(blob);
  const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:image");
  const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  onTestFinished(() => {
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
  });
  await open(project, true, "Chart.png");
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  const dialog = await screen.findByRole("dialog");
  await within(dialog).findByText("blob:image", { exact: false });
  expect(api.getProjectVersionText).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Close preview" }));
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:image");
});
it("previews a DOCX or XLSX version through the Office source, and loads no content itself", async () => {
  for (const mimeType of [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ]) {
    // The Office preview has its own size limit on the backend; the text limit does not apply.
    setLibrary([{ ...published, version: { ...published.version, mimeType, fileSizeBytes: TEXT_PREVIEW_MAX_BYTES * 4 } }]);
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.getAttribute("data-office-key")).toBe("project-version:v1");
    expect(api.projectVersionOfficePreviewSource).toHaveBeenLastCalledWith("p", "f", "v1");
    expect(api.getProjectVersionText).not.toHaveBeenCalled();
    expect(api.getProjectVersionBlob).not.toHaveBeenCalled();
    expect(dialog.textContent).not.toContain(TEXT_PREVIEW_TOO_LARGE_MESSAGE);
    cleanup();
    client.clear();
  }
});
it("leaves PPTX files download-only", async () => {
  setLibrary([{ ...published, version: { ...published.version,
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" } }]);
  await open();
  expect(screen.queryByRole("button", { name: "Preview" })).toBeNull();
  expect(secondaryAction("Download")).toBeTruthy();
});
it("saves updates as drafts with the version selected when the form was filled", async () => {
  await open();
  fireEvent.click(screen.getByText("Add a file or draft"));
  fireEvent.change(screen.getByLabelText("Source file"), {
    target: { value: "a" },
  });
  const targetSelect = screen.getByLabelText("New file or update") as HTMLSelectElement;
  await waitFor(() => expect(targetSelect.options).toHaveLength(2));
  fireEvent.change(targetSelect, {
    target: { value: "f" },
  });
  await waitFor(() =>
    expect(client.getQueryState(queryKeys.projects.librarySelection("p", ["f"]))?.status).toBe("success"),
  );
  setLibrary([
      {
        ...published,
        version: { ...published.version, versionId: "v2", versionNumber: 2 },
      },
    ]);
  await client.invalidateQueries({ queryKey: ["projects"] });
  expect(
    await screen.findByText(/The target changed since you selected it/),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
  await waitFor(() =>
    expect(api.saveProjectFile).toHaveBeenCalledWith("p", {
      artifactId: "a",
      name: "Brief.txt",
      folderId: null,
      kind: "draft",
      targetFileId: "f",
      baseVersionId: "v1",
    }),
  );
});
it("requires confirmation for Trash and a destination choice for restore", async () => {
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Move to Trash" }));
  expect(api.trashProjectFile).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Confirm removal" }));
  await waitFor(() =>
    expect(api.trashProjectFile).toHaveBeenCalledWith("p", "f"),
  );
  setLibrary([{ ...published, folderId: "deleted", trashedAt: time }]);
  await client.invalidateQueries({ queryKey: ["projects"] });
  fireEvent.click(screen.getByRole("button", { name: "Trash" }));
  fireEvent.click(await screen.findByRole("button", { name: "Restore file" }));
  const form = screen.getByRole("form", { name: /File location for/ });
  await within(form).findByText("Missing folder. Choose a destination.");
  expect(
    screen
      .getByRole("button", { name: "Confirm restore" })
      .hasAttribute("disabled"),
  ).toBe(true);
  fireEvent.click(within(form).getByRole("button", { name: "Choose Files" }));
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Confirm restore" }).hasAttribute("disabled"),
    ).toBe(false),
  );
  fireEvent.click(screen.getByRole("button", { name: "Confirm restore" }));
  await waitFor(() =>
    expect(api.changeProjectFileLocation).toHaveBeenCalledWith(
      "p",
      "f",
      { name: "Brief.txt", folderId: null },
      "restore",
    ),
  );
});
it.each([published, draft])("confirms permanent deletion of a trashed $kind and refreshes Trash", async (file) => {
  setLibrary([publishedFile("live", "Brief.txt"), { ...file, trashedAt: time }], [research]);
  vi.mocked(api.permanentlyDeleteProjectFile).mockImplementation(async () => {
    setLibrary(library.files.filter(entry => entry.fileId !== file.fileId));
  });
  await open();
  expect(screen.queryByRole("button", { name: "Delete permanently" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Trash" }));
  const action = await screen.findByRole("button", { name: "Delete permanently" });
  fireEvent.click(action);
  const dialog = screen.getByRole("dialog", { name: `Delete permanently ${file.name}` });
  expect(within(dialog).getByText(/all its versions/)).toBeTruthy();
  expect(Boolean(within(dialog).queryByText("Drafts that update this file become separate drafts.")))
    .toBe(file.kind === "published");
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(api.permanentlyDeleteProjectFile).not.toHaveBeenCalled();
  fireEvent.click(action);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete permanently" }));
  await screen.findByText("Trash is empty.");
  expect(api.permanentlyDeleteProjectFile).toHaveBeenCalledWith("p", file.fileId);
  expect(api.trashProjectFile).not.toHaveBeenCalled();
});
it.each(["viewer", "archived"])("disables permanent deletion for a %s project view", async (mode) => {
  setLibrary([published, { ...draft, trashedAt: time }], [research]);
  await open({ ...project, archivedAt: mode === "archived" ? time : null }, mode !== "viewer");
  fireEvent.click(screen.getByRole("button", { name: "Trash" }));
  const action = await screen.findByRole("button", { name: "Delete permanently" });
  expect(action.hasAttribute("disabled")).toBe(true);
});
it.each([
  { case: "a live parent", deleted: "notes", nearest: "Research", folderId: "folder" },
  { case: "the Files root", deleted: "folder", nearest: "Files", folderId: null },
])("offers the nearest live folder for a deleted restore destination under $case", async ({ deleted, nearest, folderId }) => {
  const notes: ProjectFolder = { folderId: "notes", parentId: "folder", name: "Notes", deletedAt: null };
  const folders = [research, notes].map((folder) =>
    folder.folderId === deleted ? { ...folder, deletedAt: time } : folder,
  );
  setLibrary([{ ...published, folderId: null }], folders);
  await open();
  setLibrary([{ ...published, folderId: deleted, trashedAt: time }], folders);
  await client.invalidateQueries({ queryKey: ["projects"] });
  fireEvent.click(screen.getByRole("button", { name: "Trash" }));
  fireEvent.click(await screen.findByRole("button", { name: "Restore file" }));
  const form = screen.getByRole("form", { name: /File location for/ });
  const choose = await within(form).findByRole("button", {
    name: `Choose nearest folder: ${nearest}`,
  });
  const confirm = () => screen.getByRole("button", { name: "Confirm restore" });
  expect(confirm().hasAttribute("disabled")).toBe(true);
  fireEvent.click(choose);
  await waitFor(() => expect(confirm().hasAttribute("disabled")).toBe(false));
  expect(within(form).queryByRole("button", { name: /Choose nearest folder/ })).toBeNull();
  fireEvent.click(confirm());
  await waitFor(() =>
    expect(api.changeProjectFileLocation).toHaveBeenCalledWith(
      "p",
      "f",
      { name: "Brief.txt", folderId },
      "restore",
    ),
  );
});
it("owns one named file task and returns focus before a different row task opens", async () => {
  setLibrary([published, { ...published, fileId: "other", name: "Other.txt" }]);
  await open();
  const remove = within(screen.getByText("Other.txt").closest("li")!).getByRole("button", { name: "Move to Trash" });
  remove.focus();
  fireEvent.click(remove);
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(screen.getByRole("dialog", { name: "Move to Trash Other.txt" })).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(document.activeElement).toBe(remove));
  const edit = secondaryAction("Rename or move");
  edit.focus();
  fireEvent.click(edit);
  expect(screen.getByRole("dialog", { name: "Rename or move Brief.txt" })).toBeTruthy();
  expect(screen.queryByRole("group", { name: "Confirm file removal" })).toBeNull();
  expect(document.activeElement).toBe(within(screen.getByRole("dialog")).getByLabelText("File name"));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(document.activeElement).toBe(edit));
  const history = secondaryAction("History", "Other.txt");
  history.focus();
  fireEvent.click(history);
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "History of Other.txt" }));
  fireEvent.click(screen.getByRole("button", { name: "Close history" }));
  await waitFor(() => expect(document.activeElement).toBe(history));
});

it("keeps a pending edit open and retains its name after a failed save", async () => {
  let fail!: (error: Error) => void;
  vi.mocked(api.changeProjectFileLocation).mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
  await open();
  fireEvent.click(secondaryAction("Rename or move"));
  fireEvent.change(within(screen.getByRole("dialog")).getByLabelText("File name"), { target: { value: "Revised brief.txt" } });
  fireEvent.click(screen.getByRole("button", { name: "Save location" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true));
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.getByRole("dialog", { name: "Rename or move Brief.txt" })).toBeTruthy();
  await act(async () => fail(new Error("Active work prevents this change. Your draft is kept.")));
  expect((await within(screen.getByRole("dialog")).findByRole("alert")).textContent).toContain("Active work prevents this change");
  expect((within(screen.getByRole("dialog")).getByLabelText("File name") as HTMLInputElement).value).toBe("Revised brief.txt");
  expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(false);
});

it("returns focus to the file list after the selected row is removed", async () => {
  vi.mocked(api.trashProjectFile).mockImplementation(async () => { setLibrary([]); });
  await open();
  const remove = screen.getByRole("button", { name: "Move to Trash" });
  remove.focus();
  fireEvent.click(remove);
  fireEvent.click(screen.getByRole("button", { name: "Confirm removal" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Project files" })));
});

it("keeps archived project files readable while disabling mutations", async () => {
  await open({ ...project, archivedAt: time });
  expect(
    screen.getByRole("button", { name: "Preview" }).hasAttribute("disabled"),
  ).toBe(false);
  expect(
    screen
      .getByRole("button", { name: "Move to Trash" })
      .hasAttribute("disabled"),
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Drafts" }));
  expect(
    (await screen.findByRole("button", { name: "Promote draft" }))
      .hasAttribute("disabled"),
  ).toBe(true);
});
it("restores history as a new version using the latest displayed version as a guard", async () => {
  const current = {
    ...published,
    version: { ...published.version, versionId: "v2", versionNumber: 2 },
  };
  setLibrary([current]);
  vi.mocked(api.getProjectFileHistory).mockResolvedValue({
    versions: [current.version, published.version],
    nextCursor: null,
  });
  await open();
  fireEvent.click(secondaryAction("History"));
  fireEvent.click(
    await screen.findByRole("button", { name: "Restore as new version" }),
  );
  await waitFor(() =>
    expect(api.restoreProjectFileVersion).toHaveBeenCalledWith(
      "p",
      "f",
      "v1",
      "v2",
    ),
  );
});

it("loads older versions on request and restores a version from a later page", async () => {
  const current = {
    ...published,
    version: { ...published.version, versionId: "v2", versionNumber: 2 },
  };
  setLibrary([current]);
  vi.mocked(api.getProjectFileHistory).mockImplementation(async (_project, _file, cursor) => cursor === "2"
    ? { versions: [published.version], nextCursor: null }
    : { versions: [current.version], nextCursor: "2" });
  await open();
  fireEvent.click(secondaryAction("History"));
  await screen.findByText("Showing the newest 1 versions.");
  expect(screen.queryByRole("button", { name: "Restore as new version" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Load older versions" }));
  fireEvent.click(await screen.findByRole("button", { name: "Restore as new version" }));
  expect(api.getProjectFileHistory).toHaveBeenLastCalledWith("p", "f", "2");
  expect(screen.queryByRole("button", { name: "Load older versions" })).toBeNull();
  await waitFor(() =>
    expect(api.restoreProjectFileVersion).toHaveBeenCalledWith("p", "f", "v1", "v2"),
  );
});

const publishedFile = (fileId: string, name: string, folderId: string | null = null, updatedAt = time): ProjectFile => ({
  ...published,
  fileId,
  name,
  folderId,
  updatedAt,
  version: { ...published.version, fileId, versionId: `${fileId}-v1` },
});
it("loads files one page at a time and resets pages when the sort changes", async () => {
  library.pageSize = 1;
  setLibrary([
    published,
    publishedFile("g", "Agenda.txt", null, "2026-09-13T00:00:00Z"),
  ]);
  await open();
  expect(screen.queryByText("Agenda.txt")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "More files" }));
  await screen.findByText("Agenda.txt");
  expect(screen.queryByRole("button", { name: "More files" })).toBeNull();
  expect(api.listProjectLibraryFiles).toHaveBeenLastCalledWith(
    "p",
    { section: "published", sort: "updated", cursor: "1" },
    expect.anything(),
  );
  fireEvent.change(screen.getByLabelText("Sort project files"), { target: { value: "name" } });
  await waitFor(() => expect(api.listProjectLibraryFiles).toHaveBeenLastCalledWith(
    "p",
    { section: "published", sort: "name", cursor: undefined },
    expect.anything(),
  ));
  await waitFor(() => expect(screen.queryByText("Brief.txt")).toBeNull());
  expect(screen.getByText("Agenda.txt")).toBeTruthy();
  expect(screen.getByRole("button", { name: "More files" })).toBeTruthy();
});
it("shows each file once when a later page repeats a row", async () => {
  vi.mocked(api.listProjectLibraryFiles)
    .mockResolvedValueOnce({ items: [row(published)], nextCursor: "next" })
    .mockResolvedValueOnce({ items: [row(published), row(publishedFile("g", "Agenda.txt"))], nextCursor: null });
  await open();
  fireEvent.click(screen.getByRole("button", { name: "More files" }));
  await screen.findByText("Agenda.txt");
  expect(screen.getAllByText("Brief.txt")).toHaveLength(1);
});
it("offers a reload from the first page when a later page reports a changed list", async () => {
  vi.mocked(api.listProjectLibraryFiles)
    .mockResolvedValueOnce({ items: [row(published)], nextCursor: "next" })
    .mockResolvedValueOnce({ items: [row(publishedFile("g", "Agenda.txt"))], nextCursor: null, listChanged: true })
    .mockResolvedValueOnce({ items: [row(publishedFile("h", "Minutes.txt")), row(published)], nextCursor: "next" });
  await open();
  expect(screen.queryByText("Files changed while you scrolled. Reload the list.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "More files" }));
  await screen.findByText("Files changed while you scrolled. Reload the list.");
  fireEvent.click(screen.getByRole("button", { name: "Reload list" }));
  await screen.findByText("Minutes.txt");
  expect(api.listProjectLibraryFiles).toHaveBeenCalledTimes(3);
  expect(api.listProjectLibraryFiles).toHaveBeenLastCalledWith(
    "p",
    { section: "published", sort: "updated", cursor: undefined },
    expect.anything(),
  );
  expect(screen.queryByText("Agenda.txt")).toBeNull();
  expect(screen.queryByText("Files changed while you scrolled. Reload the list.")).toBeNull();
});
it("navigates folders with detail breadcrumbs and pages child folders", async () => {
  const notes: ProjectFolder = { folderId: "notes", parentId: "folder", name: "Notes", deletedAt: null };
  const archive: ProjectFolder = { folderId: "archive", parentId: "folder", name: "Archive", deletedAt: null };
  library.pageSize = 1;
  setLibrary([published, publishedFile("n", "Minutes.txt", "notes")], [research, archive, notes]);
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "Research /" }));
  const nav = screen.getByRole("navigation", { name: "Project folders" });
  await within(nav).findByText("/ Research");
  expect(screen.queryByText("Brief.txt")).toBeNull();
  await screen.findByRole("button", { name: "Archive /" });
  expect(screen.queryByRole("button", { name: "Notes /" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "More folders" }));
  fireEvent.click(await screen.findByRole("button", { name: "Notes /" }));
  await screen.findByText("Minutes.txt");
  expect(api.getProjectFolder).toHaveBeenCalledWith("p", "notes", expect.anything());
  await within(nav).findByText("/ Notes");
  fireEvent.click(within(nav).getByRole("button", { name: "Research" }));
  await within(nav).findByText("/ Research");
  fireEvent.click(within(nav).getByRole("button", { name: "Up one folder" }));
  await screen.findByText("Brief.txt");
});
it("searches file names across folders after a pause in typing", async () => {
  setLibrary([published, publishedFile("n", "Minutes.txt", "folder")], [research]);
  await open();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const search = screen.getByLabelText("Search project file names");
  fireEvent.change(search, { target: { value: "m" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  fireEvent.change(search, { target: { value: "min" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(299); });
  expect(api.listProjectLibraryFiles).not.toHaveBeenCalledWith(
    "p", expect.objectContaining({ q: "m" }), expect.anything(),
  );
  expect(api.listProjectLibraryFiles).not.toHaveBeenCalledWith(
    "p", expect.objectContaining({ q: "min" }), expect.anything(),
  );
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(api.listProjectLibraryFiles).toHaveBeenCalledWith(
    "p", expect.objectContaining({ q: "min", folderId: undefined }), expect.anything(),
  );
  // Flush the query notification before restoring native timers.
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  vi.useRealTimers();
  await screen.findByText("Minutes.txt");
  expect(screen.queryByText("Brief.txt")).toBeNull();
  expect(screen.queryByRole("button", { name: "Research /" })).toBeNull();
  expect(api.listProjectLibraryFiles).toHaveBeenCalledWith(
    "p",
    expect.objectContaining({ q: "min", folderId: undefined }),
    expect.anything(),
  );
  expect(api.listProjectLibraryFiles).not.toHaveBeenCalledWith(
    "p",
    expect.objectContaining({ q: "m" }),
    expect.anything(),
  );
});
it("offers a way out when the open folder is removed", async () => {
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "Research /" }));
  await screen.findByText("/ Research");
  setLibrary([published, draft], [{ ...research, deletedAt: time }]);
  await client.invalidateQueries({ queryKey: ["projects"] });
  fireEvent.click(await screen.findByRole("button", { name: "Go to nearest folder" }));
  await screen.findByText("Brief.txt");
});
it("labels a draft target from the row even when the target is not loaded", async () => {
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Drafts" }));
  await screen.findByText("Proposal.txt");
  expect(screen.getByText("Updates Brief.txt")).toBeTruthy();
  setLibrary([draft, { ...published, trashedAt: time }], [research]);
  await client.invalidateQueries({ queryKey: ["projects"] });
  await screen.findByText("Updates Brief.txt (no longer published)");
});
it("moves a file to a folder found by browsing or by searching all folders", async () => {
  const notes: ProjectFolder = { folderId: "notes", parentId: "folder", name: "Notes", deletedAt: null };
  setLibrary([published], [research, notes]);
  await open();
  fireEvent.click(secondaryAction("Rename or move"));
  const form = screen.getByRole("form", { name: /File location for/ });
  fireEvent.click(await within(form).findByRole("button", { name: "Open Research" }));
  fireEvent.click(await within(form).findByRole("button", { name: "Choose Notes" }));
  await within(form).findByText("Files / Research / Notes");
  fireEvent.click(screen.getByRole("button", { name: "Save location" }));
  await waitFor(() => expect(api.changeProjectFileLocation).toHaveBeenCalledWith(
    "p", "f", { name: "Brief.txt", folderId: "notes" }, "location",
  ));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(secondaryAction("Rename or move"));
  const next = screen.getByRole("form", { name: /File location for/ });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const search = within(next).getByLabelText("Destination folder search");
  fireEvent.change(search, { target: { value: "n" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  fireEvent.change(search, { target: { value: "not" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(299); });
  expect(api.listProjectFolders).not.toHaveBeenCalledWith(
    "p", expect.objectContaining({ q: "n" }), expect.anything(),
  );
  expect(api.listProjectFolders).not.toHaveBeenCalledWith(
    "p", expect.objectContaining({ q: "not" }), expect.anything(),
  );
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(api.listProjectFolders).toHaveBeenCalledWith("p", { q: "not", cursor: undefined }, expect.anything());
  // Flush the query notification before restoring native timers.
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  vi.useRealTimers();
  fireEvent.click(await within(next).findByRole("button", { name: "Choose Files / Research / Notes" }));
  expect(api.listProjectFolders).toHaveBeenCalledWith("p", { q: "not", cursor: undefined }, expect.anything());
  expect(api.listProjectFolders).not.toHaveBeenCalledWith("p", expect.objectContaining({ q: "n" }), expect.anything());
  fireEvent.change(within(next).getByLabelText("File name"), { target: { value: "Brief notes.txt" } });
  fireEvent.click(screen.getByRole("button", { name: "Save location" }));
  await waitFor(() => expect(api.changeProjectFileLocation).toHaveBeenLastCalledWith(
    "p", "f", { name: "Brief notes.txt", folderId: "notes" }, "location",
  ));
});
it("finds update targets through the bounded picker search", async () => {
  library.pageSize = 1;
  setLibrary([published, publishedFile("g", "Agenda.txt")]);
  await open();
  fireEvent.click(screen.getByText("Add a file or draft"));
  const target = screen.getByLabelText("New file or update") as HTMLSelectElement;
  await waitFor(() => expect(target.options).toHaveLength(2));
  fireEvent.click(screen.getByRole("button", { name: "More results" }));
  await waitFor(() => expect(target.options).toHaveLength(3));
  fireEvent.change(screen.getByLabelText("Search published files to update"), { target: { value: "agen" } });
  await waitFor(() => expect(api.listProjectFilePicker).toHaveBeenCalledWith(
    "p", { q: "agen", kind: "published", cursor: undefined }, expect.anything(),
  ));
  fireEvent.change(target, { target: { value: "g" } });
  expect((screen.getByLabelText("File name") as HTMLInputElement).value).toBe("Agenda.txt");
  fireEvent.change(screen.getByLabelText("Source file"), { target: { value: "a" } });
  await waitFor(() =>
    expect(client.getQueryState(queryKeys.projects.librarySelection("p", ["g"]))?.status).toBe("success"),
  );
  expect(screen.getByRole("button", { name: "Save draft" }).hasAttribute("disabled")).toBe(false);
  setLibrary([published, { ...publishedFile("g", "Agenda.txt"), trashedAt: time }]);
  await client.invalidateQueries({ queryKey: ["projects"] });
  await screen.findByText(/The target file is no longer published/);
  expect(screen.getByRole("button", { name: "Save draft" }).hasAttribute("disabled")).toBe(true);
});
