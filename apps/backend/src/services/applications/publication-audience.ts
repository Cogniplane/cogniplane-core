import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { PublicationReview } from "@cogniplane/shared-types";
import { teamTreeSql } from "../project-access.js";
import { manager } from "./work-access.js";

// Epoch zero preserves the original membership key for existing approvals.
export const readerMembershipSql = `extract(epoch FROM m.created_at)::text ||
  CASE WHEN a.audience_epoch=0 THEN '' ELSE '/' || a.audience_epoch::text END`;

// Older workers and readers compare only the membership key. Including the
// assignment here makes their comparison fail closed during a rolling upgrade.
const teamMembershipSql = `(${readerMembershipSql}) || '/team/' || ta.assignment_id::text`;

// Both the approval and the current assignment must match. A manager
// assignment, pending seat or later rejoin cannot satisfy this condition.
// c is the immutable contract. m and a are the reader's membership and account.
const readerRecordSql = `jsonb_array_elements(c.terms->'readers') WITH ORDINALITY r(reader,idx)`;
const readerMatchSql = `a.status='active' AND c.terms->'readerMemberships'->>(r.idx::int-1)=
  CASE WHEN c.terms ? 'team' THEN (
    SELECT ${teamMembershipSql} FROM team_assignments ta
    WHERE ta.tenant_id=c.tenant_id AND ta.team_id=c.terms->'team'->>'teamId'
      AND ta.user_id=m.user_id AND ta.duty='member' AND NOT ta.pending
  ) ELSE ${readerMembershipSql} END`;

// Only the last decision completes review. Pending or rejected proposals
// cannot replace a signed contract. Never fall back past a stale approval.
export const approvedContractSql = `EXISTS (
  SELECT FROM application_publication_decisions d
   WHERE d.tenant_id=c.tenant_id AND d.contract_id=c.contract_id
     AND d.kind IN ('audience','solo') AND d.outcome='approve')`;

// Source withdrawal retires the signed rule even before its first run.
// An individual withdrawal only hides that edition.
export const sourceNotRetiredSql = `NOT EXISTS (SELECT FROM application_publication_withdrawals w
          WHERE w.tenant_id=c.tenant_id AND w.dataset_id=c.terms->'candidate'->>'datasetId'
            AND w.through_version IS NOT NULL AND (
              w.impact->'affectedReports' @> jsonb_build_array(
                jsonb_build_object('applicationId',c.application_id,'approvedRevision',c.revision))
              OR w.impact->'affectedReports' @> jsonb_build_array(
                jsonb_build_object('applicationId',c.application_id,'latestRevision',c.revision))))`;

// A continuing rule is a deliberate grant of history. Each signed change
// of rule starts a new history, including switches to or from fixed lists.
const rule = "c.terms->'team'->>'mode'";
export const historyScopeSql = `CASE WHEN ${rule} IS NOT NULL THEN
  jsonb_build_array(c.terms->'team'->>'teamId',${rule})::text ELSE 'fixed' END`;
const continuingSeatSql = `ta.tenant_id=c.tenant_id AND ta.duty='member' AND NOT ta.pending
  AND ta.report_epoch=a.audience_epoch AND a.status='active'
  AND (NOT EXISTS (SELECT FROM application_audience_closures cl
        WHERE cl.tenant_id=c.tenant_id AND cl.contract_id=c.contract_id)
    OR EXISTS (SELECT FROM application_closed_audience_seats s
        WHERE s.tenant_id=c.tenant_id AND s.contract_id=c.contract_id
          AND s.assignment_id=ta.assignment_id AND s.report_epoch=ta.report_epoch))
  AND ta.team_id IN (${teamTreeSql("c.tenant_id", "c.terms->'team'->>'teamId'", rule + "='subteams'")})`;

export const readerEligibleSql = `CASE WHEN ${rule} IS NOT NULL THEN EXISTS (
  SELECT FROM team_assignments ta WHERE ta.user_id=m.user_id AND ${continuingSeatSql}
) ELSE EXISTS (
  SELECT FROM ${readerRecordSql} WHERE r.reader->>'userId'=m.user_id AND ${readerMatchSql}
) END`;

export const continuingReadersSql = `SELECT DISTINCT c.contract_id,ta.user_id FROM contracts c
  JOIN team_assignments ta ON ta.tenant_id=c.tenant_id
  JOIN accounts a ON a.tenant_id=ta.tenant_id AND a.user_id=ta.user_id
  WHERE ${rule} IS NOT NULL AND ${continuingSeatSql}`;

// Keep every qualifying assignment. A reader can belong to several subteams.
export async function continuingSeats(client: PoolClient, tenantId: string, contractId: string) {
  return (
    await client.query<{ assignment_id: string; user_id: string; report_epoch: number }>(
      `SELECT ta.assignment_id,ta.user_id,ta.report_epoch FROM application_publication_contracts c
       JOIN team_assignments ta ON ta.tenant_id=c.tenant_id
       JOIN accounts a ON a.tenant_id=ta.tenant_id AND a.user_id=ta.user_id
       WHERE c.tenant_id=$1 AND c.contract_id=$2 AND ${rule} IS NOT NULL AND ${continuingSeatSql}
       ORDER BY ta.user_id,ta.assignment_id`,
      [tenantId, contractId]
    )
  ).rows;
}

