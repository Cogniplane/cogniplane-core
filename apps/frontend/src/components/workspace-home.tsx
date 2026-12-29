"use client";

import { type InboxItem, InboxSchema, WorkResultSchema, TestEmailStatusSchema } from "@cogniplane/shared-types";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ArrowUpRight, Check, ChartColumn, Files, FolderOpen, MessageSquare, ShieldCheck, Users } from "lucide-react";
import Link from "next/link";

import { useAuth } from "../lib/auth-context";
import { fetchModels, requestJson } from "../lib/api-client";
import { publicationTasks } from "../lib/applications-api";
import { queryKeys } from "../lib/query-keys";
import { canOpenAdmin } from "./account-menu";
import { HomeHeader } from "./home-header";
import { ReportTasks } from "./applications/report-tasks";
import {useReportVisit, useReportQuery} from "./reports/use-report-query";
import { SharedReports } from "./reports/shared-reports";
import { Button } from "./ui/button";

function Inbox() {
  const { user } = useAuth();
  const visit = useReportVisit();
  const enabled = !!user && visit.visible && !visit.offline;
  const list = useQuery<InboxItem[]>({
    queryKey: ["inbox", user?.tenantId, user?.userId,visit.id],
    // Keep open notices for the current account while rechecking delivery links.
    placeholderData: (previous, query) => query?.queryKey[1]===user?.tenantId && query?.queryKey[2]===user?.userId
      ? previous?.filter(item => item.kind==="notice") : undefined,
    queryFn: ({ signal }) => requestJson("/work/inbox", InboxSchema, { signal, cache: "no-store" }),
    enabled, gcTime: 0, refetchInterval: 30000, refetchOnWindowFocus: false
  });
  const withdraw = useMutation({
    mutationFn: ({ id, target }: { id: string; target: string }) => requestJson("/work/requests", WorkResultSchema, {
      method: "POST", body: JSON.stringify({ projectId: target, withdraw: id })
    }),
    onSettled: async () => { await list.refetch(); }
  });
  if (list.isError) return <button type="button" onClick={() => void list.refetch()}>Could not check requests. Retry</button>;
  if (!list.data) return <p role="status">Checking requests…</p>;
  const items = enabled && list.isFetchedAfterMount && !list.isPlaceholderData
    ? list.data : list.data.filter(item=>item.kind==="notice");
  if(!items.length && (!enabled || list.isFetching))return <p role="status">{enabled?"Checking requests…":"Reconnect to check deliveries."}</p>;
  if (!items.length) return <p className="mb-4 text-sm">No requests, tool actions or report deliveries.</p>;
  const notices = items.filter(item => item.kind === "notice");
  return (
    <div className="mb-4 space-y-2 text-sm">
      {items.map(item => {
        if (item.kind === "notice") return null;
        if (item.kind === "pending") return (
          <p key={item.id}>{item.title} <Button variant="outline" size="sm" disabled={withdraw.isPending}
            onClick={() => withdraw.mutate(item)}>Withdraw request</Button></p>
        );
        const target = encodeURIComponent(item.target);
        if (item.kind === "report") return <Link key={item.id} prefetch={false} className="block underline"
          href={"/reports/" + target + "/periods/" + encodeURIComponent(item.id)}>{item.title} · Edition {item.id.slice(-8)} · Open report</Link>;
        const [href, label] = item.kind === "review" ? ["/admin/sessions", "Review request"] as const
          : item.kind === "project" ? ["/projects?project=" + target + "&view=settings", "Review access request"] as const
          : item.kind === "team" ? ["/teams?team=" + target, "Review membership"] as const
          : ["/?session=" + target, "Review tool action"] as const;
        return <Link className="block underline" key={item.id} href={href}>
          {item.title} · {label} {item.until && " · due " + new Date(item.until).toLocaleString()}
        </Link>;
      })}
      {withdraw.isError && <p role="alert">Could not withdraw. Check the current decision.</p>}
      {notices.length > 0 && <details>
        <summary>Recent access changes ({notices.length})</summary>
        {notices.map(n => <p key={n.id}>{n.target
          ? <Link className="underline" href={"/projects?project=" + encodeURIComponent(n.target)}>{n.title}</Link>
          : n.title}{n.until && " · " + new Date(n.until).toLocaleString()}</p>)}
      </details>}
    </div>
  );
}

