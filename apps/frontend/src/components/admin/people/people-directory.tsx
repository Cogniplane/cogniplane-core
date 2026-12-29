"use client";

import Link from "next/link";
import { useId, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {requestJson} from "../../../lib/api-client";
import {TeamDirectorySchema,type AdminUser} from "@cogniplane/shared-types";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { listAdminUsers } from "../../../lib/admin-api";
import { useAuth } from "../../../lib/auth-context";
import { DEV_MODE } from "../../../lib/dev-mode";
import { toErrorMessage } from "../../../lib/error-utils";
import { queryKeys } from "../../../lib/query-keys";
import { PILL_BLUE, PILL_GRAY } from "../../../lib/ui-tokens";
import {BulkInvite} from "./bulk-invite";
import { InvitationList } from "./invitation-list";
import { AddPersonButton } from "./add-person-dialog";
import { ACCOUNT_STATUS_INFO, accountStatusOf } from "./local-account.logic";
import { displayName } from "./person-access.logic";
import { PersonMonogram, RolePill } from "./person-header";
import { TenantMfaPolicy } from "./tenant-mfa-policy";

export function personHref(userId: string): string {
  return `/admin/users/${encodeURIComponent(userId)}`;
}

export function matchesPerson(user: AdminUser, search: string): boolean {
  const needle = search.trim().toLowerCase();
  if (!needle) return true;
  return [user.displayName, user.email, user.userId].some((field) => field?.toLowerCase().includes(needle));
}

function PersonRow({ user }: { user: AdminUser }) {
  const name = displayName(user);
  const secondary = user.displayName?.trim() ? user.email : null;
  const status = accountStatusOf(user);
  return (
    <li>
      <Link
        href={personHref(user.userId)}
        className="group -mx-2 flex items-center gap-3 rounded-md px-2 py-3 outline-none transition-colors hover:bg-surface-container-low focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <PersonMonogram user={user} size="sm" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold text-on-surface group-hover:underline group-hover:underline-offset-4">{name}</span>
          <span className="block truncate text-xs text-on-surface-variant">{secondary ?? user.userId}</span>
        </span>
        <span className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
          {status && status !== "active" ? <span className={PILL_GRAY}>{ACCOUNT_STATUS_INFO[status].label}</span> : null}
          {user.ownershipRequestedBy && <span className={PILL_BLUE}>Ownership review</span>}
          {user.isBetaTester ? <span className={PILL_BLUE}>Test user</span> : null}
          <RolePill role={user.role} />
        </span>
        <span aria-hidden="true" className="text-on-surface-faint transition-transform group-hover:translate-x-0.5">›</span>
      </Link>
    </li>
  );
}

export function PeopleDirectory() {
  const { user: me } = useAuth();
  // People join only when a manager adds them. A development build has no accounts.
  const canAdd = !DEV_MODE && (me?.role === "owner" || me?.role === "admin");
  const [search, setSearch] = useState("");
  const searchId = useId();
  const people = useQuery({ queryKey: queryKeys.admin.users(), queryFn: listAdminUsers, refetchInterval: canAdd ? 30_000 : false });
  const users = useMemo(() => people.data ?? [], [people.data]);
  const [team,setTeam]=useState("");
  const [status,setStatus]=useState("");
  const [role,setRole]=useState("");
  const teams=useQuery({queryKey:queryKeys.teams(me?.tenantId,me?.userId),queryFn:({signal})=>requestJson("/teams",TeamDirectorySchema,{signal}),enabled:!!me});
  const roster=teams.data?.teams.find(t=>t.teamId===team);
  const shown=users.filter(user=>matchesPerson(user,search)&&(!status||user.accountStatus===status)&&(!role||user.role===role)&&(!team||roster?.assignments.some(a=>a.userId===user.userId&&!a.pending&&a.duty==="member")));
  const testUsers = users.filter((user) => user.isBetaTester).length;

  return (
    <section aria-labelledby="people-heading" className="flex flex-col gap-4 pt-5">
      <div className="flex flex-col gap-3 border-b border-outline-variant pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 id="people-heading" className="text-xl font-semibold tracking-tight text-on-surface">People</h2>
          {people.data ? (
            <p className="mt-1 text-sm text-on-surface-variant">
              {users.length} {users.length === 1 ? "member" : "members"}
              {testUsers > 0 ? `, ${testUsers} with test access` : ""}. Open a person to see their activity and change their access.
            </p>
          ) : null}
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <Button asChild variant="outline" size="sm"><Link href="/teams">Teams</Link></Button>
          {canAdd&&<BulkInvite/>}
          {canAdd && me ? <AddPersonButton actor={{ userId: me.userId, role: me.role }} /> : null}
          <div className="w-full sm:w-72">
            <label htmlFor={searchId} className="sr-only">Search people</label>
            <Input
              id={searchId}
              type="search"
              placeholder="Search by name, email, or ID"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              disabled={!people.data}
            />
          </div>
        </div>
      </div>

      <div className="flex flex-wrap gap-4 text-sm">
      <label>Team <select className="bg-surface" value={team} onChange={e=>setTeam(e.target.value)}><option value="">All teams</option>{teams.data?.teams.map(t=><option key={t.teamId} value={t.teamId}>{t.name}</option>)}</select></label>
      <label>Status <select className="bg-surface" value={status} onChange={e=>setStatus(e.target.value)}><option value="">All statuses</option>{Object.entries(ACCOUNT_STATUS_INFO).map(([key,value])=><option key={key} value={key}>{value.label}</option>)}</select></label>
      <label>Role <select className="bg-surface" value={role} onChange={e=>setRole(e.target.value)}><option value="">All roles</option><option>owner</option><option>admin</option><option>member</option></select></label></div>
      {canAdd && me && <InvitationList actor={me} search={search} />}
      {people.isPending ? (
        <div role="status" aria-label="Loading people" className="flex flex-col gap-3">
          {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-12" />)}
        </div>
      ) : null}

      {people.isError ? (
        <div role="alert" className="flex flex-col gap-3 rounded-lg bg-surface-container-low p-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-danger">Could not load people. {toErrorMessage(people.error, "")}</p>
          <Button variant="outline" size="sm" onClick={() => void people.refetch()}>Retry</Button>
        </div>
      ) : null}

      {people.data && users.length === 0 ? (
        <p className="py-6 text-sm text-on-surface-faint">
          {canAdd ? "No one is here yet. Invite a person to join this workspace." : "No one has signed in yet. People appear here after their first sign-in."}
        </p>
      ) : null}

      {people.data && users.length > 0 ? (
        shown.length === 0 ? (
          <p role="status" className="py-6 text-sm text-on-surface-variant">{search.trim() ? `No current member matches "${search.trim()}".` : "No current member matches these filters."}</p>
        ) : (
          <ul aria-label="People" className="divide-y divide-outline-variant">
            {shown.map((user) => <PersonRow key={user.userId} user={user} />)}
          </ul>
        )
      ) : null}

      {canAdd && me ? <TenantMfaPolicy actorRole={me.role === "owner" ? "owner" : "admin"} /> : null}
    </section>
  );
}
