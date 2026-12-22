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
