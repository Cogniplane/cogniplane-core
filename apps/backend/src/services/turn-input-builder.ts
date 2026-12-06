import type { FastifyBaseLogger } from "fastify";

import type { RuntimeUserInput } from "../runtime-contracts.js";

import { isTextReadableArtifact, readArtifactExcerpt } from "./artifacts/artifact-helpers.js";
import { loadTurnImages, turnImagePromptLines, type SkippedTurnImage } from "./turn-images.js";

const MAX_ARTIFACT_BUDGET_CHARS = 18_000;
const PER_ARTIFACT_EXCERPT_CHARS = 6_000;
import type { ArtifactStorage } from "./artifacts/artifact-storage.js";
import type { ArtifactProcessor } from "./artifacts/artifact-processor.js";
import type { ArtifactRecord } from "./artifacts/artifact-store.js";
import type { SyncedArtifact } from "./artifacts/artifact-workspace-sync.js";

export type ArtifactTurnInput = {
  prompt: string;
  scopedArtifacts: ArtifactRecord[];
  artifactProcessor: Pick<ArtifactProcessor, "extractArtifactText">;
  storage: Pick<ArtifactStorage, "openReadStream">;
  syncedArtifacts?: SyncedArtifact[];
  /**
   * True when the turn's model accepts image input. Selected images then go
   * to the model as image content, within the limits of turn-images.ts.
   */
  modelSupportsImageInput?: boolean;
  signal?: AbortSignal;
  logger?: Pick<FastifyBaseLogger, "warn">;
};

export type PreparedTurnInputs = {
  /** The prompt text first, then one entry for each image that the model gets. */
  userInputs?: RuntimeUserInput[];
  /** Selected images that the model does not get, each with its reason. */
  skippedImages?: SkippedTurnImage[];
  /**
   * Gives the image bytes back to the process budget (turn-images.ts). Call
   * it when the turn ends, also when the turn did not use the inputs.
   */
  releaseImages?: () => void;
};

function buildArtifactContentBlock(
  artifact: ArtifactRecord,
  sourceLabel: string,
  content: string
): string {
  return [
    `Artifact content: ${artifact.artifactName}`,
    `- Source artifact id: ${artifact.artifactId}`,
    sourceLabel,
    "```text",
    content,
    "```"
  ].join("\n");
}

export async function buildArtifactTurnInputs(
  input: ArtifactTurnInput
): Promise<PreparedTurnInputs> {
  const { prompt, scopedArtifacts, syncedArtifacts } = input;
  if (!scopedArtifacts.length) {
    return {
      userInputs: undefined
    };
  }

  const syncedMap = new Map<string, SyncedArtifact>();
  if (syncedArtifacts) {
    for (const sa of syncedArtifacts) {
      if (sa.synced) {
        syncedMap.set(sa.artifact.artifactId, sa);
      }
    }
  }

  const hasSyncedFiles = syncedMap.size > 0;

  const syncedList: Array<{ artifact: ArtifactRecord; workspacePath: string }> = [];
  const fallbackList: ArtifactRecord[] = [];

  for (const artifact of scopedArtifacts) {
    const synced = syncedMap.get(artifact.artifactId);
    if (synced) {
      syncedList.push({ artifact, workspacePath: synced.workspacePath });
    } else {
      fallbackList.push(artifact);
    }
  }

  const syncedLines: string[] = [];
  if (syncedList.length) {
    for (const { artifact, workspacePath } of syncedList) {
      syncedLines.push(`  - ${workspacePath} (${artifact.artifactId}; ${artifact.mimeType}; ${artifact.artifactType})`);
    }
  }

  const inlineArtifactBlocks: string[] = [];
  let remainingBudget = MAX_ARTIFACT_BUDGET_CHARS;

  for (const artifact of fallbackList) {
    if (input.signal?.aborted) break;
    const excerptBudget = Math.min(remainingBudget, PER_ARTIFACT_EXCERPT_CHARS);

    if (isTextReadableArtifact(artifact.mimeType) && remainingBudget > 0) {
      const content = await readArtifactExcerpt(
        input.storage,
        artifact.storageKey,
        excerptBudget,
        input.signal
      );
      if (content.trim()) {
        remainingBudget -= content.length;
        inlineArtifactBlocks.push(
          buildArtifactContentBlock(
            artifact,
            `- Readable artifact: ${artifact.artifactName} (${artifact.mimeType})`,
            content
          )
        );
      }
      continue;
    }

    if (artifact.mimeType === "application/pdf" && remainingBudget > 0) {
      const extractedTextResult = await input.artifactProcessor
        .extractArtifactText(artifact, input.signal)
        .then((content) => content?.slice(0, excerptBudget) ?? "")
        .catch(() => "");

      if (extractedTextResult.trim()) {
        remainingBudget -= extractedTextResult.length;
        inlineArtifactBlocks.push(
          buildArtifactContentBlock(
            artifact,
            `- Extracted on demand from PDF: ${artifact.artifactName} (${artifact.mimeType})`,
            extractedTextResult
          )
        );
      }
    }
  }

  // Images go to the model as image content, separate from the text. A synced
  // image is also a workspace file, as before.
  const images = await loadTurnImages({
    artifacts: scopedArtifacts,
    modelSupportsImageInput: input.modelSupportsImageInput ?? false,
    storage: input.storage,
    signal: input.signal,
    logger: input.logger
  });

  const promptLines: (string | null)[] = ["Artifact context:"];

  if (hasSyncedFiles) {
    promptLines.push(
      "- Session artifacts have been synced to the workspace under `./artifacts/`.",
      "- Read them directly using your native file reading capabilities.",
      `- Synced artifacts (${syncedList.length}):`,
      ...syncedLines
    );
  }

  if (fallbackList.length) {
    if (hasSyncedFiles) {
      promptLines.push(
        `- The following ${fallbackList.length} artifact(s) could not be synced to the workspace:`,
      );
    }
    const fallbackListLines = fallbackList.slice(0, 20).map((artifact) =>
      `  - ${artifact.artifactName} (${artifact.artifactId}; ${artifact.mimeType}; ${artifact.artifactType})`
    );
    promptLines.push(...fallbackListLines);

    if (!hasSyncedFiles) {
      promptLines.push(
        "- Uploaded session artifacts are not stored in the runtime workspace.",
        "- Do not use shell commands or workspace file search to locate uploaded artifacts.",
        inlineArtifactBlocks.length
          ? `- Use the embedded artifact text blocks${images.attached.length ? " and the attached images" : ""} as the primary source material for this turn.`
          : images.attached.length
            ? "- Use the attached images as the source material for this turn."
            : "- Answer only from the visible artifact metadata if no readable text is attached in this turn.",
      );
    }

    if (inlineArtifactBlocks.length) {
      promptLines.push("");
      promptLines.push(...inlineArtifactBlocks);
    }
  }

  const imageLines = turnImagePromptLines(images);
  if (imageLines.length) {
    // Keep the list apart from the text blocks above it.
    if (fallbackList.length && inlineArtifactBlocks.length) promptLines.push("");
    promptLines.push(...imageLines);
  }

  promptLines.push("", prompt);

  const promptText = promptLines
    .filter((line): line is string => line !== null)
    .join("\n");

  return {
    userInputs: [
      {
        type: "text",
        text: promptText
      },
      ...images.inputs
    ],
    skippedImages: images.skipped,
    releaseImages: images.release
  };
}
