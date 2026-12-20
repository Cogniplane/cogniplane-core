import type { WorkOS } from "@workos-inc/node";

import type { Pool } from "../../lib/db.js";
import { withTransaction } from "../../lib/db.js";
import { uuidv7 } from "../../lib/uuid.js";
import { lockTenantMembership } from "../member-authority.js";
import { assertMemberNotRemoved } from "../tenant-member-removal.js";

/** Checks whether migration 111's `owner_notice_pending` column exists (safe for rolling upgrades and staged-migration tests). */
export async function hasOwnerNoticePendingColumn(
  client: { query: Pool["query"] }
): Promise<boolean> {
  const res = await client.query<{ ok: number }>(
    `SELECT 1 AS ok
     FROM pg_attribute
     WHERE attrelid = 'public.tenant_memberships'::regclass
       AND attname = 'owner_notice_pending'
       AND NOT attisdropped
     LIMIT 1`
  );
  return res.rowCount !== null && res.rowCount > 0;
}

/**
 * Raised when the email on an incoming WorkOS login already belongs to a
 * different WorkOS identity. The login cannot proceed without taking over that
 * account, so the route answers 409.
 */
export class WorkOsEmailConflictError extends Error {
  readonly email: string;

  constructor(email: string) {
    super(`Email already bound to a different WorkOS identity: ${email}`);
    this.name = "WorkOsEmailConflictError";
    this.email = email;
  }
}

/**
 * Raised when a WorkOS login resolves to a tenant whose members do not sign
 * in through WorkOS. The provisioning transaction rolls back, so nothing is
 * written (docs/architecture/auth.md).
 */
export class WrongLoginTypeError extends Error {
  readonly organizationId: string;

  constructor(organizationId: string) {
    super(`The tenant of WorkOS organization ${organizationId} does not use WorkOS login`);
    this.name = "WrongLoginTypeError";
    this.organizationId = organizationId;
  }
}

export class WorkOsOwnerBootstrapError extends Error {
  constructor() {
    super("The first member must have the WorkOS admin role.");
    this.name = "WorkOsOwnerBootstrapError";
  }
}

/**
 * The tenant's own RBAC is authoritative once a membership exists. WorkOS seeds
 * the role at first provisioning only — re-applying the org role slug on every
 * login would undo an in-app demotion (a revoked admin returns at next login)
 * and silently reverse an in-app promotion. Role changes after provisioning go
 * through PUT /tenant/members/:userId/role.
 */
export function resolveTenantMembershipRole(input: {
  existingRole: string | null;
  isFirstMember: boolean;
  workosRoleSlug: string | null | undefined;
}): "owner" | "admin" | "member" {
  if (input.existingRole === "owner" || input.existingRole === "admin" || input.existingRole === "member") {
    return input.existingRole;
  }

  if (input.isFirstMember) {
    if (input.workosRoleSlug !== "admin") throw new WorkOsOwnerBootstrapError();
    return "owner";
  }

  return input.workosRoleSlug === "admin" ? "admin" : "member";
}

export type WorkOsOrganizationResolution =
  | {
      status: "resolved";
      organizationId: string;
      organizationName: string;
      roleSlug: string | null;
    }
  | { status: "selection_required"; organizations: Array<{ id: string; name: string }> }
  | { status: "no_organization" };

/**
 * A WorkOS organization hint is authoritative only when it matches an actual
 * membership. Without a hint, a single membership is unambiguous; multiple
 * memberships require the user to restart login with an explicit organization
 * rather than silently selecting WorkOS's first result.
 */
export async function resolveWorkOsOrganization(
  workos: WorkOS,
  input: { workosUserId: string; organizationIdHint: string | null | undefined }
): Promise<WorkOsOrganizationResolution> {
  const memberships = await workos.userManagement.listOrganizationMemberships({
    userId: input.workosUserId,
    statuses: ["active"]
  });

  if (!input.organizationIdHint && memberships.data.length > 1) {
    const organizations = await Promise.all(
      memberships.data.map(async (membership) => {
        const organization = await workos.organizations.getOrganization(
          membership.organizationId
        );
        return { id: organization.id, name: organization.name };
      })
    );
    return { status: "selection_required", organizations };
  }

  const membership = input.organizationIdHint
    ? memberships.data.find((m) => m.organizationId === input.organizationIdHint)
    : memberships.data[0];

  if (!membership) {
    return { status: "no_organization" };
  }

  const organization = await workos.organizations.getOrganization(membership.organizationId);
  return {
    status: "resolved",
    organizationId: organization.id,
    organizationName: organization.name,
    roleSlug: membership.role?.slug ?? null
  };
}

