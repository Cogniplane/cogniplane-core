import { describe, expect, test } from "vitest";

import type {
  AdminSessionDetailApproval,
  AdminSessionDetailMessage
} from "@cogniplane/shared-types";

import {
  buildAlertItems,
  buildApprovalAlertItem,
  buildErrorAlertItem
} from "./admin-session-alerts-tab.logic";

function makeApproval(
  partial: Partial<AdminSessionDetailApproval> & { approvalId: string }
): AdminSessionDetailApproval {
  return {
    approvalId: partial.approvalId,
    title: partial.title ?? "approve me",
    status: partial.status ?? "pending",
    decision: partial.decision ?? null,
    kind: partial.kind ?? "tool",
    summary: partial.summary ?? "",
    requestMethod: partial.requestMethod ?? "",
    turnId: partial.turnId ?? "",
    itemId: partial.itemId ?? "",
    createdAt: partial.createdAt ?? "2026-05-09T12:00:00Z",
    resolvedAt: partial.resolvedAt ?? null,
    requestPayload: partial.requestPayload ?? null
  } as AdminSessionDetailApproval;
}

function makeMessage(
  partial: Partial<AdminSessionDetailMessage> & { messageId: string }
): AdminSessionDetailMessage {
  return {
    messageId: partial.messageId,
    role: partial.role ?? "assistant",
    status: partial.status ?? "completed",
    contentText: partial.contentText ?? "",
    detailJson: partial.detailJson ?? null,
    createdAt: partial.createdAt ?? "2026-05-09T12:00:00Z"
  } as AdminSessionDetailMessage;
}

describe("buildApprovalAlertItem", () => {
  test("color follows status: rejected=red, pending=blue, else gray", () => {
    expect(buildApprovalAlertItem(makeApproval({ approvalId: "a", status: "rejected" })).iconColor).toBe("red");
    expect(buildApprovalAlertItem(makeApproval({ approvalId: "b", status: "pending" })).iconColor).toBe("blue");
    expect(buildApprovalAlertItem(makeApproval({ approvalId: "c", status: "approved" })).iconColor).toBe("gray");
  });

  test("includes decision in summary when present", () => {
    const item = buildApprovalAlertItem(
      makeApproval({ approvalId: "a", status: "approved", decision: "approve", title: "task" })
    );
    expect(item.summary).toBe("Approval approved (approve) — task");
  });
});

describe("buildErrorAlertItem", () => {
  test("uses trimmed contentText (truncated) when present", () => {
    const long = "x".repeat(120);
    const item = buildErrorAlertItem(
      makeMessage({ messageId: "m1", role: "assistant", status: "failed", contentText: ` ${long} ` })
    );
    expect(item.summary).toContain("x".repeat(80));
    expect(item.summary).not.toContain("x".repeat(81));
  });

  test("falls back to status when contentText is empty", () => {
    const item = buildErrorAlertItem(
      makeMessage({ messageId: "m1", role: "user", status: "failed", contentText: "  " })
    );
    expect(item.summary).toContain("failed");
  });
});

describe("buildAlertItems", () => {
  test("merges and sorts by timestamp ascending", () => {
    const items = buildAlertItems({
      messages: [
        makeMessage({ messageId: "m1", status: "failed", createdAt: "2026-05-09T11:00:00Z" })
      ],
      approvals: [
        makeApproval({ approvalId: "a1", createdAt: "2026-05-09T10:00:00Z" })
      ]
    });
    expect(items.map((i) => i.kind)).toEqual(["approval", "error"]);
  });

  test("only failed/error message statuses produce error items", () => {
    const items = buildAlertItems({
      messages: [
        makeMessage({ messageId: "m1", status: "completed" }),
        makeMessage({ messageId: "m2", status: "failed" }),
        makeMessage({ messageId: "m3", status: "error" })
      ],
      approvals: []
    });
    expect(items.length).toBe(2);
  });
});
