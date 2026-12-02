import { describe, expect, it } from "vitest";
import { displayedToolStatus, isModelEnabled, parseGithubRepositoryName, showNonPrintingCharacters } from "./index.js";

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
