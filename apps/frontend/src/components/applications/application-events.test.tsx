// @vitest-environment jsdom
import type { AdminUser, ApplicationActionRecord, ApplicationManifest, ApplicationReleaseRecord, ApplicationTriggerRecord } from "@cogniplane/shared-types";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const auth = vi.hoisted(() => ({ role: "owner" }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>
}));
vi.mock("../../lib/auth-context", () => ({ useAuth: () => ({ user: { userId: "u-1", role: auth.role } }) }));

const api = vi.hoisted(() => ({
  listApplicationActions: vi.fn(),
  decideApplicationAction: vi.fn(),
  listApplicationTriggers: vi.fn(),
  createApplicationTrigger: vi.fn(),
  setApplicationTriggerEnabled: vi.fn(),
  rotateApplicationWebhookSecret: vi.fn(),
  getApplicationTriggerEvent: vi.fn(),
  webhookUrl: (path: string) => `https://api.test${path}`
}));
vi.mock("../../lib/applications-api", () => api);

import { ApplicationApprovals } from "./application-approvals";
import { ApplicationTriggers } from "./application-triggers";
import { ReleaseDraftForm, ReleaseEffects } from "./release-draft-form";

beforeEach(() => {
  auth.role = "owner";
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const ACTION: ApplicationActionRecord = {
  actionId: "act-1", tenantId: "t-1", applicationId: "app-1", applicationName: "Stale tickets", releaseId: "rel-1", releaseVersion: 3, runId: "run-1",
  actionKey: "notify", kind: "email", status: "pending_approval", subject: "Tickets need attention", message: "Please look.",
  recipients: [{ userId: "u-2", displayName: "Max", email: "max@example.test" }, { userId: "u-9", displayName: null, email: null }],
  rowCount: 4, referenceTime: "2026-12-20T06:00:00.000Z", createdAt: "2026-12-20T06:01:00.000Z",
  expiresAt: new Date(Date.now() + 3 * 3_600_000 + 60_000).toISOString(), decidedByUserId: null, decidedAt: null, decisionNote: null, errorCode: null,
  deliveries: { queued: 0, sent: 0, failed: 0 }
};

function inbox(pending: ApplicationActionRecord[], recent: ApplicationActionRecord[] = []) {
  api.listApplicationActions.mockImplementation(async ({ view }: { view: string }) => (view === "pending" ? pending : recent));
}

describe("ApplicationApprovals", () => {
  test("shows all that an approval does, and sends the decision with the note", async () => {
    inbox([ACTION]);
    render(<ApplicationApprovals />);
    const request = await screen.findByRole("listitem", { name: /Send “Tickets need attention” to 2 people/ });
    expect(within(request).getByText("Max (max@example.test), u-9 (no longer a member)")).toBeTruthy();
    expect(within(request).getByText("Please look.")).toBeTruthy();
    expect(within(request).getByText("3 hours left")).toBeTruthy();
    expect(within(request).getByText(/found 4 rows/)).toBeTruthy();

    const done = { ...ACTION, status: "dispatched" as const, decidedAt: "2026-12-20T07:00:00.000Z", deliveries: { queued: 2, sent: 0, failed: 0 } };
    api.decideApplicationAction.mockResolvedValue(done);
    fireEvent.change(within(request).getByLabelText("Note (optional)"), { target: { value: " Go " } });
    inbox([], [done]);
    fireEvent.click(within(request).getByRole("button", { name: "Approve and send" }));
    await screen.findByText(/The emails are on their way/);
    expect(api.decideApplicationAction).toHaveBeenCalledWith("act-1", { decision: "approve", note: "Go" });
    expect(screen.getByText(/Nothing waits for approval/)).toBeTruthy();
    expect(screen.getByText(/Emails: 2 waiting to send/)).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Approvals" })));
  });

  test("keeps the request and shows the reason when the decision is refused", async () => {
    inbox([ACTION]);
    api.decideApplicationAction.mockRejectedValue(new Error("Nobody approved the external action before its deadline."));
    render(<ApplicationApprovals />);
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    expect((await screen.findByRole("alert")).textContent).toContain("before its deadline");
    expect((screen.getByRole("button", { name: "Approve and send" }) as HTMLButtonElement).disabled).toBe(false);
  });

  test("an approval that sent nothing does not claim success", async () => {
    inbox([ACTION]);
    api.decideApplicationAction.mockResolvedValue({ ...ACTION, status: "failed", errorCode: "no_eligible_recipients" });
    render(<ApplicationApprovals />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve and send" }));
    expect(await screen.findByText(/was not sent\. No recipient could receive it/)).toBeTruthy();
  });

  test("a member gets no requests, and a load failure can be tried again", async () => {
    auth.role = "member";
    const { unmount } = render(<ApplicationApprovals />);
    expect(screen.getByText(/Only owners and admins/)).toBeTruthy();
    expect(api.listApplicationActions).not.toHaveBeenCalled();
    unmount();
    auth.role = "admin";
    api.listApplicationActions.mockRejectedValue(new Error("offline"));
    render(<ApplicationApprovals />);
    await screen.findByText("offline");
    inbox([]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText(/Nothing waits for approval/);
  });
});

const WEBHOOK: ApplicationTriggerRecord = {
  triggerId: "trg-1", tenantId: "t-1", applicationId: "app-1", kind: "webhook", name: "Ticket system", enabled: true, datasetId: null,
  webhookPath: "/webhooks/t-1/trg-1", previousSecretExpiresAt: null, createdByUserId: "u-1", createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-20T00:00:00.000Z"
};

describe("ApplicationTriggers", () => {
  const show = () => render(<ApplicationTriggers applicationId="app-1" datasets={[{ datasetId: "ds-1", name: "Tickets" }]} />);

  test("creates a webhook and shows its secret until the person says it is saved", async () => {
    api.listApplicationTriggers.mockResolvedValue({ triggers: [WEBHOOK], recentEvents: [] });
    api.createApplicationTrigger.mockResolvedValue({ trigger: WEBHOOK, secret: "whsec_once" });
    show();
    expect(((await screen.findByLabelText("Webhook address")) as HTMLInputElement).value).toBe("https://api.test/webhooks/t-1/trg-1");
    fireEvent.click(screen.getByRole("button", { name: "Add trigger" }));
    fireEvent.change(screen.getByLabelText("Start a run when"), { target: { value: "webhook" } });
    fireEvent.change(screen.getByLabelText("Name of the sender"), { target: { value: "Ticket system" } });
    fireEvent.click(screen.getByRole("button", { name: "Create webhook" }));
    expect(((await screen.findByLabelText("Signing secret")) as HTMLInputElement).value).toBe("whsec_once");
    expect(api.createApplicationTrigger).toHaveBeenCalledWith("app-1", { kind: "webhook", name: "Ticket system" });
    fireEvent.click(screen.getByRole("button", { name: "I saved the secret" }));
    expect(screen.queryByLabelText("Signing secret")).toBeNull();
  });

  test("adds a dataset trigger with a default name", async () => {
    api.listApplicationTriggers.mockResolvedValue({ triggers: [], recentEvents: [] });
    api.createApplicationTrigger.mockResolvedValue({ trigger: WEBHOOK, secret: null });
    show();
    await screen.findByText(/No triggers/);
    fireEvent.click(screen.getByRole("button", { name: "Add trigger" }));
    fireEvent.click(screen.getByRole("button", { name: "Add trigger" }));
    await waitFor(() =>
      expect(api.createApplicationTrigger).toHaveBeenCalledWith("app-1", { kind: "dataset_refresh", name: "Tickets refreshed", datasetId: "ds-1" })
    );
  });

  test("replaces a secret only after a confirmation, and can stop the old one", async () => {
    api.listApplicationTriggers.mockResolvedValue({ triggers: [WEBHOOK], recentEvents: [] });
    api.rotateApplicationWebhookSecret.mockResolvedValue({ trigger: WEBHOOK, secret: "whsec_new" });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Replace the secret of Ticket system" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(api.rotateApplicationWebhookSecret).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Replace secret" }));
    await waitFor(() => expect(api.rotateApplicationWebhookSecret).toHaveBeenCalledWith("app-1", "trg-1", true));
    expect(((await screen.findByLabelText("Signing secret")) as HTMLInputElement).value).toBe("whsec_new");
  });

  test("says why an event has no run, and loads a payload only on request", async () => {
    const event = {
      eventId: "ev-1", tenantId: "t-1", applicationId: "app-1", triggerId: "trg-1", kind: "webhook", dedupKey: "m", status: "discarded", runId: null,
      errorCode: "trigger_disabled", payloadBytes: 2, piiAction: "transform", receivedAt: "2026-12-20T00:00:00.000Z", processedAt: null
    };
    api.listApplicationTriggers.mockResolvedValue({ triggers: [WEBHOOK], recentEvents: [event] });
    api.getApplicationTriggerEvent.mockResolvedValue({ ...event, payloadText: '{"a":1}' });
    show();
    expect(await screen.findByText("No run: the trigger was off")).toBeTruthy();
    expect(screen.getByText(/Personal data removed/)).toBeTruthy();
    expect(api.getApplicationTriggerEvent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Show payload"));
    expect(await screen.findByText('{"a":1}')).toBeTruthy();
  });
});

const MANIFEST: ApplicationManifest = {
  inputs: [{ alias: "tickets", datasetId: "ds-1", requiredColumns: ["ticket_id"] }],
  outputColumns: [{ name: "ticket_id", type: "text" }], maxOutputRows: 100, declaredActions: [],
  limits: { timeoutMs: 60_000, memoryMb: 512, threads: 2 }, executor: "e2b_duckdb"
};
const EMAIL = {
  key: "notify", kind: "email" as const, recipientUserIds: ["u-2", "gone"], subject: "Hi", message: "", onlyWhenRows: true, requiresApproval: true,
  approvalTtlMinutes: 60
};
const MEMBERS = [{ userId: "u-2", displayName: "Max", email: "max@example.test" }] as AdminUser[];
const release = (manifest: ApplicationManifest) =>
  ({ releaseId: "rel-1", version: 2, sqlQuery: "SELECT 1", metricDefinition: "m", manifest }) as ApplicationReleaseRecord;

describe("release draft", () => {
  test("adds no action and no condition unless the person asks", () => {
    const onSave = vi.fn();
    render(<ReleaseDraftForm base={release(MANIFEST)} members={MEMBERS} busy={false} onSave={onSave} />);
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(onSave).toHaveBeenCalledWith({ sqlQuery: "SELECT 1", metricDefinition: "m", manifest: MANIFEST });
  });

  test("an email needs a subject and a recipient, and waits for approval by default", () => {
    const onSave = vi.fn();
    render(<ReleaseDraftForm base={release(MANIFEST)} members={MEMBERS} busy={false} onSave={onSave} />);
    fireEvent.click(screen.getByLabelText("Send an email after the report"));
    const save = screen.getByRole("button", { name: "Save draft" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "Look" } });
    fireEvent.click(screen.getByLabelText("Max · max@example.test"));
    fireEvent.click(save);
    expect(onSave.mock.calls[0]![0].manifest.actions).toEqual([
      expect.objectContaining({ subject: "Look", recipientUserIds: ["u-2"], requiresApproval: true, onlyWhenRows: true })
    ]);
  });

  test("leaves out a recipient who is no longer a member", () => {
    const onSave = vi.fn();
    render(<ReleaseDraftForm base={release({ ...MANIFEST, actions: [EMAIL] })} members={MEMBERS} busy={false} onSave={onSave} />);
    expect(screen.getByText(/no longer members: gone/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(onSave.mock.calls[0]![0].manifest.actions[0].recipientUserIds).toEqual(["u-2"]);
  });

  test("the review names the email, the people and the approval rule", () => {
    const { container, rerender } = render(<ReleaseEffects manifest={{ ...MANIFEST, actions: [EMAIL] }} members={MEMBERS} />);
    expect(container.textContent).toContain("sends the email “Hi” to Max · max@example.test, gone, only when the report has rows");
    expect(container.textContent).toContain("A person approves each email within 1 hour.");
    rerender(<ReleaseEffects manifest={{ ...MANIFEST, actions: [{ ...EMAIL, requiresApproval: false }], eventCondition: { sqlQuery: "SELECT TRUE AS should_run" } }} members={MEMBERS} />);
    expect(container.textContent).toContain("It sends without another approval.");
    expect(container.textContent).toContain("SELECT TRUE AS should_run");
  });
});
