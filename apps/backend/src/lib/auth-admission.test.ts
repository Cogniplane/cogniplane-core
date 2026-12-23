import { describe, expect, test } from "vitest";

import type { TenantAuthState } from "../services/tenant-member-store.js";
import { checkAuthAdmission } from "./auth-admission.js";

const ACTIVE: TenantAuthState = { role: "member", accountStatus: "active", securityVersion: 4 };

describe("checkAuthAdmission", () => {
  test.each(["owner", "admin", "member"] as const)("admits an active %s whose token has the current security version", (role) => {
    expect(checkAuthAdmission({ ...ACTIVE, role }, 4)).toEqual({ ok: true, role, securityVersion: 4 });
  });

  test("admits security version zero", () => {
    expect(checkAuthAdmission({ ...ACTIVE, securityVersion: 0 }, 0)).toEqual({ ok: true, role: "member", securityVersion: 0 });
  });

  test.each([
    ["an older security version", ACTIVE, 3],
    ["a newer security version", ACTIVE, 5],
    ["no security version", ACTIVE, undefined],
    ["the current version of an account not set up yet", { ...ACTIVE, accountStatus: "pending_setup" }, 4],
    ["the current version of a disabled account", { ...ACTIVE, accountStatus: "disabled" }, 4],
    ["the current version of a removed account", { ...ACTIVE, accountStatus: "removed" }, 4]
  ] as const)("refuses a token with %s", (_case, state, sv) => {
    expect(checkAuthAdmission(state, sv)).toEqual({ ok: false, error: "session_revoked" });
  });

  test("a missing membership is not_a_member, whatever version the token has", () => {
    expect(checkAuthAdmission(null, 4)).toEqual({ ok: false, error: "not_a_member" });
    expect(checkAuthAdmission(null, undefined)).toEqual({ ok: false, error: "not_a_member" });
  });
});