function TestEmail() {
  const test = useMutation({
    mutationFn: (send: boolean) => requestJson("/me/test-email", TestEmailStatusSchema,
      send ? { method: "POST", body: "{}" } : {})
  });
  const status = test.data?.status;
  const queued = status === "queued" || status === "sending";
  return <div className="space-y-2">
    <Button variant="outline" size="sm" disabled={test.isPending} onClick={() => test.mutate(!queued)}>
      {queued ? "Check delivery" : "Send me a test email"}
    </Button>
    {test.isError && <p role="alert">Could not check email delivery. Try again.</p>}
    {status && <p role="status">{queued ? "Test email queued." : status === "sent"
      ? "Mail server accepted the test. Check your inbox." : status === "expired"
      ? "The test email expired before delivery. Send another test." : "Test delivery failed. Check the mail settings."}</p>}
    {status && !queued && <p>Wait one minute between tests.</p>}
  </div>;
}

export function WorkspaceHome() {
  const { user } = useAuth();
  const manager = canOpenAdmin(user?.role);
  const query = useQuery({
    queryKey: queryKeys.models.list(),
    queryFn: fetchModels,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000
  });
  const reviews = useReportQuery("/publication-reviews", publicationTasks);
  const workspace = query.data?.workspace;
  const sharedReportsReady = workspace?.applicationExecutors.includes("e2b_duckdb");
  const localReady = workspace?.applicationExecutors.includes("local_duckdb");
  const chat = Boolean(query.data?.models.length);
  const links = [
    { href: "/applications", label: "Applications", description: "Build reports and manage updates", icon: ChartColumn },
    { href: "/projects", label: "Projects", description: "Open shared work and project files", icon: FolderOpen },
    { href: "/artifacts", label: "Files", description: "Find saved files across sessions", icon: Files },
    ...(chat ? [{ href: "/?chat=1", label: "Chat", description: "Ask a question or continue a conversation", icon: MessageSquare }] : []),
    ...(manager ? [{ href: "/admin/users", label: "People", description: "Manage members and access", icon: Users }] : []),
    { href: "/access", label: "Access", description: "See your work and what you can do", icon: ShieldCheck },
    { href: "/teams", label: "Teams", description: "See your assignments and manage teams", icon: Users },
    { href: "/settings/security", label: "Account security", description: "Manage your sign-in methods", icon: ShieldCheck }
  ];

  return (
    <main className="min-h-dvh bg-background text-on-surface">
      <div className="mx-auto max-w-5xl px-4 pb-12 sm:px-8">
        <HomeHeader />
        <h1 className="mb-5 mt-9 text-2xl font-semibold tracking-tight">Home</h1>
        {user?.role === "owner" && user.setupMode && workspace && (
          <SetupChecklist mode={user.setupMode} mail={workspace.mail} chat={chat} />
        )}
        <SharedReports />
        <section id="inbox" aria-label="Inbox" className="mb-6">
        <h2 className="mb-3 text-lg font-semibold">Inbox</h2>
        <Inbox/>
        <ReportTasks />
        {reviews.error ? (
          <button type="button" className="mb-5 text-sm underline" onClick={reviews.retry}>
            Could not load publication reviews. Try again
          </button>
        ) : reviews.data?.length ? (
          <section className="mb-6 border-l-2 border-brand pl-4" aria-label="Publication reviews">
            <h2 className="font-semibold">Waiting for your review</h2>
            {reviews.data.map(task => (
              <Link key={task.applicationId} className="block py-2 text-sm text-brand-strong underline underline-offset-4"
                href={`/applications/${encodeURIComponent(task.applicationId)}/publication`}>
                {task.name} · {task.kind === "resubmit" ? "Prepare a new revision" : task.kind === "solo" ? "Confirm calculation and audience" : `Review ${task.kind}`}
              </Link>
            ))}
          </section>
        ) : null}
        </section>
        <div className="grid items-start gap-8 md:grid-cols-[minmax(0,1fr)_18rem]">
          <nav aria-label="Workspace" className="divide-y divide-outline-variant rounded-xl border border-outline-variant bg-surface">
            {links.map(({ href, label, description, icon: Icon }) => (
              <Link key={href} href={href} className="group flex items-center gap-4 px-4 py-4 first:rounded-t-xl last:rounded-b-xl hover:bg-surface-container focus-visible:outline-2 focus-visible:outline-brand sm:px-5">
                <Icon aria-hidden="true" className="size-5 shrink-0 text-brand-strong" />
                <span className="flex-1">
                  <span className="block font-medium">{label}</span>
                  <span className="block text-sm text-on-surface-variant">{description}</span>
                </span>
                <ArrowUpRight aria-hidden="true" className="size-4 shrink-0 text-on-surface-faint group-hover:text-brand" />
              </Link>
            ))}
          </nav>
          <section aria-labelledby="workspace-status" className="space-y-3 text-sm text-on-surface-variant">
            <h2 id="workspace-status" className="font-semibold text-on-surface">Workspace status</h2>
            {query.isPending ? <p role="status">Checking services…</p> : null}
            {query.isError ? (
              <div role="alert">
                <p>Could not check services. You can still open saved work.</p>
                <Button className="mt-3" size="sm" variant="outline" onClick={() => void query.refetch()}>Try again</Button>
              </div>
            ) : null}
            {query.isSuccess ? (
              <>
                <dl className="divide-y divide-outline-variant">
                  <Service label="Chat" value={chat ? "Available" : "Off"} />
                  {workspace ? (
                    <>
                      <Service label="Email" value={workspace.mail ? "Configured" : "Off"} />
                      <Service label="Shell commands" value={chat && workspace.sandbox ? "Enabled" : "Off"} />
                      <Service label="Report updates" value={sharedReportsReady ? "Worker available" : localReady ? "Local only" : "Paused"} />
                    </>
                  ) : null}
                </dl>
                {workspace?.mail && manager && <TestEmail />}
                {workspace && !sharedReportsReady ? (
                  <p>Shared report updates are paused. Saved reports remain available.
                    {manager && " Check the application worker and its E2B configuration."}
                  </p>
                ) : null}
                {manager && !chat && !user?.setupMode ? (
                  <Link href="/admin/models" className="inline-block font-medium text-brand-strong underline underline-offset-4">Set up a model for chat</Link>
                ) : null}
              </>
            ) : null}
          </section>
        </div>
      </div>
    </main>
  );
}

