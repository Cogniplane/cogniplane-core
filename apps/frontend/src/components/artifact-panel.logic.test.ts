import { describe, expect, test } from "vitest";
import type { Artifact } from "@cogniplane/shared-types";

import {
  formatArtifactStatus,
  formatFileSize,
  getArtifactOrigin
} from "./artifact-panel.logic";
import { registerArtifactOrigin } from "../lib/artifact-origins";

function makeArtifact(overrides: Partial<Artifact>): Artifact {
  return {
    artifactId: "a",
    artifactName: "doc.pdf",
    fileSizeBytes: 1024,
    mimeType: "application/pdf",
    status: "ready",
    artifactType: "upload",
    createdByType: "user",
    createdAt: new Date().toISOString(),
    ...overrides
  } as Artifact;
}

describe("formatFileSize", () => {
  test("bytes / KB / MB scales", () => {
    expect(formatFileSize(500)).toBe("500 B");
    expect(formatFileSize(2048)).toBe("2.0 KB");
    expect(formatFileSize(2_500_000)).toBe("2.4 MB");
  });
});

describe("formatArtifactStatus", () => {
  test("every state", () => {
    expect(formatArtifactStatus("ready")).toBe("Ready");
    expect(formatArtifactStatus("failed")).toBe("Failed");
    expect(formatArtifactStatus("deleted")).toBe("Deleted");
  });
});

describe("getArtifactOrigin", () => {
  // Runs before the registration below: core alone names no import origin.
  test("an unregistered detail source gets the core labels", () => {
    expect(getArtifactOrigin(makeArtifact({
      detail: { source: "microsoft" },
      createdByType: "user"
    } as unknown as Partial<Artifact>))).toEqual({ label: "Uploaded", tone: "neutral" });
  });

  test("a registered origin gives its label and tone", () => {
    registerArtifactOrigin({ detailSource: "example-drive", label: "Example import", tone: "accent" });
    expect(getArtifactOrigin(makeArtifact({
      detail: { source: "example-drive" },
      createdByType: "user"
    } as unknown as Partial<Artifact>))).toEqual({ label: "Example import", tone: "accent" });
    expect(getArtifactOrigin(makeArtifact({
      detail: { source: "example-drive" },
      createdByType: "tool"
    } as unknown as Partial<Artifact>))).toEqual({ label: "Added by assistant", tone: "accent" });
  });

  test("the first registration of a detail source wins", () => {
    registerArtifactOrigin({ detailSource: "example-drive", label: "Other label", tone: "neutral" });
    expect(getArtifactOrigin(makeArtifact({
      detail: { source: "example-drive" }
    } as unknown as Partial<Artifact>))).toEqual({ label: "Example import", tone: "accent" });
  });

  test("tool-created artifacts always read 'Added by assistant'", () => {
    expect(getArtifactOrigin(makeArtifact({ createdByType: "tool" }))).toEqual({ label: "Added by assistant", tone: "neutral" });
  });

  test("artifact type drives the rest of the labels", () => {
    expect(getArtifactOrigin(makeArtifact({ artifactType: "generated" })).label).toBe("Generated");
    expect(getArtifactOrigin(makeArtifact({ artifactType: "derived" })).label).toBe("Derived");
    expect(getArtifactOrigin(makeArtifact({ artifactType: "upload" })).label).toBe("Uploaded");
  });
});
