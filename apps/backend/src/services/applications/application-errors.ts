import type { PoolClient } from "pg";

import { currentRole, isManager, lockTenantMembership, type ManagerActor } from "../member-authority.js";

export class ApplicationDomainError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "ApplicationDomainError";
  }
}

/**
 * The refusal of the two-person rule (D19). `others` are the managers who may
 * approve instead. A manager without a dataset grant still counts, so an
 * approval waits for the grant: else a data owner could approve alone by not
 * giving access to anyone. The message then says what to do.
 */
export function selfApprovalError(rule: string, others: readonly { reads_all: boolean }[]): ApplicationDomainError {
  const needsGrant = others.length > 0 && !others.some((other) => other.reads_all);
  return new ApplicationDomainError(
    403,
    "self_approval_forbidden",
    needsGrant
      ? `${rule} No other owner or admin has access to its restricted datasets. A data owner must give one of them access first.`
      : rule
  );
}

/**
 * Reads the role and the session of the actor again, under the membership lock
 * (member-authority.ts). Call it first in the transaction: the route checked
 * them before this transaction could wait for a lock.
 */
export async function assertLiveManagerInTx(client: PoolClient, tenantId: string, actor: ManagerActor): Promise<void> {
  await lockTenantMembership(client, tenantId);
  if (!isManager(await currentRole(client, tenantId, actor))) {
    throw new ApplicationDomainError(
      403,
      "forbidden",
      "Only an active owner or admin with a current session can do this. Sign in again if your account changed."
    );
  }
}