export interface ProvisionedTenantIdentity {
  tenantId: string;
  userId: string;
  role: "owner" | "admin" | "member";
  previousRole: string | undefined;
  isFirstMember: boolean;
  needsOwnerNotice: boolean;
}

/**
 * Upserts the tenant, user, and membership rows for a WorkOS login. The whole
 * upsert runs in a single transaction, under the tenant's membership lock, to
 * prevent race conditions in first-member owner promotion and with member
 * removal. Throws MemberRemovedError for a user that the tenant removed.
 */
export async function provisionTenantIdentity(
  db: Pool,
  input: {
    organizationId: string;
    organizationName: string;
    workosUserId: string;
    email: string;
    displayName: string;
    workosRoleSlug: string | null;
  }
): Promise<ProvisionedTenantIdentity> {
  return withTransaction(db, async (client) => {
    // First sign-ins share both workos_org_id and slug. Serialize before the
    // INSERT so neither unique index can race another first sign-in. A
    // refused bootstrap rolls back before an authorized admin retries.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('workos:organization:' || $1))`, [input.organizationId]);
    // tenant_name is set on INSERT only. The owner renames the tenant through
    // PUT /tenant; re-applying the WorkOS org name at each sign-in would revert
    // that rename. A later rename in WorkOS therefore does not sync.
    //
    // DO NOTHING, not DO UPDATE: the sign-in takes no lock on an existing
    // tenant row. Manager changes take the tenant's membership lock first and
    // can then lock the tenant row (FOR SHARE in
    // LocalAccountService.createMemberInTransaction, UPDATE in the MFA policy
    // change), so a row lock here, before the membership lock below, could
    // deadlock with them. The organization lock above serializes first
    // sign-ins before either can insert the tenant.
    await client.query(
      `INSERT INTO tenants (tenant_id, tenant_name, slug, workos_org_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (workos_org_id) DO NOTHING`,
      [uuidv7(), input.organizationName, input.organizationId.toLowerCase(), input.organizationId]
    );
    const tenantResult = await client.query(
      `SELECT tenant_id, login_type FROM tenants WHERE workos_org_id = $1`,
      [input.organizationId]
    );
    // Only the tenant deletion command deletes a tenant, so the row is there
    // unless that command ran in between.
    if (!tenantResult.rows[0]) throw new Error("The tenant of this WorkOS organization was deleted during sign-in.");
    const tenantId = tenantResult.rows[0].tenant_id as string;
    // A throw here rolls back every write of this login.
    if (tenantResult.rows[0].login_type !== "workos") {
      throw new WrongLoginTypeError(input.organizationId);
    }

    // The tenant's membership lock, which every manager change takes first
    // (services/member-authority.ts). Under it, a sign-in and a member removal
    // or role change run one at a time, and concurrent first sign-ins count
    // the members one at a time. Taken before the email lock below, in the
    // same order as local member creation.
    await lockTenantMembership(client, tenantId);

    // `users` is unique on BOTH workos_user_id and email, but the upsert below
    // can only name one conflict target. A WorkOS user that was deleted and
    // re-created reuses the email under a new workos_user_id, so the INSERT
    // conflicts on the email constraint the ON CONFLICT clause does not cover
    // and raises 23505 — a 500 on a legitimate login.
    //
    // Serialize on the email key before touching the row. An advisory lock, not
    // SELECT ... FOR UPDATE: FOR UPDATE locks nothing when it matches no rows,
    // so two concurrent first-logins would both fall through to the INSERT. The
    // lock is transaction-scoped and releases on commit or rollback. The key is
    // computed by Postgres, the same way as the users.email_key column, so
    // every login path locks the same value for one person.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('users:email_key:' || lower(btrim($1))))`, [
      input.email
    ]);

    // Match on users.email_key (lowercase, trimmed), which is also the unique
    // key, so 'Alice@example.com' finds the row of 'alice@example.com'.
    const emailOwner = await client.query(
      `SELECT user_id, workos_user_id, auth_source FROM users WHERE email_key = lower(btrim($1)) LIMIT 1`,
      [input.email]
    );
    const emailOwnerRow = emailOwner.rows[0] as
      | { user_id: string; workos_user_id: string | null; auth_source?: string }
      | undefined;

    // The email row is ours only when it is already bound to this WorkOS
    // identity. Any other row is refused, also one with workos_user_id NULL:
    // binding such a row would hand its data to whoever signs in with that
    // email, without proof that the email is verified or that the row belongs
    // to this organization's tenant. Local users (auth_source 'local') always
    // have workos_user_id NULL. See docs/architecture/auth.md.
    if (
      emailOwnerRow &&
      (emailOwnerRow.auth_source === "local" || emailOwnerRow.workos_user_id !== input.workosUserId)
    ) {
      throw new WorkOsEmailConflictError(input.email);
    }

    // The code updates an existing email row in place and does not re-insert it.
    // The INSERT below would conflict on the email constraint, which its ON
    // CONFLICT target does not cover.
    const userId = emailOwnerRow
      ? ((
          await client.query(
            `UPDATE users
             SET workos_user_id = $2, display_name = $3, updated_at = NOW()
             WHERE user_id = $1
             RETURNING user_id`,
            [emailOwnerRow.user_id, input.workosUserId, input.displayName]
          )
        ).rows[0].user_id as string)
      : ((
          await client.query(
            `INSERT INTO users (user_id, email, display_name, workos_user_id)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (workos_user_id) DO UPDATE SET
               email = EXCLUDED.email,
               display_name = EXCLUDED.display_name,
               updated_at = NOW()
             RETURNING user_id`,
            [uuidv7(), input.email, input.displayName, input.workosUserId]
          )
        ).rows[0].user_id as string);

    // A removal by the tenant lasts: WorkOS does not admit the user again
    // (services/tenant-member-removal.ts). Checked under the membership lock,
    // so a removal that commits first is seen, and one that starts later waits
    // for this sign-in and then deletes its membership.
    await assertMemberNotRemoved(client, tenantId, userId);

    // Count members before the membership upsert. Concurrent first logins
    // to one tenant wait for each other on the membership lock above, so only
    // one of them sees zero.
    const memberCount = await client.query(
      `SELECT COUNT(*) AS cnt FROM tenant_memberships WHERE tenant_id = $1`,
      [tenantId]
    );
    const isFirstMember = Number(memberCount.rows[0].cnt) === 0;

    // The role of a new membership. An existing membership keeps its role
    // (resolveTenantMembershipRole), so the upsert never writes `role` on a
    // conflict: it returns the role as committed now. Reading the role first
    // and writing it back would undo a role change that commits in between:
    // ON CONFLICT DO UPDATE waits for the row and acts on its latest version,
    // a separate read does not. A removal cannot commit in between: it takes
    // the membership lock that this transaction holds.
    const newMemberRole = resolveTenantMembershipRole({
      existingRole: null,
      isFirstMember,
      workosRoleSlug: input.workosRoleSlug
    });
    const ownerNoticePending = !isFirstMember && (newMemberRole === "owner" || newMemberRole === "admin");
    const hasPendingCol = await hasOwnerNoticePendingColumn(client);
    const membership = hasPendingCol
      ? await client.query<{
          role: "owner" | "admin" | "member";
          inserted: boolean;
          owner_notice_pending: boolean;
        }>(
          `INSERT INTO tenant_memberships (tenant_id, user_id, role, owner_notice_pending)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (tenant_id, user_id) DO UPDATE SET
             updated_at = NOW()
           RETURNING role, (xmax = 0) AS inserted, owner_notice_pending`,
          [tenantId, userId, newMemberRole, ownerNoticePending]
        )
      : await client.query<{
          role: "owner" | "admin" | "member";
          inserted: boolean;
          owner_notice_pending?: boolean;
        }>(
          `INSERT INTO tenant_memberships (tenant_id, user_id, role)
           VALUES ($1, $2, $3)
           ON CONFLICT (tenant_id, user_id) DO UPDATE SET
             updated_at = NOW()
           RETURNING role, (xmax = 0) AS inserted`,
          [tenantId, userId, newMemberRole]
        );
    const { role, inserted, owner_notice_pending } = membership.rows[0]!;

    // An existing membership is unchanged, so its previous role is its role.
    return {
      tenantId,
      userId,
      role,
      previousRole: inserted ? undefined : role,
      isFirstMember,
      needsOwnerNotice: hasPendingCol
        ? Boolean(owner_notice_pending)
        : inserted && !isFirstMember && (role === "owner" || role === "admin")
    };
  });
}
