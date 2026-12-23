"use client";

import { useMemo } from "react";

import type { AdminSessionDetailMessage } from "@cogniplane/shared-types";
import { SessionCopyButton } from "./session-copy-button";
import { formatTimestamp } from "../../../lib/time-format";
import { PILL_GRAY, HINT, LIST_ITEM } from "../../../lib/ui-tokens";

/** Trims a long ID so that it fits in a row. */
function shortId(id: string): string {
  return id.length > 10 ? `${id.slice(0, 8)}…` : id;
}

export function AdminSessionRawTab(props: { messages: AdminSessionDetailMessage[] }) {

  const allJson = useMemo(
    () =>
      JSON.stringify(
        props.messages.map((m) => ({
          messageId: m.messageId,
          role: m.role,
          status: m.status,
          createdAt: m.createdAt,
          detailJson: m.detailJson
        })),
        null,
        2
      ),
    [props.messages]
  );

  if (props.messages.length === 0) {
    return <p className={HINT}>No messages in this session.</p>;
  }

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SessionCopyButton value={allJson} label="Copy all raw messages" size="sm">Copy all</SessionCopyButton>
        <span className={PILL_GRAY}>
          {props.messages.length} message{props.messages.length === 1 ? "" : "s"}
        </span>
      </div>

      <div className="flex flex-col gap-2">
        {props.messages.map((message) => (
          <details key={message.messageId} className={LIST_ITEM}>
            <summary className="cursor-pointer list-revert">
              <div className="inline-block w-[calc(100%-24px)] align-top">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong className="text-sm font-semibold text-on-surface">{message.role}</strong>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={PILL_GRAY}>{message.status}</span>
                    <span className="text-xs text-on-surface-faint">
                      {shortId(message.messageId)}
                    </span>
                  </div>
                </div>
                <p className="mt-1 text-xs text-on-surface-faint">
                  {formatTimestamp(message.createdAt)}
                </p>
              </div>
            </summary>
            <pre className="mt-2 overflow-auto text-[11px]">
              {JSON.stringify(message.detailJson ?? null, null, 2)}
            </pre>
          </details>
        ))}
      </div>
    </>
  );
}
