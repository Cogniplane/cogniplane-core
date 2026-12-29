import { describe, expect, test } from "vitest";
import {
  authDestination, authHref, invitationDestination, resolveDestination, roleDecisions, explainWork,
  SubmitPublicationSchema, UpsertDatasetGrantRequestSchema
} from "./index.js";

describe("workspace return destinations", () => {
  test.each([
    ["/?session=abc&code=opaque", "/?session=abc"],
    ["/applications/sales?run=abc", "/applications/sales?run=abc"],
    ["/reports/year/periods/q1?token=ignored", "/reports/year/periods/q1"],
    ["/teams?team=west", "/teams?team=west"],
    ["/access?team=a&team=b", "/access"],
    ["/projects?project=sales&view=people", "/projects?project=sales&view=people"],
    ["/artifacts?type=csv&type=pdf&q=", "/artifacts?type=csv&type=pdf"],
    ["/admin/artifacts?q=report&tag=%0A", "/admin/artifacts?q=report"],
    ["/admin/token-usage?budget=t1", "/admin/token-usage?budget=t1"],
    ["/admin/users?budget=t1&tab=active", "/admin/users?tab=active"],
    ["/settings/capabilities?tab=skills", "/settings/capabilities?tab=skills"]
  ])("keeps only the page's selections for %s", (input, expected) => {
    expect(resolveDestination(input)).toBe(expected);
    expect(invitationDestination(input)).toBe(input === expected ? expected : null);
  });

  test("rejects invalid and ambiguous invitations and bounds the encoded return path", () => {
    for (const path of ["", "//example.org", "/auth/invite", "/projects#token", "/teams\\x", "/" + "a".repeat(2048),
      "/artifacts?q=" + "é".repeat(400)]) {
      expect(resolveDestination(path)).toBe("/");
      expect(invitationDestination(path)).toBeNull();
    }
    expect(authDestination(null)).toBe("/");
    expect(authDestination(new URLSearchParams("returnTo=/teams&returnTo=/projects"))).toBe("/");
    expect(authHref("/login", "/")).toBe("/login");
    const target = "/reports/year/periods/q1";
    const url = new URL(authHref("/auth/forgot-password", target), "https://workspace.example");
    expect(url.pathname).toBe("/auth/forgot-password");
    expect(authDestination(url.searchParams)).toBe(target);
  });
});

describe("shared work", () => {
  test("explains project roles and limits edits by resource and archive state", () => {
    const decisions = roleDecisions("owner", true, "owner", "project");
    expect(explainWork({ resource: { tenantId: "org", kind: "project", id: "sales" }, decisions }))
      .toEqual(["Open · project owner", "Share · project owner"]);
    expect(roleDecisions("owner", false, "owner", "project").map(d => d.action)).toEqual(["open", "share", "edit"]);
    expect(roleDecisions("editor", false, "team", "file").map(d => d.action)).toEqual(["open", "edit"]);
    expect(roleDecisions("editor", false, "team", "skill")).toEqual([{ action: "open", via: "team" }]);
    expect(roleDecisions("viewer", false, "project", "project")).toEqual([{ action: "open", via: "project" }]);
    expect(UpsertDatasetGrantRequestSchema.safeParse({ userId: "alice", canSubmit: true }).success).toBe(false);
    expect(UpsertDatasetGrantRequestSchema.safeParse({ userId: "alice", canBuild: true, canSubmit: true }).success).toBe(true);
  });

  test("requires independent review for team audiences and permitted distribution options", () => {
    const report = {
      title: "Report", definition: "Sales", labels: ["Total"], readerIds: ["alice"], classification: "restricted",
      policy: "independent", releaseId: "r", candidateHash: "a".repeat(64), expectedRevision: 0
    };
    const team = { teamId: "sales", rosterHash: "b".repeat(64), mode: "continuing" };
    const accepts = (fields: object) => SubmitPublicationSchema.safeParse({ ...report, ...fields }).success;
    expect(accepts({ team, permissions: ["inbox"] })).toBe(true);
    expect(accepts({ policy: "sole_owner_self_only" })).toBe(true);
    for (const invalid of [
      { policy: "sole_owner_self_only", team }, { policy: "sole_owner_self_only", permissions: ["inbox"] },
      { permissions: ["export"] }, { permissions: ["inbox", "inbox"] },
      { labels: ["Total", " Total "] }, { readerIds: ["alice", "alice"] }
    ]) expect(accepts(invalid)).toBe(false);
  });
});
