import { afterEach, expect, it, vi } from "vitest";
import { listMicrosoftFiles, listMicrosoftSites, searchMicrosoftFiles } from "./microsoft-file-api";

afterEach(() => vi.unstubAllGlobals());

it("encodes the selected SharePoint location and unwraps its files", async () => {
  const folder = {
    itemId: "item", driveId: "drive", parentId: null, siteId: "site", name: "Reports",
    webUrl: null, size: null, mimeType: null, isFolder: true, isFile: false,
    lastModifiedDateTime: null, path: null, source: "sharepoint"
  };
  const request = vi.fn(async () => Response.json({ items: [folder] }));
  vi.stubGlobal("fetch", request);
  await expect(listMicrosoftFiles({ siteId: "a,b", driveId: "drive+1", folderId: "folder/2" })).resolves.toEqual([folder]);
  expect(request).toHaveBeenCalledWith(expect.stringContaining("/files?siteId=a%2Cb&driveId=drive%2B1&folderId=folder%2F2"), expect.anything());
});

it("trims a site search and omits it when blank", async () => {
  const request = vi.fn(async () => Response.json({ sites: [] }));
  vi.stubGlobal("fetch", request);
  await expect(listMicrosoftSites(" R&D ")).resolves.toEqual([]);
  expect(request).toHaveBeenLastCalledWith(expect.stringMatching(/\/sites\?search=R%26D$/), expect.anything());
  await listMicrosoftSites(" ");
  expect(request).toHaveBeenLastCalledWith(expect.stringMatching(/\/sites$/), expect.anything());
});

it("rejects malformed search results", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ results: [{ itemId: "missing-drive" }] })));
  await expect(searchMicrosoftFiles("reports")).rejects.toThrow(/Schema mismatch.*results\.0\.driveId/);
});
