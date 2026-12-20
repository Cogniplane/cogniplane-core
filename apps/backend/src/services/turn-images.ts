// Image input for a turn: selects the image artifacts that go to the model as
// image content, and says why each other image does not.
//
// The bytes go to the model as stored. This module does not resize, convert or
// strip metadata. It reads only the header of each image (lib/image-info.ts).
// An image is sent for the turn that selects it and is not saved with the
// conversation (the `beforeRequest` hook in pi-durable/pi-extensions.ts).

import type { FastifyBaseLogger } from "fastify";

import { readImageInfo } from "../lib/image-info.js";
import type { RuntimeImageInput } from "../runtime-contracts.js";
import type { ArtifactRecord } from "./artifacts/artifact-store.js";
import type { ArtifactStorage } from "./artifacts/artifact-storage.js";

/**
 * The formats that every provider client of the catalog accepts. GIF is left
 * out: Google documents no GIF input, and OpenAI accepts only a GIF that is not
 * animated.
 */
export const TURN_IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;

/** Images sent in one turn. The first images of the selection are sent. */
export const MAX_TURN_IMAGES = 8;

/**
 * Bytes of one image: 3.5 MiB. Anthropic has the lowest limit of the supported
 * providers, 5 MB for one image. The base64 form of 3.5 MiB is about 4.9
 * million characters, which is under that limit also when the provider counts
 * the base64 form and a megabyte of 1,000,000 bytes.
 */
export const MAX_TURN_IMAGE_BYTES = 3_670_016;

/**
 * Bytes of all images of one turn. The base64 form (about 13.4 MiB) stays under
 * the request limit of each supported provider (20 MB of inline data for
 * Google is the lowest). The process holds these bytes for the turn.
 */
export const MAX_TURN_IMAGE_TOTAL_BYTES = 10 * 1024 * 1024;

/** Longest side in pixels. Anthropic refuses a larger image. */
export const MAX_TURN_IMAGE_SIDE_PX = 8_000;

/**
 * Image bytes that all running turns of one backend process can hold: 256 MiB.
 * A turn keeps its images in memory until it ends, also while it waits for an
 * approval, and the per-turn limit alone lets the running turns of a few
 * tenants add up to gigabytes. The count is of stored bytes; the base64 form
 * that the process holds is one third larger.
 */
export const MAX_PROCESS_TURN_IMAGE_BYTES = 256 * 1024 * 1024;

/** Counts the image bytes that running turns hold. */
export class TurnImageBudget {
  private held = 0;

  constructor(private readonly maxBytes: number) {}

  get heldBytes(): number {
    return this.held;
  }

  /** Reserves `bytes` and returns true, or reserves nothing and returns false. */
  tryReserve(bytes: number): boolean {
    if (this.held + bytes > this.maxBytes) return false;
    this.held += bytes;
    return true;
  }

  release(bytes: number): void {
    this.held = Math.max(0, this.held - bytes);
  }
}

const processTurnImageBudget = new TurnImageBudget(MAX_PROCESS_TURN_IMAGE_BYTES);

export type TurnImageSkipReason =
  | "model"
  | "format"
  | "count"
  | "too_large"
  | "total_size"
  | "busy"
  | "unreadable"
  | "malformed"
  | "animated"
  | "dimensions";

export type AttachedTurnImage = { artifact: ArtifactRecord; width: number; height: number };
export type SkippedTurnImage = { artifact: ArtifactRecord; reason: TurnImageSkipReason };

export type TurnImageSelection = {
  /** Image content for the model, in the order of `attached`. */
  inputs: RuntimeImageInput[];
  attached: AttachedTurnImage[];
  skipped: SkippedTurnImage[];
  /**
   * Gives the bytes of `inputs` back to the process budget. Call it once the
   * turn does not use the images any more. A second call does nothing.
   */
  release: () => void;
};

const megabytes = (bytes: number): string => `${Number((bytes / (1024 * 1024)).toFixed(2))} MB`;

const SKIP_REASON_TEXT: Record<TurnImageSkipReason, string> = {
  model: "the selected model does not accept image input",
  format: "the format is not supported (use PNG, JPEG or WebP)",
  count: `more than ${MAX_TURN_IMAGES} images are selected`,
  too_large: `the file is larger than ${megabytes(MAX_TURN_IMAGE_BYTES)}`,
  total_size: `the selected images are larger than ${megabytes(MAX_TURN_IMAGE_TOTAL_BYTES)} in total`,
  busy: "the server holds too many images for other turns now; send the message again later",
  unreadable: "the file could not be read",
  malformed: "the file is not a valid image of its type",
  animated: "animated WebP images are not supported",
  dimensions: `a side is longer than ${MAX_TURN_IMAGE_SIDE_PX} pixels`
};

