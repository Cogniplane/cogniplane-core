// @vitest-environment jsdom
import type { DatasetRecord, ReportTasks } from "@cogniplane/shared-types";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { CreateWork, Maintenance, SourceGrants } from "./work-controls";

const api = vi.hoisted(() => ({
  grantCandidates: vi.fn(), getDatasetDetail: vi.fn(), deleteDatasetGrant: vi.fn(), upsertDatasetGrant: vi.fn(),
  createDataset: vi.fn(), createCsvApplication: vi.fn(), updateMaintenance: vi.fn(), listAdminUsers: vi.fn()
}));
const push = vi.hoisted(() => vi.fn());
vi.mock("../../lib/applications-api", () => api);
vi.mock("../../lib/admin-api", () => api);
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

const dataset = { datasetId: "finance", name: "Finance" } as DatasetRecord;
const refresh = vi.fn(async () => {});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("creates a restricted dataset and pins the schedule and source in its application", async () => {
  render(<><CreateWork refresh={refresh} /><CreateWork dataset={dataset} refresh={refresh} /></>);
  fireEvent.click(screen.getByText("New CSV dataset"));
  fireEvent.change(await screen.findByLabelText("Dataset name"), { target: { value: " Finance " } });
  api.createDataset.mockRejectedValueOnce(new Error("Name in use"));
  fireEvent.click(screen.getByText("Create restricted dataset"));
  expect(await screen.findByText("Name in use")).toBeTruthy();
  fireEvent.click(screen.getByText("Create restricted dataset"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(api.createDataset).toHaveBeenCalledWith({
    name: "Finance", sourceKind: "csv_upload", sensitivity: "restricted", maxFreshnessSeconds: 86400
  });
  fireEvent.click(screen.getByText("Create application"));
  fireEvent.change(await screen.findByLabelText("Application name"), { target: { value: "Revenue" } });
  fireEvent.change(screen.getByLabelText(/^Short identifier/), { target: { value: "revenue" } });
  fireEvent.click(screen.getByLabelText(/every Monday/));
  api.createCsvApplication.mockResolvedValueOnce({ applicationId: "weekly/report" });
  fireEvent.click(screen.getByText("Continue to draft"));
  await waitFor(() => expect(push).toHaveBeenCalledWith("/applications/weekly%2Freport"));
  expect(api.createCsvApplication).toHaveBeenCalledWith({
    name: "Revenue", slug: "revenue", builderDatasetId: "finance", scheduleCron: "0 9 * * 1"
  });
  expect(refresh).toHaveBeenCalledTimes(2);
});

test("removing Builder also clears submission and leaves independent CSV grants intact", async () => {
  api.grantCandidates.mockResolvedValue([{ userId: "u", name: "User" }, { userId: "new", name: "New" }]);
  api.getDatasetDetail.mockResolvedValue({ grants: [{ userId: "u", role: "reader", canBuild: true }] });
  render(<SourceGrants dataset={dataset} refresh={refresh} />);
  const open = async () => {
    fireEvent.click(screen.getByText("Manage access"));
    const member = await screen.findByLabelText(/^Member/);
    fireEvent.change(member, { target: { value: "new" } });
    expect(screen.queryByText("Remove grant")).toBeNull();
    fireEvent.change(member, { target: { value: "u" } });
  };
  await open();
  for (const label of [/Submit own/, /Data owner/, /Apply current/, /Upload new/, /Review calculations/, /Builder ·/])
    fireEvent.click(screen.getByLabelText(label));
  expect((screen.getByLabelText(/Submit own/) as HTMLInputElement).checked).toBe(false);
  fireEvent.click(screen.getByText("Save access"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(api.upsertDatasetGrant).toHaveBeenCalledWith("finance", {
    userId: "u", role: "data_owner", allowPresets: true, canBuild: false, canSubmit: false, canUpload: true, canReview: true
  });
  await open();
  fireEvent.click(screen.getByText("Remove grant"));
  await waitFor(() => expect(api.deleteDatasetGrant).toHaveBeenCalledWith("finance", "u"));
});

test("a failed permission read cannot replace a source grant", async () => {
  api.grantCandidates.mockRejectedValueOnce(new Error());
  render(<SourceGrants dataset={dataset} refresh={refresh} />);
  fireEvent.click(screen.getByText("Manage access"));
  expect(await screen.findByText(/Could not load access/)).toBeTruthy();
  expect(screen.queryByText("Save access")).toBeNull();
});

test("offers maintenance only to another active account using the current responsibility version", async () => {
  const app = {
    applicationId: "r", name: "Revenue", maintainerUserId: "old", responsibilityVersion: 7,
    access: { resource: { tenantId: "t", kind: "application", id: "r" }, decisions: [{ action: "offer", via: "manager" }] }
  } as ReportTasks["assignments"][number];
  api.listAdminUsers.mockResolvedValue([
    { userId: "old", accountStatus: "active" }, { userId: "inactive", accountStatus: "archived" },
    { userId: "new", accountStatus: "active", displayName: "Alex" }
  ]);
  render(<Maintenance app={app} refresh={refresh} />);
  fireEvent.click(screen.getByText("Transfer maintenance"));
  const select = await screen.findByLabelText(/^New maintainer/);
  expect(screen.getAllByRole("option")).toHaveLength(2);
  fireEvent.change(select, { target: { value: "new" } });
  fireEvent.click(screen.getByText("Offer handover"));
  await waitFor(() => expect(api.updateMaintenance).toHaveBeenCalledWith("r", { action: "offer", userId: "new", version: 7 }));
});
