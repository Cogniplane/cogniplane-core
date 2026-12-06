"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { AdminChatReplay } from "./admin-chat-replay";
import { AdminSessionAlertsTab } from "./admin-session-alerts-tab";
import { AdminSessionApprovalsTab } from "./admin-session-approvals-tab";
import { AdminSessionArtifactsTab } from "./admin-session-artifacts-tab";
import { AdminSessionAuditTab } from "./admin-session-audit-tab";
import { AdminSessionLoadMore } from "./admin-session-load-more";
import { AdminSessionOverviewTab } from "./admin-session-overview-tab";
import { AdminSessionPiiTab } from "./admin-session-pii-tab";
import { AdminSessionRawTab } from "./admin-session-raw-tab";
import { AdminSessionResourcesCard } from "./admin-session-resources-card";
import { AdminSessionToolsTab } from "./admin-session-tools-tab";
import { toolTimelineWindow } from "./admin-session-tools-tab.logic";
import type { AdminSessionTimelineControl, AdminSessionTimelines } from "../../../hooks/use-admin-session-detail";
import { formatTimestamp } from "../../../lib/time-format";
import type { AdminSessionDetailResponse } from "@cogniplane/shared-types";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

export type SidebarTabId = "conversation" | "alerts" | "approvals" | "overview" | "tools" | "artifacts" | "pii" | "audit" | "raw";

const DIAGNOSTICS = [
  { id: "overview", label: "Session details" },
  { id: "tools", label: "Tool calls" },
  { id: "artifacts", label: "Files" },
  { id: "pii", label: "Privacy scans" },
  { id: "audit", label: "Audit events" },
  { id: "raw", label: "Raw messages" }
] as const;
const VALID_TABS = new Set<string>(["conversation", "alerts", "approvals", ...DIAGNOSTICS.map((tab) => tab.id)]);