/** The media type without parameters, in lower case. */
function baseMimeType(mimeType: string): string {
  return mimeType.split(";")[0]!.trim().toLowerCase();
}

export function isImageArtifact(artifact: Pick<ArtifactRecord, "mimeType">): boolean {
  return baseMimeType(artifact.mimeType).startsWith("image/");
}

function supportedMimeType(mimeType: string): (typeof TURN_IMAGE_MIME_TYPES)[number] | null {
  const normalized = baseMimeType(mimeType);
  return (TURN_IMAGE_MIME_TYPES as readonly string[]).includes(normalized)
    ? (normalized as (typeof TURN_IMAGE_MIME_TYPES)[number])
    : null;
}

/**
 * Reads at most `maxBytes`. The size on the artifact row is checked first, but
 * the stored object decides: the read stops when the object is larger.
 */
async function readBounded(
  storage: Pick<ArtifactStorage, "openReadStream">,
  storageKey: string,
  maxBytes: number,
  signal?: AbortSignal
): Promise<Buffer | "too_large"> {
  const handle = await storage.openReadStream(storageKey, { signal });
  const destroyStream = () => {
    if ("destroy" in handle.stream && typeof handle.stream.destroy === "function") {
      handle.stream.destroy();
    }
  };
  signal?.addEventListener("abort", destroyStream, { once: true });
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of handle.stream) {
      signal?.throwIfAborted();
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array);
      size += buffer.length;
      if (size > maxBytes) {
        destroyStream();
        return "too_large";
      }
      chunks.push(buffer);
    }
    signal?.throwIfAborted();
    return Buffer.concat(chunks, size);
  } finally {
    signal?.removeEventListener("abort", destroyStream);
  }
}

/**
 * Checks each image artifact of the selection and loads the ones that the
 * model gets. The caller has authorized the artifacts for this turn
 * (`resolveEligibleArtifacts`, routes/messages.ts); this function reads no
 * other artifact. When `signal` aborts, it stops and the caller discards the
 * result. The caller must call `release` of the result in each case.
 */
export async function loadTurnImages(input: {
  artifacts: ArtifactRecord[];
  modelSupportsImageInput: boolean;
  storage: Pick<ArtifactStorage, "openReadStream">;
  signal?: AbortSignal;
  logger?: Pick<FastifyBaseLogger, "warn">;
  /** Tests only. Production uses the budget of the process. */
  budget?: TurnImageBudget;
}): Promise<TurnImageSelection> {
  const budget = input.budget ?? processTurnImageBudget;
  let totalBytes = 0;
  let released = false;
  const selection: TurnImageSelection = {
    inputs: [],
    attached: [],
    skipped: [],
    release: () => {
      if (released) return;
      released = true;
      budget.release(totalBytes);
    }
  };
  const skip = (artifact: ArtifactRecord, reason: TurnImageSkipReason) => {
    selection.skipped.push({ artifact, reason });
  };

  for (const artifact of input.artifacts.filter(isImageArtifact)) {
    if (input.signal?.aborted) break;
    if (!input.modelSupportsImageInput) { skip(artifact, "model"); continue; }
    const mimeType = supportedMimeType(artifact.mimeType);
    if (!mimeType) { skip(artifact, "format"); continue; }
    if (selection.attached.length >= MAX_TURN_IMAGES) { skip(artifact, "count"); continue; }
    if (artifact.fileSizeBytes > MAX_TURN_IMAGE_BYTES) { skip(artifact, "too_large"); continue; }
    if (totalBytes + artifact.fileSizeBytes > MAX_TURN_IMAGE_TOTAL_BYTES) { skip(artifact, "total_size"); continue; }

    // Reserve the largest read before it starts, so that turns that load at
    // the same time cannot pass the process limit together.
    if (!budget.tryReserve(MAX_TURN_IMAGE_BYTES)) { skip(artifact, "busy"); continue; }
    let kept = 0;
    try {
      let bytes: Buffer | "too_large";
      try {
        bytes = await readBounded(input.storage, artifact.storageKey, MAX_TURN_IMAGE_BYTES, input.signal);
      } catch (err) {
        if (input.signal?.aborted) break;
        input.logger?.warn({ err, artifactId: artifact.artifactId }, "Failed to read an image for turn input");
        skip(artifact, "unreadable");
        continue;
      }
      if (bytes === "too_large") { skip(artifact, "too_large"); continue; }
      if (totalBytes + bytes.length > MAX_TURN_IMAGE_TOTAL_BYTES) { skip(artifact, "total_size"); continue; }

      // The declared type is not proof: an agent can write an artifact with any
      // type. The header must name the same format.
      const info = readImageInfo(bytes);
      if (!info || info.mimeType !== mimeType) { skip(artifact, "malformed"); continue; }
      if (info.animated) { skip(artifact, "animated"); continue; }
      if (Math.max(info.width, info.height) > MAX_TURN_IMAGE_SIDE_PX) { skip(artifact, "dimensions"); continue; }

      kept = bytes.length;
      totalBytes += kept;
      selection.attached.push({ artifact, width: info.width, height: info.height });
      selection.inputs.push({
        type: "image",
        name: artifact.artifactName,
        mimeType,
        data: bytes.toString("base64")
      });
    } finally {
      // Keep only the bytes of an image that the turn holds.
      budget.release(MAX_TURN_IMAGE_BYTES - kept);
    }
  }

  return selection;
}

