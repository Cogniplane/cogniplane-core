"use client";

import { buildAlertItems } from "./admin-session-alerts-tab.logic";
import type {
  AdminSessionDetailApproval,
  AdminSessionDetailMessage,
  AdminSessionDetailPiiRun
} from "@cogniplane/shared-types";
import { Button } from "@/components/ui/button";
import { formatTimestamp } from "../../../lib/time-format";
import { PILL_GRAY, PILL_BLUE, PILL_RED, PILL_GREEN, HINT, LIST_ITEM } from "../../../lib/ui-tokens";

const PILL_TONE: Record<"red" | "green" | "blue" | "gray", string> = {
  red: PILL_RED,
  green: PILL_GREEN,
  blue: PILL_BLUE,
  gray: PILL_GRAY
};

export function AdminSessionAlertsTab(props: {
  messages: AdminSessionDetailMessage[];
  approvals: AdminSessionDetailApproval[];
  piiRuns: AdminSessionDetailPiiRun[];
  /**
   * True while the session has messages that are not loaded. A failed message
   * among them is not in `messages`, so "no alerts" is not known yet.
   */
  messagesPartlyLoaded?: boolean;
  onJumpToMessage?: (messageId: string) => void;
}) {
  const items = buildAlertItems(props);

  if (items.length === 0) {
    return (
      <p className={HINT}>
        {props.messagesPartlyLoaded ? "No alerts in the loaded part of this session." : "No alerts in this session."}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {items.map((item) => (
        <div className={LIST_ITEM} key={item.id}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong className="text-sm font-semibold text-on-surface">{item.iconLabel}</strong>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className={PILL_TONE[item.iconColor]}>{item.kind}</span>
              <span className="text-xs text-on-surface-faint">
                {formatTimestamp(item.timestamp)}
              </span>
            </div>
          </div>
          <p className="mt-1 text-sm text-on-surface-variant">{item.summary}</p>
          {item.jumpToMessageId ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="mt-2"
              onClick={() => props.onJumpToMessage?.(item.jumpToMessageId as string)}
            >
              Jump to message
            </Button>
          ) : null}
        </div>
      ))}
    </div>
  );
}
