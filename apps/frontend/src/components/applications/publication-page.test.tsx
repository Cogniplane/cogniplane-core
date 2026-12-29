// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError } from "../../lib/api-client";
import { PublicationPage } from "./publication-page";

vi.mock("../../lib/auth-context", () => ({ useAuth: () => ({ user: { userId: "u", tenantId: "t" } }) }));
function openReview() {
  const client = new QueryClient();
  const page = (id: string) => (
    <QueryClientProvider client={client}>
      <PublicationPage applicationId={id} />
    </QueryClientProvider>
  );
  const view = render(page("app"));
  return (id: string) => view.rerender(page(id));
}
const api = vi.hoisted(() => ({
  getPublication: vi.fn(),
  closePublicationAudience: vi.fn(),
  changeReportLifecycle: vi.fn(),
  submitPublication: vi.fn(),
  decidePublication: vi.fn()
}));
vi.mock("../../lib/applications-api", () => api);
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const sarah = { userId: "s", name: "Sarah" };
const priya = { userId: "p", name: "Priya" };
const at = "2026-12-07T09:00:00.000Z";
const candidate = {
  releaseId: "r",
  releaseVersion: 1,
  revisionHash: "a".repeat(64),
  candidateHash: "b".repeat(64),
  columns: [{ name: "booked", type: "number" }],
  metric: "Booked only",
  sql: "SELECT ...",
  sourceName: "Finance",
  schedule: "0 9 * * 1",
  maxAgeSeconds: 86400,
  timezone: "UTC",
  sourceClassification: "restricted",
  mandateVersion: 1,
  evidence: [
    {
      testCaseId: "fixture",
      name: "Booked total",
      referenceTime: at,
      testedAt: at,
      timezone: "UTC",
      row: { booked: 120000 }
    }
  ]
};
const current = {
  candidate,
  labels: ["CAD"],
  title: "Weekly revenue",
  classification: "internal",
  definition: "Booked only",
  readers: [sarah],
  submittedBy: priya,
  submittedAt: at,
  revision: 2,
  contractId: "c",
  policy: "independent"
};
const review = {
  name: "Revenue",
  applicationId: "app",
  current,
  candidate,
  decisions: [],
  members: [],
  teams: [],
  canSubmit: false,
  status: "calculation"
};

const continuing = {
  ...review,
  current: { ...current, team: { teamId: "sales", name: "Sales", mode: "subteams", rosterHash: "a".repeat(64) } },
  approvedRevision: 2,
  liveReaders: [priya],
  activeTeamReaderIds: ["p"],
  status: "ready",
  audienceClosure: { contractId: "c", closedAt: null, version: "d".repeat(64) }
};

test("fresh access restores both owner drafts but requires new confirmation", async () => {
  const currentReview = { ...continuing, lifecycle: { state: "active", version: "a".repeat(64) } };
  api.getPublication.mockResolvedValue(currentReview);
  openReview();
  fireEvent.click(await screen.findByText("Pause delivery"));
  fireEvent.change(screen.getByLabelText("Reason for this change"), { target: { value: "Check totals" } });
  fireEvent.click(screen.getByLabelText(/I understand the effect/));
  fireEvent.click(screen.getByText("Close to new readers"));
  fireEvent.change(screen.getByLabelText("Reason for closing"), { target: { value: "Membership freeze" } });
  api.getPublication.mockResolvedValue({ ...currentReview, members: [sarah] });
  fireEvent.click(screen.getByLabelText(/I checked who/));
  fireEvent(window, new Event("pagehide"));
  expect(screen.queryByDisplayValue("Check totals")).toBeNull();
  fireEvent(window, new Event("pageshow"));
  await screen.findByDisplayValue("Check totals");
  expect(screen.getByDisplayValue("Membership freeze")).toBeTruthy();
  for (const label of [/I understand the effect/, /I checked who/])
    expect((screen.getByLabelText(label) as HTMLInputElement).checked).toBe(false);
  api.getPublication.mockResolvedValue({ ...currentReview, lifecycle: { state: "active", version: "b".repeat(64) } });
  fireEvent(window, new Event("pagehide"));
  fireEvent(window, new Event("pageshow"));
  await screen.findByText("Pause delivery");
  expect(screen.queryByDisplayValue("Membership freeze")).toBeNull();
  expect(screen.queryByDisplayValue("Check totals")).toBeNull();
});