/**
 * Prompt lines that tell the model which images it got. An image that was not
 * sent is named as such, so the model does not answer as if it saw it.
 */
export function turnImagePromptLines(selection: Pick<TurnImageSelection, "attached" | "skipped">): string[] {
  const lines: string[] = [];
  if (selection.attached.length) {
    // The text is saved with the conversation and the images are not, so it
    // must stay true when a later turn reads it.
    lines.push(
      `- Images attached to this message as image content (${selection.attached.length}). ` +
        "You have them for this turn only. Do not read their files to look at them again."
    );
    for (const { artifact, width, height } of selection.attached) {
      lines.push(`  - ${artifact.artifactName} (${artifact.artifactId}; ${artifact.mimeType}; ${width}x${height} px)`);
    }
  }
  if (selection.skipped.length) {
    // A model without image input cannot use an image that a file tool
    // returns, so do not send it to look for one.
    const guidance = selection.skipped.every((entry) => entry.reason === "model")
      ? "You cannot see these images. Do not describe or interpret them, and do not read their files to look at them."
      : "Do not describe or interpret one of these images unless a tool gives you its content.";
    lines.push(
      `- Images not attached to this message (${selection.skipped.length}). You did not get their content. ${guidance}`
    );
    for (const { artifact, reason } of selection.skipped) {
      lines.push(
        `  - ${artifact.artifactName} (${artifact.artifactId}; ${artifact.mimeType}): ${SKIP_REASON_TEXT[reason]}`
      );
    }
  }
  return lines;
}

const NOTICE_MAX_NAMES = 5;
const NOTICE_MAX_NAME_CHARS = 80;

function quotedName(artifact: ArtifactRecord): string {
  const name = artifact.artifactName;
  return `"${name.length > NOTICE_MAX_NAME_CHARS ? `${name.slice(0, NOTICE_MAX_NAME_CHARS)}…` : name}"`;
}

/**
 * The text that tells the user which selected images the model did not get.
 * Null when it got all of them.
 */
export function turnImageNotice(skipped: SkippedTurnImage[]): { title: string; message: string } | null {
  if (!skipped.length) return null;
  const title = "Images not sent to the model";
  const listed = skipped.slice(0, NOTICE_MAX_NAMES);
  const more = skipped.length - listed.length;
  const moreText = more > 0 ? ` ${more} more ${more === 1 ? "image was" : "images were"} not sent.` : "";
  const count = `${skipped.length} selected ${skipped.length === 1 ? "image" : "images"}`;

  if (skipped.every((entry) => entry.reason === "model")) {
    return {
      title,
      message:
        `The selected model does not accept image input, so it did not get ${count} as image content: ` +
        `${listed.map((entry) => quotedName(entry.artifact)).join(", ")}.${moreText} ` +
        "Select a model that accepts images to send them."
    };
  }
  const reasons = listed
    .map((entry) => `${quotedName(entry.artifact)}: ${SKIP_REASON_TEXT[entry.reason]}.`)
    .join(" ");
  return { title, message: `The model did not get ${count} as image content. ${reasons}${moreText}` };
}