function Service({ label, value }: { label: string; value: string }) {
  return <div className="flex flex-wrap justify-between gap-2 py-3"><dt>{label}</dt><dd className="font-medium text-on-surface">{value}</dd></div>;
}

function SetupChecklist({ mode, mail, chat }: { mode: "personal" | "organization"; mail: boolean; chat: boolean }) {
  const { dismissSetup } = useAuth();
  const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle");
  const people = <Link href="/admin/users" className="text-brand-strong underline underline-offset-4">Add a colleague</Link>;
  const projects = <Link href="/projects" className="text-brand-strong underline underline-offset-4">Start a project</Link>;
  return (
    <section aria-labelledby="setup-list" className="mb-7 rounded-lg border border-brand-border bg-brand-surface p-4 text-sm sm:px-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="setup-list" className="font-heading text-base font-semibold">
          {mode === "personal" ? "Get started on your own" : "Set up your organization"}
        </h2>
        <Button variant="ghost" size="sm" disabled={status === "saving"} onClick={async () => {
          setStatus("saving");
          try { await dismissSetup(); } catch { setStatus("failed"); }
        }}>{status === "saving" ? "Saving…" : "Dismiss checklist"}</Button>
      </div>
      <ul className="mt-2 space-y-2.5">
        <li className="flex items-center gap-2"><Check className="size-4 text-success" aria-hidden />Workspace created and strong sign-in enabled</li>
        <li>{mode === "organization" ? people : projects}</li>
        <li>{mail ? "Email is configured." : (
          <details>
            <summary className="cursor-pointer font-medium">Set up email (optional)</summary>
            <p className="mt-1 max-w-prose">Set <code>SMTP_URL</code> and <code>MAIL_FROM</code> on the server and restart the API. Until then, share account setup links privately.</p>
          </details>
        )}</li>
        <li>{chat ? "A model is available for chat." : <Link href="/admin/models" className="text-brand-strong underline underline-offset-4">Set up a model for chat (optional)</Link>}</li>
        <li>{mode === "organization" ? projects : people}</li>
      </ul>
      {status === "failed" && <p className="mt-2 text-danger" role="alert">Could not dismiss the checklist. Try again.</p>}
    </section>
  );
}
