"use client";
import { useQuery } from "@tanstack/react-query";
import { explainWork, WorkListSchema, type WorkItem } from "@cogniplane/shared-types";
import Link from "next/link";
import { useState } from "react";
import { requestJson } from "../lib/api-client";
import { useAuth } from "../lib/auth-context";
import { ShareProject } from "./share-project";
import { Input } from "./ui/input";

export function workLink(item: WorkItem) {
  const { kind, id, projectId } = item.access.resource;
  if (kind === "conversation") return "/?session=" + encodeURIComponent(id);
  if (projectId) return "/projects?project=" + encodeURIComponent(projectId) + (item.archived ? "&archived=true" : "");
  if (kind === "application") return "/applications/" + encodeURIComponent(id);
  if (kind === "dataset") return "/applications";
  if (kind === "artifact") return "/artifacts";
  if (kind === "job") return "/settings/scheduled-jobs";
  if (kind === "skill") return id.startsWith("org/") ? "/admin/skills" : "/settings/capabilities";
  return id.startsWith("org/") ? "/admin/mcp" : "/settings/connections";
}
export function WorkAccessView({ team }: { team?: string }) {
  const { user } = useAuth();
  const [q, search] = useState("");
  const list = useQuery({
    queryKey: ["work", user?.tenantId, user?.userId],
    queryFn: ({ signal }) => requestJson("/work", WorkListSchema, { signal, cache: "no-store" }),
    enabled: !!user,
    gcTime: 0,
    refetchOnWindowFocus: "always"
  });
  if (list.isError)
    return (
      <button className="mt-4 underline" onClick={() => void list.refetch()}>
        Could not check access. Try again
      </button>
    );
  if (!list.data) return <p role="status">Checking access…</p>;
  const items = list.data.filter(
    (i) =>
      (!team || i.assignments?.some((grant) => grant.team === team || grant.through?.includes(team))) &&
      [i.name, i.access.resource.kind, ...(i.assignments ?? []).map((a) => a.team), ...explainWork(i.access)]
        .join(" ")
        .toLowerCase()
        .includes(q.trim().toLowerCase())
  );
  return (
    <section className="mt-6 space-y-4">
      {team && (
        <p className="break-words">
          Work shared with {team} ·{" "}
          <Link className="underline" href="/access">
            Show all work
          </Link>
        </p>
      )}
      <label className="block text-sm">
        Find work by name, type or permission
        <Input className="mt-2" type="search" value={q} onChange={(e) => search(e.target.value)} />
      </label>
      <p role="status" className="text-sm text-on-surface-variant">
        {items.length} items. Opening work checks current access again.
      </p>
      <ul className="divide-y divide-outline-variant">
        {items.map((item) => {
          const { resource } = item.access;
          return (
            <li key={JSON.stringify(resource)} className="grid items-start gap-2 py-4 sm:grid-cols-2">
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <Link className="font-semibold text-brand-strong underline underline-offset-4" href={workLink(item)}>
                  {item.name}
                </Link>
                <p className="mt-1 text-sm capitalize text-on-surface-variant">
                  {resource.kind}
                  {item.archived ? " · Archived" : ""}
                </p>
                {resource.kind === "project" && !item.archived && (
                  <ShareProject
                    projectId={resource.id}
                    name={item.name}
                    owner={item.access.decisions.some((d) => d.action === "share")}
                  />
                )}
              </div>
              <ul className="text-sm">
                {explainWork(item.access).map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
                {item.assignments?.map((g, index) => (
                  <li key={index}>
                    {g.team ?? g.via} · {g.role} · {g.until ? new Date(g.until).toLocaleString() : "No expiry"}
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
