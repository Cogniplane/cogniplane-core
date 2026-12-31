import { expect, test } from "vitest";
import type { Artifact, Message } from "@cogniplane/shared-types";
import { sessionCommand, sessionReports } from "./session-commands";

test("only a complete shortcut uses the local route", () => {
  expect(sessionCommand(" /overview ")).toBe("/overview");
  for (const text of ["Describe /files", "/files for this project", "/refresh\nthen run", "/unknown"]) {
    expect(sessionCommand(text)).toBeUndefined();
  }
});

test("reports mark clipped history and list only ready files", () => {
  const messages = [
    { costUsd: 0.05, tokenUsage: { totalTokens: 40 } },
    { costUsd: 0.1, tokenUsage: { totalTokens: 90 } }
  ] as Message[];
  const files = [
    { artifactName: "budget.csv", status: "ready" },
    { artifactName: "old.csv", status: "deleted" },
    { artifactName: "failed.csv", status: "failed" }
  ] as Artifact[];
  const reports = sessionReports(messages, files, true);
  expect(reports.usage).toBe("Latest messages only · 90 context tokens · $0.1500 recorded cost");
  expect(reports.files).toBe("Ready files (1): budget.csv");
  expect(reports.overview).toContain("2 messages");
});

test("a report selection is explicit and keeps the exact title", () => {
  expect(sessionCommand("/reports")).toBe("/reports");
  expect(sessionCommand("/report Weekly revenue")).toBe("/report Weekly revenue");
  expect(sessionCommand("Explain /report Weekly revenue")).toBeUndefined();
  expect(sessionCommand("/reporting")).toBeUndefined();
});