// Moving a branch out of scope ends its grants even if it later moves back.
// Assignment deletion cascades separately. Renewal changes the report epoch.
export async function removeDepartedSeats(client: PoolClient, tenantId: string, teamId: string) {
  await client.query(
    `DELETE FROM application_closed_audience_seats s USING application_publication_contracts c, team_assignments ta
     WHERE s.tenant_id=$1 AND c.tenant_id=s.tenant_id AND c.contract_id=s.contract_id AND ${rule}='subteams'
       AND ta.tenant_id=s.tenant_id AND ta.assignment_id=s.assignment_id
       AND ta.team_id IN (${teamTreeSql("$1", "$2")})
       AND ta.team_id NOT IN (${teamTreeSql("c.tenant_id", "c.terms->'team'->>'teamId'")})`,
    [tenantId, teamId]
  );
}

export async function activeTeamReaders(client: PoolClient, tenantId: string, contractId: string) {
  return (await teamReadersByContract(client, tenantId, [contractId])).get(contractId) ?? [];
}

export async function teamReadersByContract(client: PoolClient, tenantId: string, contractIds: string[]) {
  const readers = new Map<string, string[]>();
  if (!contractIds.length) return readers;
  const { rows } = await client.query<{ contract_id: string; user_id: string }>(
    `WITH contracts AS (SELECT * FROM application_publication_contracts WHERE tenant_id=$1 AND contract_id=ANY($2::text[]))
     SELECT c.contract_id,m.user_id FROM contracts c
      CROSS JOIN LATERAL ${readerRecordSql}
      JOIN tenant_memberships m ON m.tenant_id=c.tenant_id AND m.user_id=r.reader->>'userId'
      JOIN accounts a ON a.tenant_id=m.tenant_id AND a.user_id=m.user_id
     WHERE ${rule} IS NULL AND ${readerMatchSql}
     UNION ALL SELECT contract_id,user_id FROM (${continuingReadersSql}) live ORDER BY user_id`,
    [tenantId, contractIds]
  );
  for (const row of rows) {
    const ids = readers.get(row.contract_id) ?? [];
    ids.push(row.user_id);
    readers.set(row.contract_id, ids);
  }
  return readers;
}

type Team = PublicationReview["teams"][number];

// Only organization managers have directory access across subteams.
// Hash all contributing assignments, including overlapping paths, once per reader.
export async function publicationTeams(
  client: PoolClient,
  tenantId: string,
  submitter: { userId: string; role: string },
  teamId?: string
) {
  const { rows } = await client.query<{
    teamId: string;
    name: string;
    readerIds: string[];
    memberships: string[];
    mode: Team["mode"] | null;
  }>(
    `WITH seats AS (
      SELECT t.team_id,t.name,scope.mode,m.user_id,
        CASE WHEN scope.mode IS NULL THEN min(${teamMembershipSql})
         ELSE scope.mode || '/' || string_agg(${teamMembershipSql},',' ORDER BY ta.assignment_id) END AS membership
      FROM teams t CROSS JOIN (VALUES(NULL::text),('continuing'),('subteams')) scope(mode)
      JOIN team_assignments ta ON ta.tenant_id=t.tenant_id AND ta.duty='member' AND NOT ta.pending
        AND (ta.team_id=t.team_id OR (scope.mode='subteams' AND ta.team_id IN (${teamTreeSql("$1", "t.team_id")})))
      JOIN tenant_memberships m ON m.tenant_id=t.tenant_id AND m.user_id=ta.user_id
      JOIN accounts a ON a.tenant_id=m.tenant_id AND a.user_id=m.user_id
      WHERE t.tenant_id=$1 AND ($4::text IS NULL OR t.team_id=$4) AND a.status='active'
        AND (scope.mode IS NULL OR ta.report_epoch=a.audience_epoch)
        AND ($2 OR (scope.mode IS DISTINCT FROM 'subteams' AND EXISTS (
          SELECT FROM team_assignments managed WHERE managed.tenant_id=t.tenant_id
          AND managed.team_id=t.team_id AND managed.user_id=$3 AND managed.duty='manager')))
      GROUP BY t.team_id,t.name,scope.mode,m.user_id
    )
    SELECT team_id AS "teamId",name,mode,array_agg(user_id ORDER BY user_id) AS "readerIds",
      array_agg(membership ORDER BY user_id) AS memberships FROM seats
    GROUP BY team_id,name,mode HAVING count(*) BETWEEN 1 AND 100 ORDER BY lower(name),team_id,mode NULLS FIRST`,
    [tenantId, manager(submitter.role), submitter.userId, teamId ?? null]
  );
  return rows.map(({ mode, ...row }) => {
    const rosterHash = createHash("sha256")
      .update(JSON.stringify([tenantId, row]))
      .digest("hex");
    const team: Team = {
      teamId: row.teamId,
      name: row.name,
      readerIds: row.readerIds,
      rosterHash,
      ...(mode && { mode })
    };
    return { team, memberships: row.memberships };
  });
}
