import { parseRequestInput } from "../../lib/route-validation.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import {
  AdminUserEnvelopeSchema,
  AdminUsersListResponseSchema
} from "@cogniplane/shared-types";

import { serialize } from "../../lib/serialize-response.js";
import { adminAuditEvent, respondAdminNotFound, withAdmin } from "../../lib/admin-guard.js";
import { adminIdSchema, respondAdminMutationError } from "./admin-route-helpers.js";
import type { AuditEventStore } from "../../services/audit-event-store.js";
import type { TenantMemberStore } from "../../services/tenant-member-store.js";
import type { AppDependencies } from "../../app-dependencies.js";

const userIdParamsSchema = z.object({ userId: adminIdSchema });
const setBetaTesterBodySchema = z.object({
  isBetaTester: z.boolean()
});

export type AdminUserRouteStores = {
  tenantMembers: Pick<TenantMemberStore, "listTenantMembers" | "setUserBetaTester">;
  auditEvents: Pick<AuditEventStore, "create">;
};

/** The user routes' dependencies, taken from the app dependencies they use. */
export function buildAdminUserRouteStores(
  deps: Pick<AppDependencies, "tenantMembers" | "auditEvents">
): AdminUserRouteStores {
  return { tenantMembers: deps.tenantMembers, auditEvents: deps.auditEvents };
}

export async function registerAdminUserRoutes(
  app: FastifyInstance,
  stores: AdminUserRouteStores
): Promise<void> {
  app.get("/admin/users", withAdmin(app, async (request) => {
    const users = await stores.tenantMembers.listTenantMembers(request.auth.tenantId);
    return serialize(AdminUsersListResponseSchema, { users });
  }));

  app.post("/admin/users/:userId/set-beta-tester", withAdmin(app, async (request, reply) => {
    const paramsResult = parseRequestInput(reply, userIdParamsSchema, request.params);
    if (!paramsResult.ok) {
      return paramsResult.response;
    }

    const bodyResult = parseRequestInput(reply, setBetaTesterBodySchema, request.body);
    if (!bodyResult.ok) {
      return bodyResult.response;
    }

    try {
      const user = await stores.tenantMembers.setUserBetaTester(
        request.auth.tenantId,
        paramsResult.value.userId,
        bodyResult.value.isBetaTester,
        (member) => adminAuditEvent(request, "admin.user.beta_tester_updated", {
          targetUserId: member.userId,
          isBetaTester: member.isBetaTester
        })
      );

      if (!user) {
        return respondAdminNotFound(reply, "user_not_found");
      }

      return serialize(AdminUserEnvelopeSchema, { user });
    } catch (error) {
      return respondAdminMutationError(reply, error, "Failed to update user beta tester status.");
    }
  }));
}
