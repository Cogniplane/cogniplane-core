// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { MicrosoftFile } from "../../../sharepoint-overlay-contracts/src/index";
import { useMicrosoftFileSelector } from "../hooks/use-microsoft-file-selector";
import * as api from "../lib/microsoft-file-api";
import { MicrosoftFileSourceBody } from "./microsoft-file-source";

vi.mock("../lib/microsoft-file-api");

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

afterEach(() => {
  cleanup();
  client.clear();
  vi.resetAllMocks();
});

it("searches connected files, imports into the selected session and clears the search on session change", async () => {
  const file: MicrosoftFile = {
    itemId: "item-1", driveId: "drive-1", name: "Budget.xlsx", source: "sharepoint",
    size: 2048, isFile: true, isFolder: false, mimeType: null, webUrl: null,
    siteId: null, parentId: null, path: null, lastModifiedDateTime: null
  };
  vi.mocked(api.getMicrosoftConnectionStatus).mockResolvedValue({
    configured: true, userConnection: {
      microsoftUserId: "account-1", microsoftEmail: null, microsoftDisplayName: "Alex",
      scopes: [], suspended: false, accessTokenExpiresAt: null, refreshTokenExpiresAt: null,
      connectedAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z", lastUsedAt: null
    }
  });
  vi.mocked(api.listMicrosoftSites).mockResolvedValue([]);
  vi.mocked(api.listMicrosoftFiles).mockResolvedValue([]);
  vi.mocked(api.searchMicrosoftFiles).mockResolvedValue([file]);
  vi.mocked(api.importMicrosoftFileToSession).mockResolvedValue({
    artifactId: "artifact-1", sessionId: "session-a", userId: "user-1", artifactType: "upload", sourceArtifactId: null,
    artifactName: file.name, mimeType: "application/octet-stream", storageBackend: "local", storageKey: "key",
    fileSizeBytes: 2048, checksumSha256: "hash", status: "ready", createdByType: "user", createdByRef: null,
    detail: {}, createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z"
  });
  const onImportedArtifact = vi.fn();
  const onRefreshArtifacts = vi.fn(async () => {});
  const onError = vi.fn();
  function Picker({ session }: { session: string }) {
    const selector = useMicrosoftFileSelector({ selectedSessionId: session, onImportedArtifact, onRefreshArtifacts, onError });
    return <MicrosoftFileSourceBody {...selector} selectedSessionId={session} />;
  }

  const { rerender } = render(<Picker session="session-a" />, {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  });
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: " Budget " } });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(await screen.findByText("Budget.xlsx")).toBeTruthy();
  expect(api.searchMicrosoftFiles).toHaveBeenCalledWith("Budget");
  fireEvent.click(screen.getByRole("button", { name: "Add to session" }));
  await waitFor(() => expect(onImportedArtifact).toHaveBeenCalledWith("artifact-1"));
  expect(api.importMicrosoftFileToSession).toHaveBeenCalledWith({
    sessionId: "session-a", driveId: "drive-1", itemId: "item-1", artifactName: "Budget.xlsx"
  });
  expect(onRefreshArtifacts).toHaveBeenCalledOnce();

  rerender(<Picker session="session-b" />);
  expect(screen.getByText("Search your Microsoft documents")).toBeTruthy();
  expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
});
