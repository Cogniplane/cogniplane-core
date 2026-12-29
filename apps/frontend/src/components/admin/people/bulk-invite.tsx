"use client";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { BulkInviteSchema, BulkResultsSchema } from "@cogniplane/shared-types";
import { queryKeys } from "../../../lib/query-keys";
import { requestJson, isStepUpCancelled } from "../../../lib/api-client";
import { Button } from "../../ui/button";
import { Dialog, DialogTrigger, DialogTitle, DialogContent, DialogDescription } from "../../ui/dialog";

export function parseEmails(text: string) {
  const values = text
    .split(/[\r\n,;]+/)
    .map((s) =>
      s
        .trim()
        .replace(/^"([^"]*)"$/, "$1")
        .toLowerCase()
    )
    .filter(Boolean);
  if (values[0] === "email") values.shift();
  return [...new Set(values)];
}
function BulkForm() {
  const [text, edit] = useState("");
  const [error, report] = useState("");
  const [results, show] = useState<ReturnType<typeof BulkResultsSchema.parse>>([]);
  const [busy, wait] = useState(false);
  const client = useQueryClient();
  const emails = parseEmails(text);
  const valid = BulkInviteSchema.safeParse({ emails }).success;
  async function send() {
    wait(true);
    report("");
    try {
      show(
        await requestJson("/tenant/members/bulk", BulkResultsSchema, {
          method: "POST",
          body: JSON.stringify({ emails })
        })
      );
      await client.invalidateQueries({ queryKey: queryKeys.admin.invitations() });
    } catch (error) {
      if (isStepUpCancelled(error)) return;
      report("Could not confirm delivery. Check Invitations before retrying.");
    } finally {
      wait(false);
    }
  }
  return (
    <div className="space-y-3 text-sm">
      <label>
        Paste addresses
        <textarea
          className="block w-full rounded-md border p-2"
          disabled={busy || !!results.length}
          rows={5}
          value={text}
          onChange={(e) => edit(e.target.value)}
        />
      </label>
      <label>
        Or upload CSV
        <input
          className="block w-full"
          disabled={busy || !!results.length}
          type="file"
          accept=".csv,text/csv"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            if (file.size > 65536) {
              report("Choose a file under 64 KB.");
              e.target.value = "";
              return;
            }
            report("");
            edit(await file.text());
          }}
        />
      </label>
      {text && !valid && <p role="alert">Enter 1 to 50 valid addresses. Use one email column.</p>}
      {valid && !results.length && (
        <>
          <ul>
            {emails.map((e) => (
              <li key={e}>{e} · Member</li>
            ))}
          </ul>
          <Button disabled={busy} onClick={() => void send()}>
            Invite {emails.length} as members
          </Button>
        </>
      )}
      {results.length > 0 && (
        <ul>
          {results.map((r) => (
            <li key={r.email}>
              {r.email} ·{" "}
              {r.reason === "invitation_exists"
                ? "Invitation already pending"
                : r.reason === "email_in_use"
                  ? "Address unavailable"
                  : r.status}
              {r.link && (
                <label>
                  {" "}
                  · Private invitation link
                  <input className="w-full" readOnly value={r.link} />
                </label>
              )}
            </li>
          ))}
        </ul>
      )}
      {!!results.length && (
        <Button
          variant="outline"
          onClick={() => {
            show([]);
            edit("");
            report("");
          }}
        >
          Start another batch
        </Button>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
export function BulkInvite() {
  return (
    <Dialog>
      <DialogTrigger className="text-sm underline">Invite several people</DialogTrigger>
      <DialogContent>
        <DialogTitle>Invite members</DialogTitle>
        <DialogDescription>
          Paste up to 50 addresses or choose a single-column CSV file. Duplicate addresses count once.
        </DialogDescription>
        <BulkForm />
      </DialogContent>
    </Dialog>
  );
}
