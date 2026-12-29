import { describe, expect, it } from "vitest";
import {
  CreateLocalMemberRequestSchema, InstallationStartSchema, InvitationStartSchema, UpdateProfileSchema,
  CreateDatasetRequestSchema,
  UpsertDatasetGrantRequestSchema,
  displayedToolStatus,
  isModelEnabled,
  parseGithubRepositoryName,
  showNonPrintingCharacters
} from "./index.js";

it.each(["a\nb", "a\u2028b", "a\u0000b"])("names must fit one line at each entry point", name => {
  for (const schema of [CreateLocalMemberRequestSchema.shape.displayName, InstallationStartSchema.shape.ownerName,
    InvitationStartSchema.shape.ownerName, UpdateProfileSchema.shape.displayName]) {
    expect(schema.safeParse(name).success).toBe(false);
    expect(schema.parse(" María Li ")).toBe("María Li");
  }
});

describe("parseGithubRepositoryName", () => {
  it.each(["./repo", "../repo", "owner/.", "owner/..", "owner", "owner/name/other"])("rejects %s", (value) => {
    expect(parseGithubRepositoryName(value)).toBeNull();
  });

  it("keeps valid dots in a repository name", () => {
    expect(parseGithubRepositoryName("a-team/repo.js")).toEqual({ owner: "a-team", name: "repo.js" });
  });
});

describe("displayedToolStatus", () => {
  it.each(["pending", "streaming", null, undefined])("keeps an active call when its message status is %s", (status) => {
    expect(displayedToolStatus("in_progress", status)).toBe("in_progress");
  });

  it("marks only unfinished calls as interrupted after a message ends", () => {
    expect(displayedToolStatus("in_progress", "completed")).toBe("interrupted");
    expect(displayedToolStatus("completed", "completed")).toBe("completed");
  });
});

it("applies the provider and model restrictions together", () => {
  const model = { id: "model-a", provider: "openai" } as const;
  expect(isModelEnabled(model, { enabledProviders: [], enabledModelIds: [model.id] })).toBe(false);
  expect(isModelEnabled(model, { enabledProviders: ["openai"], enabledModelIds: null })).toBe(true);
  expect(isModelEnabled(model, { enabledProviders: ["openai"], enabledModelIds: [] })).toBe(false);
  expect(isModelEnabled(model, { enabledProviders: ["openai"], enabledModelIds: [model.id] })).toBe(true);
});

it("shows invisible characters and preserves line breaks and tabs", () => {
  expect(showNonPrintingCharacters("a\u200Bb\u{E0001}\r\n\tc")).toBe("a⟦U+200B⟧b⟦U+E0001⟧\r\n\tc");
});

describe("Phase 2 dataset request schemas", () => {
  it("validates sourceConfig rules for proxy_mcp vs csv_upload", () => {
    expect(
      CreateDatasetRequestSchema.safeParse({
        name: "Missing config",
        sourceKind: "proxy_mcp"
      }).success
    ).toBe(false);

    expect(
      CreateDatasetRequestSchema.safeParse({
        name: "Extra config",
        sourceKind: "csv_upload",
        sourceConfig: {
          serverId: "mcp-1",
          toolName: "tickets.list",
          idColumn: "ticket_id"
        }
      }).success
    ).toBe(false);

    expect(
      CreateDatasetRequestSchema.safeParse({
        name: "Same cursor and limit",
        sourceKind: "proxy_mcp",
        sourceConfig: {
          serverId: "mcp-1",
          toolName: "tickets.list",
          cursorParam: "cursor",
          limitParam: "cursor",
          idColumn: "ticket_id"
        }
      }).success
    ).toBe(false);

    expect(
      CreateDatasetRequestSchema.safeParse({
        name: "Same id and deleted",
        sourceKind: "proxy_mcp",
        sourceConfig: {
          serverId: "mcp-1",
          toolName: "tickets.list",
          idColumn: "ticket_id",
          deletedColumn: "ticket_id"
        }
      }).success
    ).toBe(false);

    const ok = CreateDatasetRequestSchema.safeParse({
      name: "CRM Tickets",
      sourceKind: "proxy_mcp",
      sensitivity: "restricted",
      syncEnabled: true,
      sourceConfig: {
        serverId: "mcp-1",
        toolName: "tickets.list",
        idColumn: "ticket_id"
      }
    });
    expect(ok.success).toBe(true);
    expect(UpsertDatasetGrantRequestSchema.safeParse({ userId: "u-1" }).success).toBe(true);
  });
});
