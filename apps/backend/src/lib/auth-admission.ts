import type { TenantAuthState } from "../services/tenant-member-store.js";

export type AuthAdmissionError = "not_a_member" | "session_revoked";

export type AuthAdmission =
  | { ok: true; role: TenantAuthState["role"]; securityVersion: number }
  | { ok: false; error: AuthAdmissionError };

/**
 * Decides whether a token for this membership may act. Shared by the request
 * middleware and `/auth/refresh`, so a session that one refuses the other
 * cannot renew. See docs/architecture/auth.md.
 *
 * The account must be active, and the token must carry the account's current
 * security version. Every security change (password change, reset, disable,
 * removal, sign out everywhere) increments it, which ends older sessions. A
 * token without `sv` is refused.
 */
export function checkAuthAdmission(state: TenantAuthState | null, sv: number | undefined): AuthAdmission {
  if (!state) return { ok: false, error: "not_a_member" };
  if (state.accountStatus !== "active" || sv !== state.securityVersion) {
    return { ok: false, error: "session_revoked" };
  }
  return { ok: true, role: state.role, securityVersion: state.securityVersion };
}
