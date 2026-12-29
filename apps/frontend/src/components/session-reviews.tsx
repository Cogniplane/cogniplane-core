"use client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ReviewListSchema, WorkResultSchema } from "@cogniplane/shared-types";
import { useState } from "react";
import Link from "next/link";
import { useAuth } from "../lib/auth-context";
import { requestJson, isStepUpCancelled } from "../lib/api-client";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

export function SessionReviews({ sessionId }: { sessionId?: string }) {
  const { user } = useAuth();
  const cache = useQueryClient();
  const [busy, wait] = useState(false);
  const [error, report] = useState(false);
  const list = useQuery({
    queryKey: ["sessionReviews", user?.tenantId, user?.userId],
    queryFn: ({ signal }) => requestJson("/work/reviews", ReviewListSchema, { signal, cache: "no-store" }),
    enabled: !!user,
    gcTime: 0,
    refetchInterval: 15000
  });
  async function save(body: object) {
    wait(true);
    report(false);
    try {
      await requestJson("/work/reviews", WorkResultSchema, { method: "POST", body: JSON.stringify(body) });
      await cache.invalidateQueries();
    } catch (error) {
      if (!isStepUpCancelled(error)) report(true);
    } finally {
      wait(false);
    }
  }
  return (
    <section className="space-y-3 rounded-lg border p-4 text-sm">
      <h2 className="text-lg font-semibold">Exceptional access</h2>
      <p>
        Restore a maintainer first where possible. Review one conversation and its files for up to 15 minutes from the
        request. The owner receives a notice. Another active administrator must approve when available.
      </p>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void save(Object.fromEntries(new FormData(e.currentTarget)));
        }}
      >
        <label>
          Session ID
          <Input name="sessionId" defaultValue={sessionId} required />
        </label>
        <label>
          Purpose
          <select name="purpose" className="block rounded-md border bg-surface p-2">
            <option value="incident">Investigate an incident</option>
            <option value="recovery">Recover work</option>
            <option value="compliance">Compliance review</option>
          </select>
        </label>
        <Button disabled={busy}>Request access</Button>
      </form>
      {(error || list.isError) && <p role="alert">Could not confirm access. Check your permissions and try again.</p>}
      {!list.isError &&
        list.data?.map((r) => (
          <div key={r.id} className="flex flex-wrap items-center gap-2 border-t pt-3 [overflow-wrap:anywhere]">
            <p>
              {r.who} · {r.purpose} · {r.sessionId} · {r.state} until {new Date(r.until).toLocaleTimeString()}
            </p>
            {r.mine && r.state === "approved" && (
              <Link className="underline" href={"/admin/sessions/" + encodeURIComponent(r.sessionId)}>
                Open session
              </Link>
            )}
            {!r.mine && r.state === "pending" ? (
              <>
                <Button disabled={busy} onClick={() => void save({ id: r.id, decision: "approve" })}>
                  Approve
                </Button>
                <Button variant="outline" disabled={busy} onClick={() => void save({ id: r.id, decision: "decline" })}>
                  Decline
                </Button>
              </>
            ) : (
              <Button variant="outline" disabled={busy} onClick={() => void save({ id: r.id, decision: "close" })}>
                {r.state === "pending" ? "Cancel request" : "Close access"}
              </Button>
            )}
          </div>
        ))}
    </section>
  );
}
