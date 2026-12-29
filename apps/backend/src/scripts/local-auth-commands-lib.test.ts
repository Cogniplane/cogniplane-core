import { describe, expect, test } from "vitest";

import { operatorSandboxes, parseBootstrapArguments, parseEmailArguments, parseRecoverOwnerArguments } from "./local-auth-commands-lib.js";

describe("operator command arguments", () => {
  test("bootstrap reads the tenant name, owner email, and optional owner name", () => {
    expect(parseBootstrapArguments(["--tenant-name", " Acme ", "--owner-email", "ceo@acme.test"])).toEqual({
      tenantName: "Acme", ownerEmail: "ceo@acme.test", ownerName: null
    });
    expect(parseBootstrapArguments(["--owner-email", "a@b.co", "--tenant-name", "X", "--owner-name", "Ann"]).ownerName).toBe("Ann");
  });

  test.each([
    ["no arguments", []],
    ["a missing email", ["--tenant-name", "Acme"]],
    ["an unknown flag", ["--tenant-name", "Acme", "--owner-email", "a@b.co", "--dry-run", "yes"]],
    ["a repeated flag", ["--tenant-name", "Acme", "--tenant-name", "Other", "--owner-email", "a@b.co"]],
    ["a flag as a value", ["--tenant-name", "--owner-email", "a@b.co"]]
  ])("bootstrap refuses %s", (_case, argv) => {
    expect(() => parseBootstrapArguments(argv)).toThrow(/Usage: auth:bootstrap/);
  });

  test("address changes and releases need distinct confirmations and an exact version", () => {
    const base = ["--tenant-id", "t", "--user-id", "u", "--email", "a@b.co", "--version", "2"];
    const verify = ["--verified-email", "b@c.co", "--confirm", "identity-and-mailbox"];
    const release = ["--confirm", "release-removed"];
    expect(parseEmailArguments([...base, ...verify])).toMatchObject({ action: "verify", expectedVersion: 2, verifiedEmail: "b@c.co" });
    expect(parseEmailArguments([...base, ...release])).toMatchObject({ action: "release" });
    for (const invalid of [base, [...base, ...verify.slice(0, 2), ...release], [...base.slice(0, -1), "-1", ...verify]]) {
      expect(() => parseEmailArguments(invalid)).toThrow(/Usage: auth:email/);
    }
  });

  test("recover-owner needs both the tenant and the email", () => {
    expect(parseRecoverOwnerArguments(["--tenant-id", "t1", "--email", "o@t.co"])).toEqual({ tenantId: "t1", email: "o@t.co" });
    expect(() => parseRecoverOwnerArguments(["--tenant-id", "t1"])).toThrow(/Usage: auth:recover-owner/);
  });
});

describe("operator sandbox kills", () => {
  const limits = { E2B_NETWORK_REQUEST_TIMEOUT_MS: 5_000, E2B_NETWORK_CONFIRM_TIMEOUT_MS: 20_000 };

  test("kill nothing without E2B_API_KEY, and use the E2B kill with it", () => {
    expect(operatorSandboxes({ ...limits, E2B_API_KEY: undefined })).toBeNull();
    expect(operatorSandboxes({ ...limits, E2B_API_KEY: "e2b-test-key" })).toEqual({ destroySandbox: expect.any(Function) });
  });
});