test.each(["step_up_cancelled", "strong_step_up_required"])("a verification refusal retains the draft after focus changes · %s", async (code) => {
  const review = { ...continuing, lifecycle: { state: "active", version: "e".repeat(64) } };
  api.getPublication.mockResolvedValue(review);
  let reject!: (error: Error) => void;
  api.changeReportLifecycle.mockReturnValue(new Promise((_, fail) => { reject = fail; }));
  openReview();
  fireEvent.click(await screen.findByText("Pause delivery"));
  fireEvent.change(screen.getByLabelText("Reason for this change"), { target: { value: "Verify totals" } });
  fireEvent.click(screen.getByLabelText(/I understand the effect/));
  fireEvent.click(screen.getByRole("button", { name: "Pause delivery" }));
  fireEvent(window, new Event("pagehide"));
  fireEvent(window, new Event("pageshow"));
  await screen.findByDisplayValue("Verify totals");
  expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
  reject(new ApiError({ status: 403, code, method: "POST", path: "/lifecycle", message: "Verification required" }));
  await screen.findByText(/Verification cancelled|Verify with an authenticator/);
  expect(screen.getByDisplayValue("Verify totals")).toBeTruthy();
  expect((screen.getByLabelText(/I understand the effect/) as HTMLInputElement).checked).toBe(false);
});

test("a temporary access check failure hides evidence until the draft can be revalidated", async () => {
  const data = { ...review, canDecide: "calculation" };
  api.getPublication.mockResolvedValueOnce(data).mockRejectedValueOnce(
    new ApiError({status: 503, method: "GET", path: "/publication", message: "Busy"})
  ).mockResolvedValue(data);
  openReview();
  fireEvent.change(await screen.findByLabelText("Decision reason"), { target: { value: "Reviewed totals" } });
  fireEvent(window, new Event("pagehide"));
  fireEvent(window, new Event("pageshow"));
  await screen.findByText(/Could not check this review/);
  fireEvent.click(await screen.findByText("Try again"));
  await screen.findByDisplayValue("Reviewed totals");
});

