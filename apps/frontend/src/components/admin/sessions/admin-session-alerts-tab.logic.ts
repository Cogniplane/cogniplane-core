import type {
  AdminSessionDetailApproval,
  AdminSessionDetailMessage
} from "@cogniplane/shared-types";

export type AlertItem = {
  id: string;
  timestamp: string;
  kind: "approval" | "error";
  iconColor: "red" | "blue" | "gray";
  iconLabel: string;
  summary: string;
  jumpToMessageId: string | null;
};

export function buildApprovalAlertItem(approval: AdminSessionDetailApproval): AlertItem {
  const decisionPart = approval.decision ? ` (${approval.decision})` : "";
  const color: AlertItem["iconColor"] =
    approval.status === "rejected" ? "red" : approval.status === "pending" ? "blue" : "gray";
  return {
    id: `approval-${approval.approvalId}`,
    timestamp: approval.createdAt,
    kind: "approval",
    iconColor: color,
    iconLabel: `Approval ${approval.status}`,
    summary: `Approval ${approval.status}${decisionPart} — ${approval.title}`,
    jumpToMessageId: null
  };
}

export function buildErrorAlertItem(message: AdminSessionDetailMessage): AlertItem {
  const trimmedContent = message.contentText.trim();
  const detail = trimmedContent ? trimmedContent.slice(0, 80) : message.status;
  return {
    id: `error-${message.messageId}`,
    timestamp: message.createdAt,
    kind: "error",
    iconColor: "red",
    iconLabel: "Error",
    summary: `Message error (${message.role}): ${detail}`,
    jumpToMessageId: message.messageId
  };
}

/**
 * Build the unified, time-ordered alert list shown in the alerts tab.
 * Combines approvals and errored messages into one stream sorted ascending
 * by createdAt. Errored-message detection is hard-coded to status `failed` or
 * `error`.
 */
export function buildAlertItems(input: {
  messages: AdminSessionDetailMessage[];
  approvals: AdminSessionDetailApproval[];
}): AlertItem[] {
  return [
    ...input.approvals.map(buildApprovalAlertItem),
    ...input.messages
      .filter((m) => m.status === "failed" || m.status === "error")
      .map(buildErrorAlertItem)
  ].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}