function countText(count: number, noun: string): string {
  return `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;
}

export function AdminSessionDetailSidebar(props: { detail: AdminSessionDetailResponse; timelines: AdminSessionTimelines }) {
  const searchParams = useSearchParams();
  const requested = searchParams.get("tab");
  // Preserve existing links to diagnostic tabs. Ordinary visits open the conversation.
  const [activeTab, setActiveTab] = useState<SidebarTabId>(
    requested && VALID_TABS.has(requested) ? requested as SidebarTabId : "conversation"
  );
  const [jumpId, setJumpId] = useState<string | null>(null);
  const [jumpError, setJumpError] = useState<string | null>(null);
  const jumpNotice = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!jumpId || activeTab !== "conversation") return;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(`message-${jumpId}`);
      if (target) {
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "nearest", behavior: "auto" });
      } else {
        setJumpError("This message is not in the loaded conversation evidence.");
        requestAnimationFrame(() => jumpNotice.current?.focus());
      }
      setJumpId(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [jumpId, activeTab]);
  const isDiagnostic = DIAGNOSTICS.some((tab) => tab.id === activeTab);
  const { detail, timelines } = props;
  // The detail holds the first page of the messages, tool results and tool
  // events. Each tab that shows one of these lists says what is loaded and
  // loads the next page.
  const loadedMessages = `${countText(detail.messages.length, "message")} of ${detail.overview.messageCount.toLocaleString("en-US")}`;
  // The header knows that a message failed (it reads all messages). Say so
  // when that message is not among the loaded ones, where the Alerts tab
  // cannot list it.
  const failedMessageNotLoaded =
    timelines.messages.hasMore &&
    detail.overview.status === "errored" &&
    !detail.messages.some((message) => message.status === "failed" || message.status === "error");
  // Tool events and tool results are two lists with their own pages. The tab
  // shows the part that both lists cover, and one control loads the list or
  // lists that end first.
  const toolWindow = toolTimelineWindow({
    toolEvents: detail.toolEvents,
    messageToolResults: detail.messageToolResults,
    hasMore: { toolEvents: timelines.toolEvents.hasMore, messageToolResults: timelines.messageToolResults.hasMore }
  });
  const toolLists = [timelines.toolEvents, timelines.messageToolResults];
  const toolCalls: AdminSessionTimelineControl = {
    hasMore: toolWindow.next.length > 0,
    isLoading: toolLists.some((list) => list.isLoading),
    error: toolLists.find((list) => list.error)?.error ?? null,
    loadMore: () => toolWindow.next.forEach((key) => timelines[key].loadMore())
  };

  return (
    <>
      <Card>
        <CardContent className="pt-5">
          <Tabs value={isDiagnostic ? "diagnostics" : activeTab} onValueChange={(value) => setActiveTab(value === "diagnostics" ? "overview" : value as SidebarTabId)}>
            <TabsList aria-label="Session investigation" className="flex h-auto w-full flex-wrap justify-start gap-1 bg-transparent p-0">
              <TabsTrigger value="conversation">Conversation</TabsTrigger>
              <TabsTrigger value="alerts">Alerts</TabsTrigger>
              <TabsTrigger value="approvals">Approvals</TabsTrigger>
              <TabsTrigger value="diagnostics">Diagnostics</TabsTrigger>
            </TabsList>
            <div className="mt-4 min-w-0">
              <TabsContent value="conversation" className="data-[state=inactive]:hidden">
                {jumpError ? <p ref={jumpNotice} tabIndex={-1} role="status" className="mb-3 scroll-mt-2 rounded-md p-2 text-sm text-on-surface-variant outline-none focus:ring-[3px] focus:ring-ring/50">{jumpError}</p> : null}
                <AdminChatReplay messages={detail.messages} piiRuns={detail.piiRuns} />
                <AdminSessionLoadMore timeline={timelines.messages} label="Load more messages" summary={`Showing the first ${loadedMessages}.`} />
              </TabsContent>
              <TabsContent value="alerts" className="data-[state=inactive]:hidden">
                <AdminSessionAlertsTab messages={detail.messages} approvals={detail.approvals} piiRuns={detail.piiRuns} messagesPartlyLoaded={timelines.messages.hasMore} onJumpToMessage={(id) => { setJumpError(null); setActiveTab("conversation"); setJumpId(id); }} />
                <AdminSessionLoadMore timeline={timelines.messages} label="Load more messages" summary={`Message errors and links to messages cover the first ${loadedMessages}. Privacy scans and approvals are complete.${failedMessageNotLoaded ? " A message of this session failed. It is not in the loaded messages." : ""}`} />
              </TabsContent>
              <TabsContent value="approvals" className="data-[state=inactive]:hidden">
                <AdminSessionApprovalsTab approvals={detail.approvals} />
              </TabsContent>
              <TabsContent value="diagnostics" className="space-y-4 data-[state=inactive]:hidden">
                <label className="flex flex-col gap-2 text-sm font-medium sm:flex-row sm:items-center">
                  Diagnostic view
                  <select className="min-h-9 max-w-full rounded-md border border-input bg-control px-3 py-2 text-on-surface outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50" value={isDiagnostic ? activeTab : "overview"} onChange={(event) => setActiveTab(event.target.value as SidebarTabId)}>
                    {DIAGNOSTICS.map((tab) => <option key={tab.id} value={tab.id}>{tab.label}</option>)}
                  </select>
                </label>
                {activeTab === "overview" ? <AdminSessionOverviewTab overview={detail.overview} /> : null}
                {activeTab === "tools" ? (
                  <>
                    <AdminSessionToolsTab toolEvents={detail.toolEvents} messageToolResults={detail.messageToolResults} until={toolWindow.until} />
                    <AdminSessionLoadMore timeline={toolCalls} label="Load more tool calls" summary={toolWindow.until != null && Number.isFinite(toolWindow.until) ? `Showing the tool calls until ${formatTimestamp(new Date(toolWindow.until).toISOString())}. Later tool calls are not loaded.` : "Later tool calls are not loaded."} />
                  </>
                ) : null}
                {activeTab === "artifacts" ? <AdminSessionArtifactsTab artifacts={detail.artifacts} /> : null}
                {activeTab === "pii" ? <AdminSessionPiiTab piiRuns={detail.piiRuns} /> : null}
                {activeTab === "audit" ? <AdminSessionAuditTab auditEvents={detail.auditEvents} /> : null}
                {activeTab === "raw" ? (
                  <>
                    <AdminSessionRawTab messages={detail.messages} />
                    <AdminSessionLoadMore timeline={timelines.messages} label="Load more messages" summary={`Showing the first ${loadedMessages}. "Copy all" copies the loaded messages.`} />
                  </>
                ) : null}
              </TabsContent>
            </div>
          </Tabs>
        </CardContent>
      </Card>
      {activeTab === "overview" ? <AdminSessionResourcesCard skills={detail.skills} mcpServers={detail.mcpServers} /> : null}
    </>
  );
}