test("a lost replacement selection explains the change without discarding the reason", async () => {
  const lifecycle = { state: "active", version: "a".repeat(64), targets: [{ contractId: "b", applicationId: "next", title: "Next" }] };
  api.getPublication.mockResolvedValueOnce({ ...continuing, lifecycle })
    .mockResolvedValue({ ...continuing, lifecycle: { ...lifecycle, targets: [] } });
  openReview();
  fireEvent.click(await screen.findByText("Replace report"));
  fireEvent.change(screen.getByLabelText(/Successor on this dataset/), { target: { value: "b" } });
  fireEvent.change(screen.getByLabelText("Reason for this change"), { target: { value: "Revised terms" } });
  fireEvent(window, new Event("pagehide"));
  fireEvent(window, new Event("pageshow"));
  await screen.findByText(/No eligible replacement remains/);
  expect(screen.getByDisplayValue("Revised terms")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Replace report" }) as HTMLButtonElement).disabled).toBe(true);
});

test("a blocked resume explains the problem before verification", async () => {
  api.getPublication.mockResolvedValue({
    ...continuing, lifecycle: { state: "paused", version: "a".repeat(64), resumeBlocked: "Check the approval." }
  });
  openReview();
  await screen.findByText("Check the approval.");
  expect((screen.getByRole("button", { name: "Resume delivery" }) as HTMLButtonElement).disabled).toBe(true);
  expect(api.changeReportLifecycle).not.toHaveBeenCalled();
});

test("pausing delivery requires confirmation and leaves audience management available", async () => {
  const version = "e".repeat(64);
  api.getPublication
    .mockResolvedValueOnce({ ...continuing, lifecycle: { state: "active", version } })
    .mockResolvedValue({ ...continuing, lifecycle: { state: "paused", version: "a".repeat(64) } });
  openReview();
  fireEvent.click(await screen.findByText("Pause delivery"));
  fireEvent.change(screen.getByLabelText("Reason for this change"), { target: { value: "Check calculation" } });
  fireEvent.click(screen.getByLabelText(/I understand the effect/));
  fireEvent.click(screen.getByRole("button", { name: "Pause delivery" }));
  await screen.findByText(/Delivery paused/);
  expect(screen.getByText("Resume delivery")).toBeTruthy();
  expect(screen.getByText("Close to new readers")).toBeTruthy();
  expect(api.changeReportLifecycle).toHaveBeenCalledWith("app", {
    action: "pause",
    version,
    reason: "Check calculation"
  });
});

test("replacement confirms the selected signed successor and shows the owner audit", async () => {
  const version = "e".repeat(64);
  api.getPublication
    .mockResolvedValueOnce({
      ...continuing,
      lifecycle: {
        state: "active",
        version,
        targets: [{ applicationId: "future", title: "New report", contractId: "other" }]
      }
    })
    .mockResolvedValue({
      ...continuing,
      status: "retired",
      lifecycle: {
        state: "retired",
        version: "f".repeat(64),
        successorId: "future",
        successorTitle: "New report",
        events: [
          {
            actor: "Lea",
            changedAt: at,
            revision: 2,
            action: "replace",
            reason: "Updated terms",
            successorId: "future"
          }
        ]
      }
    });
  openReview();
  fireEvent.click(await screen.findByText("Replace report"));
  fireEvent.change(screen.getByLabelText(/Successor on this dataset/), { target: { value: "other" } });
  fireEvent.change(screen.getByLabelText("Reason for this change"), { target: { value: "Updated terms" } });
  fireEvent.click(screen.getByLabelText(/I understand the effect/));
  fireEvent.click(screen.getByRole("button", { name: "Replace report" }));
  fireEvent.click(await screen.findByText(/Delivery changes/));
  expect(screen.getByText("Updated terms")).toBeTruthy();
  expect(screen.getByText("Replacement · New report").getAttribute("href")).toBe("/applications/future/publication");
  expect(screen.queryByText("Resume delivery")).toBeNull();
  expect(api.changeReportLifecycle).toHaveBeenCalledWith("app", {
    action: "replace",
    version,
    successorId: "future",
    successorContractId: "other",
    reason: "Updated terms"
  });
});

test("the data owner confirms the current readers before closing and sees the saved state", async () => {
  api.getPublication.mockResolvedValueOnce(continuing).mockResolvedValue({
    ...continuing,
    audienceClosure: { contractId: "c", closedAt: at }
  });
  openReview();
  fireEvent.click(await screen.findByText("Close to new readers"));
  expect(screen.getByRole("listitem").textContent).toBe("Priya");
  const submit = screen.getByRole("button", { name: "Close audience" }) as HTMLButtonElement;
  fireEvent.change(screen.getByLabelText("Reason for closing"), { target: { value: "  Team split  " } });
  expect(submit.disabled).toBe(true);
  fireEvent.click(screen.getByLabelText(/I checked who will keep access/));
  fireEvent.click(submit);
  await screen.findByText(/Closed to new readers on/);
  expect(api.closePublicationAudience).toHaveBeenCalledWith("app", {
    contractId: "c",
    version: continuing.audienceClosure.version,
    reason: "Team split"
  });
  expect(screen.queryByText("Close to new readers")).toBeNull();
  expect(screen.queryByText(/Current and future members/)).toBeNull();
});

test("a stale confirmation reloads the approved audience separately from the pending revision", async () => {
  const pending = {
    ...continuing,
    current: { ...current, revision: 3, contractId: "next" },
    previous: continuing.current,
    status: "calculation"
  };
  api.getPublication.mockResolvedValueOnce(pending).mockResolvedValue({
    ...pending,
    liveReaders: [],
    activeTeamReaderIds: [],
    audienceClosure: { ...continuing.audienceClosure, version: "e".repeat(64) }
  });
  api.closePublicationAudience.mockRejectedValue(
    new ApiError({ status: 409, method: "POST", path: "/close-audience", message: "Audience changed" })
  );
  openReview();
  fireEvent.click(await screen.findByText("Close to new readers"));
  expect(screen.getByText(/Closing also ends review of revision 3/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Reason for closing"), { target: { value: "Team split" } });
  fireEvent.click(screen.getByLabelText(/I checked who will keep access/));
  fireEvent.click(screen.getByRole("button", { name: "Close audience" }));
  fireEvent.click(await screen.findByText("Reload current review"));
  fireEvent.click(await screen.findByText("Close to new readers"));
  expect(screen.getByText(/No readers remain/)).toBeTruthy();
  expect((screen.getByLabelText("Reason for closing") as HTMLTextAreaElement).value).toBe("");
  expect((screen.getByLabelText(/I checked who will keep access/) as HTMLInputElement).checked).toBe(false);
});

test.each(["withdrawn", "retired"])("a %s report does not promise future access", async (state) => {
  api.getPublication.mockResolvedValue({
    ...continuing,
    status: state === "retired" ? "retired" : "stale",
    audienceClosure: state === "retired" ? { contractId: "c", closedAt: at } : undefined
  });
  openReview();
  await screen.findByText(/Admissions ended for this revision/);
  expect(screen.queryByText(/Current and future members|Adding readers requires|Future runs can publish/)).toBeNull();
});

test("a reviewer without an owner confirmation cannot close an audience", async () => {
  api.getPublication.mockResolvedValue({ ...continuing, audienceClosure: { contractId: "c", closedAt: null } });
  openReview();
  await screen.findByText(/Current and future members/);
  expect(screen.queryByText("Close to new readers")).toBeNull();
});

test("a reviewer sees the change and records a reason against the exact revision", async () => {
  api.getPublication
    .mockResolvedValueOnce({ ...review, previous: { ...current, revision: 1, readers: [] }, canDecide: "calculation" })
    .mockResolvedValue({ ...review, status: "audience" });
  openReview();
  expect(await screen.findByText(/Added reader · Sarah/)).toBeTruthy();
  expect(screen.getByText("120,000")).toBeTruthy();
  expect(screen.queryByText("Prepare new revision")).toBeNull();
  fireEvent.change(screen.getByLabelText("Decision reason"), { target: { value: "Verified totals" } });
  fireEvent.click(screen.getByRole("button", { name: "Approve calculation" }));
  await screen.findByText("Audience review · Revision 2");
  expect(api.decidePublication).toHaveBeenCalledWith("app", {
    kind: "calculation",
    outcome: "approve",
    contractId: "c",
    revision: 2,
    reason: "Verified totals"
  });
});

test("editing a replacement compares the draft audience against the last approval", async () => {
  api.getPublication.mockResolvedValue({
    ...review,
    canSubmit: true,
    members: [sarah, priya],
    approvedRevision: 1,
    previous: { ...current, revision: 1, readers: [sarah] },
    current: { ...current, readers: [sarah, priya] }
  });
  openReview();
  fireEvent.click(await screen.findByText("Prepare new revision"));
  expect(screen.getByText(/Changes since revision 1/)).toBeTruthy();
  expect(screen.getByText(/Added reader · Priya/)).toBeTruthy();
});

test("an author previews additional readers and submits IDs with the server evidence digest", async () => {
  api.getPublication.mockResolvedValue({ ...review, canSubmit: true, members: [sarah, priya] });
  openReview();
  fireEvent.click(await screen.findByText("Prepare new revision"));
  fireEvent.click(screen.getByRole("checkbox", { name: "Priya" }));
  expect(screen.getByText(/Added reader · Priya/)).toBeTruthy();
  fireEvent.click(screen.getByText("Submit for publication review"));
  await waitFor(() =>
    expect(api.submitPublication).toHaveBeenCalledWith(
      "app",
      expect.objectContaining({
        readerIds: ["s", "p"],
        expectedRevision: 2,
        releaseId: "r",
        candidateHash: candidate.candidateHash
      })
    )
  );
  expect(api.decidePublication).not.toHaveBeenCalled();
});

test("the sole owner must choose self-only review before submitting", async () => {
  api.getPublication.mockResolvedValue({
    ...review,
    canSubmit: true,
    soloAvailable: true,
    members: [priya],
    current: null,
    status: "unsubmitted"
  });
  openReview();
  await screen.findByRole("checkbox", { name: "Priya" });
  fireEvent.click(screen.getByText("Submit for publication review"));
  expect(api.submitPublication).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("checkbox", { name: /sole-owner policy/ }));
  fireEvent.click(screen.getByText("Submit for publication review"));
  await waitFor(() =>
    expect(api.submitPublication).toHaveBeenCalledWith(
      "app",
      expect.objectContaining({
        policy: "sole_owner_self_only",
        readerIds: ["p"],
        expectedRevision: 0
      })
    )
  );
});

test("choosing a team sends the exact roster and switching back clears all team readers", async () => {
  const team = { teamId: "sales", name: "Sales", rosterHash: "c".repeat(64), readerIds: ["p"] };
  api.getPublication.mockResolvedValue({ ...review, canSubmit: true, members: [sarah, priya], teams: [team] });
  openReview();
  fireEvent.click(await screen.findByText("Prepare new revision"));
  const picker = screen.getByLabelText("Report audience");
  fireEvent.change(picker, { target: { value: "sales" } });
  expect(screen.getByRole("heading", { name: /Sales · Direct members/ })).toBeTruthy();
  expect(screen.getByText(/Removed reader · Sarah/)).toBeTruthy();
  expect(screen.getByText(/Added reader · Priya/)).toBeTruthy();
  expect(screen.queryByRole("checkbox", { name: "Sarah" })).toBeNull();
  expect(screen.queryByRole("checkbox", { name: "Priya" })).toBeNull();
  fireEvent.change(picker, { target: { value: "" } });
  expect(screen.getByText("Select at least one active member.")).toBeTruthy();
  fireEvent.change(picker, { target: { value: "sales" } });
  fireEvent.click(screen.getByText("Submit for publication review"));
  await waitFor(() =>
    expect(api.submitPublication).toHaveBeenCalledWith(
      "app",
      expect.objectContaining({
        team: { teamId: "sales", rosterHash: team.rosterHash },
        readerIds: ["p"],
        policy: "independent"
      })
    )
  );
});

test("a lost assignment is visible and an unavailable team never becomes a named grant", async () => {
  const team = { teamId: "sales", name: "Sales", rosterHash: "c".repeat(64) };
  api.getPublication.mockResolvedValue({
    ...review,
    canSubmit: true,
    current: { ...current, team },
    approvedRevision: 2,
    activeTeamReaderIds: [],
    members: [sarah, priya]
  });
  openReview();
  expect(await screen.findByText(/Access ended/)).toBeTruthy();
  fireEvent.click(screen.getByText("Prepare new revision"));
  expect(screen.getByText(/previous team is unavailable/)).toBeTruthy();
  fireEvent.click(screen.getByText("Submit for publication review"));
  expect(api.submitPublication).not.toHaveBeenCalled();
});

test("a reviewer sees when the same person needs fresh approval after rejoining", async () => {
  const team = { teamId: "sales", name: "Sales", rosterHash: "c".repeat(64) };
  api.getPublication.mockResolvedValue({
    ...review,
    current: { ...current, team },
    previous: { ...current, revision: 1, team: { ...team, rosterHash: "a".repeat(64) } },
    approvedRevision: 1,
    activeTeamReaderIds: []
  });
  openReview();
  expect(await screen.findByText(/Renew access for future results · Sarah/)).toBeTruthy();
  expect(screen.queryByText(/Access ended/)).toBeNull();
});

test("the same review restores a draft only after fresh access, and drops it when access ends", async () => {
  api.getPublication.mockResolvedValue({ ...review, canDecide: "calculation" });
  openReview();
  fireEvent.change(await screen.findByLabelText("Decision reason"), { target: { value: "Verified totals" } });
  fireEvent(window, new Event("pagehide"));
  expect(screen.queryByText("120,000")).toBeNull();
  fireEvent(window, new Event("pageshow"));
  expect(((await screen.findByLabelText("Decision reason")) as HTMLTextAreaElement).value).toBe("Verified totals");
  await new Promise((resolve) => setTimeout(resolve, 1));
  api.getPublication.mockRejectedValue(new ApiError({status: 403, method: "GET", path: "/publication", message: "Access ended"}));
  fireEvent.focus(window);
  expect(screen.queryByText("120,000")).toBeNull();
  await screen.findByText(/review is unavailable/);
  expect(screen.queryByText(/Sarah/)).toBeNull();
});

test("disconnecting clears review evidence and discards unsaved text", async () => {
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  try {
    api.getPublication.mockResolvedValue({ ...review, canDecide: "calculation" });
    openReview();
    fireEvent.change(await screen.findByLabelText("Decision reason"), { target: { value: "Verified totals" } });
    online.mockReturnValue(false);
    fireEvent(window, new Event("offline"));
    expect(screen.queryByText("120,000")).toBeNull();
    online.mockReturnValue(true);
    fireEvent(window, new Event("online"));
    expect(((await screen.findByLabelText("Decision reason")) as HTMLTextAreaElement).value).toBe("");
  } finally {
    online.mockRestore();
  }
});

test("a denied decision removes the review before checking the grant again", async () => {
  api.getPublication
    .mockResolvedValueOnce({ ...review, canDecide: "calculation" })
    .mockRejectedValue(new ApiError({status: 403, method: "GET", path: "/publication", message: "denied"}));
  api.decidePublication.mockRejectedValue(
    new ApiError({ status: 403, method: "POST", path: "/decisions", message: "Denied" })
  );
  openReview();
  fireEvent.change(await screen.findByLabelText("Decision reason"), { target: { value: "Verified totals" } });
  fireEvent.click(screen.getByRole("button", { name: "Approve calculation" }));
  await screen.findByText(/review is unavailable/);
  expect(screen.queryByText("120,000")).toBeNull();
});

test("another application cannot display evidence from the prior review", async () => {
  api.getPublication.mockResolvedValueOnce(review).mockReturnValue(new Promise(() => {}));
  const change = openReview();
  await screen.findByText("120,000");
  change("other");
  expect(screen.queryByText("120,000")).toBeNull();
});
