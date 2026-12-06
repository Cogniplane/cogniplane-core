import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { gifBytes, jpegBytes, pngBytes, webpBytes } from "../test-helpers/image-fixtures.js";
import type { ArtifactRecord } from "./artifacts/artifact-store.js";
import type { ArtifactStorage } from "./artifacts/artifact-storage.js";
import {
  MAX_TURN_IMAGES,
  MAX_TURN_IMAGE_BYTES,
  MAX_TURN_IMAGE_SIDE_PX,
  MAX_TURN_IMAGE_TOTAL_BYTES,
  TurnImageBudget,
  loadTurnImages,
  turnImageNotice,
  turnImagePromptLines
} from "./turn-images.js";

type Stored = Record<string, Buffer | Error>;

function makeStorage(stored: Stored) {
  const opened: string[] = [];
  const storage: Pick<ArtifactStorage, "openReadStream"> = {
    async openReadStream(storageKey) {
      opened.push(storageKey);
      const body = stored[storageKey];
      if (!body || body instanceof Error) throw body ?? new Error("missing object");
      // Several chunks, as a file or bucket stream gives them.
      const chunks: Buffer[] = [];
      for (let offset = 0; offset < body.length; offset += 64 * 1024) chunks.push(body.subarray(offset, offset + 64 * 1024));
      return { stream: Readable.from(chunks.length ? chunks : [Buffer.alloc(0)]), fileSizeBytes: body.length };
    }
  };
  return { storage, opened };
}

let nextId = 0;
function image(name: string, mimeType: string, bytes: Buffer | Error, overrides: Partial<ArtifactRecord> = {}): {
  artifact: ArtifactRecord; stored: Stored;
} {
  nextId += 1;
  const storageKey = `tenant/user/session/${nextId}`;
  const artifact: ArtifactRecord = {
    id: nextId,
    artifactId: `art-${nextId}`,
    sessionId: "sess-1",
    userId: "user-1",
    artifactType: "upload",
    sourceArtifactId: null,
    artifactName: name,
    tags: [],
    description: "",
    mimeType,
    storageBackend: "local",
    storageKey,
    fileSizeBytes: bytes instanceof Error ? 100 : bytes.length,
    checksumSha256: "deadbeef",
    status: "ready",
    createdByType: "user",
    createdByRef: null,
    detail: {},
    createdAt: "2026-12-06T00:00:00Z",
    updatedAt: "2026-12-06T00:00:00Z",
    ...overrides
  };
  return { artifact, stored: { [storageKey]: bytes } };
}

async function load(
  entries: Array<ReturnType<typeof image>>,
  options: { supported?: boolean; signal?: AbortSignal; budget?: TurnImageBudget } = {}
) {
  const { storage, opened } = makeStorage(Object.assign({}, ...entries.map((entry) => entry.stored)));
  const logger = { warn: vi.fn() };
  // Each test gets its own budget, so a test does not depend on another.
  const budget = options.budget ?? new TurnImageBudget(64 * 1024 * 1024);
  const selection = await loadTurnImages({
    artifacts: entries.map((entry) => entry.artifact),
    modelSupportsImageInput: options.supported ?? true,
    storage,
    signal: options.signal,
    logger,
    budget
  });
  return { selection, opened, logger, budget };
}

const reasons = (selection: Awaited<ReturnType<typeof load>>["selection"]) =>
  selection.skipped.map((entry) => `${entry.artifact.artifactName}:${entry.reason}`);

describe("loadTurnImages", () => {
  it("loads PNG, JPEG and WebP images for a model that accepts image input", async () => {
    const png = image("chart.png", "image/png", pngBytes(800, 600));
    const jpeg = image("photo.jpg", "image/jpeg", jpegBytes(1024, 768));
    const webp = image("scan.webp", "IMAGE/WEBP", webpBytes(300, 200));
    const { selection } = await load([png, jpeg, webp]);

    expect(selection.skipped).toEqual([]);
    expect(selection.attached.map(({ artifact, width, height }) => [artifact.artifactName, width, height])).toEqual([
      ["chart.png", 800, 600], ["photo.jpg", 1024, 768], ["scan.webp", 300, 200]
    ]);
    expect(selection.inputs).toEqual([
      { type: "image", name: "chart.png", mimeType: "image/png", data: pngBytes(800, 600).toString("base64") },
      { type: "image", name: "photo.jpg", mimeType: "image/jpeg", data: jpegBytes(1024, 768).toString("base64") },
      { type: "image", name: "scan.webp", mimeType: "image/webp", data: webpBytes(300, 200).toString("base64") }
    ]);
  });

  it("ignores artifacts that are not images", async () => {
    const text = image("notes.txt", "text/plain", Buffer.from("hello"));
    const { selection, opened } = await load([text]);
    expect(selection).toMatchObject({ inputs: [], attached: [], skipped: [] });
    expect(opened).toEqual([]);
  });

  it("loads no image for a model without image input and reads no bytes", async () => {
    const png = image("chart.png", "image/png", pngBytes(800, 600));
    const gif = image("anim.gif", "image/gif", gifBytes(10, 10));
    const { selection, opened } = await load([png, gif], { supported: false });

    expect(selection.inputs).toEqual([]);
    expect(reasons(selection)).toEqual(["chart.png:model", "anim.gif:model"]);
    expect(opened).toEqual([]);
  });

  it("skips a format that is not supported without reading it", async () => {
    const gif = image("anim.gif", "image/gif", gifBytes(10, 10));
    const svg = image("logo.svg", "image/svg+xml", Buffer.from("<svg/>"));
    const { selection, opened } = await load([gif, svg]);
    expect(reasons(selection)).toEqual(["anim.gif:format", "logo.svg:format"]);
    expect(opened).toEqual([]);
  });

  it("skips an image over the size limit by its recorded size, without reading it", async () => {
    const big = image("big.png", "image/png", pngBytes(100, 100), { fileSizeBytes: MAX_TURN_IMAGE_BYTES + 1 });
    const { selection, opened } = await load([big]);
    expect(reasons(selection)).toEqual(["big.png:too_large"]);
    expect(opened).toEqual([]);
  });

  it("stops the read when the stored object is larger than its recorded size", async () => {
    const lying = image("lying.png", "image/png", pngBytes(100, 100, MAX_TURN_IMAGE_BYTES + 70_000), { fileSizeBytes: 1_000 });
    const { selection } = await load([lying]);
    expect(selection.inputs).toEqual([]);
    expect(reasons(selection)).toEqual(["lying.png:too_large"]);
  });

  it("accepts an image of exactly the size limit", async () => {
    const edge = image("edge.png", "image/png", pngBytes(100, 100, MAX_TURN_IMAGE_BYTES));
    const { selection } = await load([edge]);
    expect(selection.skipped).toEqual([]);
    // The base64 form stays under 5 MB, also with a megabyte of 1,000,000 bytes.
    expect(selection.inputs[0]!.data.length).toBeLessThan(5_000_000);
  });

  it("reads the type of an image whose declared type has parameters", async () => {
    const png = image("chart.png", "image/png; charset=binary", pngBytes(8, 8));
    const { selection } = await load([png]);
    expect(selection.skipped).toEqual([]);
    expect(selection.inputs[0]!.mimeType).toBe("image/png");
  });

  it("keeps the images of a turn under the total size limit", async () => {
    const each = Math.floor(MAX_TURN_IMAGE_TOTAL_BYTES / 3) + 1;
    expect(each).toBeLessThan(MAX_TURN_IMAGE_BYTES);
    const entries = [1, 2, 3].map((n) => image(`large-${n}.png`, "image/png", pngBytes(100, 100, each)));
    const small = image("small.png", "image/png", pngBytes(10, 10));
    const { selection } = await load([...entries, small]);

    expect(selection.attached.map((entry) => entry.artifact.artifactName)).toEqual(["large-1.png", "large-2.png", "small.png"]);
    expect(reasons(selection)).toEqual(["large-3.png:total_size"]);
  });

  it("holds the bytes of the loaded images in the process budget until the release", async () => {
    const png = image("chart.png", "image/png", pngBytes(8, 8, 1_000));
    const gif = image("loop.gif", "image/gif", gifBytes(8, 8));
    const fake = image("fake.png", "image/png", Buffer.from("not an image"));
    const { selection, budget } = await load([png, gif, fake]);

    // Only the image that the turn holds counts, not the read of a refused one.
    expect(budget.heldBytes).toBe(1_000);
    selection.release();
    expect(budget.heldBytes).toBe(0);
    selection.release();
    expect(budget.heldBytes).toBe(0);
  });

  it("sends no further image when the process budget is used, and takes images again after a release", async () => {
    const budget = new TurnImageBudget(MAX_TURN_IMAGE_BYTES + 500);
    const first = await load([image("a.png", "image/png", pngBytes(8, 8, 1_000))], { budget });
    expect(first.selection.attached).toHaveLength(1);

    // 1,000 bytes are held. The read of one more image must reserve the largest size.
    const second = await load([image("b.png", "image/png", pngBytes(8, 8, 1_000))], { budget });
    expect(reasons(second.selection)).toEqual(["b.png:busy"]);
    expect(second.opened).toEqual([]);
    expect(budget.heldBytes).toBe(1_000);

    first.selection.release();
    second.selection.release();
    const third = await load([image("c.png", "image/png", pngBytes(8, 8, 1_000))], { budget });
    expect(third.selection.attached).toHaveLength(1);
  });

  it("frees the reservation of a read that fails or that an abort stops", async () => {
    const broken = await load([image("broken.png", "image/png", new Error("bucket timeout"))]);
    expect(broken.budget.heldBytes).toBe(0);

    const controller = new AbortController();
    controller.abort();
    const aborted = await load([image("late.png", "image/png", pngBytes(8, 8))], { signal: controller.signal });
    expect(aborted.selection.attached).toEqual([]);
    expect(aborted.budget.heldBytes).toBe(0);
  });

  it("sends the first images of the selection up to the count limit", async () => {
    const entries = Array.from({ length: MAX_TURN_IMAGES + 2 }, (_, n) => image(`img-${n}.png`, "image/png", pngBytes(10, 10)));
    const { selection, opened } = await load(entries);
    expect(selection.inputs).toHaveLength(MAX_TURN_IMAGES);
    expect(reasons(selection)).toEqual([`img-${MAX_TURN_IMAGES}.png:count`, `img-${MAX_TURN_IMAGES + 1}.png:count`]);
    expect(opened).toHaveLength(MAX_TURN_IMAGES);
  });

  it("skips content that is not an image of the declared type", async () => {
    const text = image("fake.png", "image/png", Buffer.from("this is not an image"));
    const empty = image("empty.png", "image/png", Buffer.alloc(0));
    const cut = image("cut.jpg", "image/jpeg", jpegBytes(640, 480).subarray(0, 12));
    const mismatch = image("renamed.png", "image/png", jpegBytes(640, 480));
    const { selection } = await load([text, empty, cut, mismatch]);
    expect(selection.inputs).toEqual([]);
    expect(reasons(selection)).toEqual(["fake.png:malformed", "empty.png:malformed", "cut.jpg:malformed", "renamed.png:malformed"]);
  });

  it("skips an animated image and an image with a side over the limit", async () => {
    const animated = image("loop.webp", "image/webp", webpBytes(10, 10, { animated: true }));
    const wide = image("wide.png", "image/png", pngBytes(MAX_TURN_IMAGE_SIDE_PX + 1, 10));
    const edge = image("edge.png", "image/png", pngBytes(MAX_TURN_IMAGE_SIDE_PX, MAX_TURN_IMAGE_SIDE_PX));
    const { selection } = await load([animated, wide, edge]);
    expect(reasons(selection)).toEqual(["loop.webp:animated", "wide.png:dimensions"]);
    expect(turnImageNotice(selection.skipped)!.message).toContain("\"loop.webp\": animated WebP images are not supported.");
    expect(selection.attached.map((entry) => entry.artifact.artifactName)).toEqual(["edge.png"]);
  });

  it("skips an image that storage cannot read, logs it, and continues", async () => {
    const broken = image("broken.png", "image/png", new Error("bucket timeout"));
    const good = image("good.png", "image/png", pngBytes(10, 10));
    const { selection, logger } = await load([broken, good]);
    expect(reasons(selection)).toEqual(["broken.png:unreadable"]);
    expect(selection.attached).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.warn.mock.calls[0]![0])).not.toContain(selection.inputs[0]!.data);
  });

  it("stops at an abort and does not report a read error for it", async () => {
    const controller = new AbortController();
    const first = image("first.png", "image/png", pngBytes(10, 10));
    const second = image("second.png", "image/png", pngBytes(10, 10));
    const stored = { ...first.stored, ...second.stored };
    const storage: Pick<ArtifactStorage, "openReadStream"> = {
      async openReadStream(storageKey, options) {
        if (storageKey === second.artifact.storageKey) {
          controller.abort();
          options?.signal?.throwIfAborted();
        }
        return { stream: Readable.from([stored[storageKey] as Buffer]), fileSizeBytes: 1 };
      }
    };
    const logger = { warn: vi.fn() };
    const selection = await loadTurnImages({
      artifacts: [first.artifact, second.artifact, image("third.png", "image/png", pngBytes(10, 10)).artifact],
      modelSupportsImageInput: true, storage, signal: controller.signal, logger
    });
    expect(selection.attached).toHaveLength(1);
    expect(selection.skipped).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("turnImagePromptLines", () => {
  it("names the images that the model got and the images that it did not get", async () => {
    const png = image("chart.png", "image/png", pngBytes(800, 600));
    const gif = image("anim.gif", "image/gif", gifBytes(10, 10));
    const { selection } = await load([png, gif]);
    const text = turnImagePromptLines(selection).join("\n");

    expect(text).toContain(
      "Images attached to this message as image content (1). You have them for this turn only. " +
      "Do not read their files to look at them again."
    );
    expect(text).toContain(`chart.png (${png.artifact.artifactId}; image/png; 800x600 px)`);
    expect(text).toContain(
      "Images not attached to this message (1). You did not get their content. " +
      "Do not describe or interpret one of these images unless a tool gives you its content."
    );
    expect(text).toContain(`anim.gif (${gif.artifact.artifactId}; image/gif): the format is not supported (use PNG, JPEG or WebP)`);
    expect(text).not.toContain(selection.inputs[0]!.data);
  });

  it("tells a model without image input that it cannot see the images and must not read their files", async () => {
    const { selection } = await load([image("chart.png", "image/png", pngBytes(8, 8))], { supported: false });
    const text = turnImagePromptLines(selection).join("\n");
    expect(text).toContain(
      "Images not attached to this message (1). You did not get their content. You cannot see these images. " +
      "Do not describe or interpret them, and do not read their files to look at them."
    );
    expect(text).not.toContain("unless a tool gives you its content");
  });

  it("adds no line when the selection has no image", () => {
    expect(turnImagePromptLines({ attached: [], skipped: [] })).toEqual([]);
  });
});

describe("turnImageNotice", () => {
  it("returns no notice when the model got every image", () => {
    expect(turnImageNotice([])).toBeNull();
  });

  it("says that the model does not accept images, without a claim that it read them", async () => {
    const { selection } = await load(
      [image("chart.png", "image/png", pngBytes(8, 8)), image("photo.jpg", "image/jpeg", jpegBytes(8, 8))],
      { supported: false }
    );
    expect(turnImageNotice(selection.skipped)).toEqual({
      title: "Images not sent to the model",
      message: "The selected model does not accept image input, so it did not get 2 selected images as image content: " +
        "\"chart.png\", \"photo.jpg\". Select a model that accepts images to send them."
    });
  });

  it("gives the reason for each image and shortens a long list", async () => {
    const big = image("big.png", "image/png", pngBytes(8, 8), { fileSizeBytes: MAX_TURN_IMAGE_BYTES + 1 });
    const gifs = Array.from({ length: 6 }, (_, n) => image(`anim-${n}.gif`, "image/gif", gifBytes(8, 8)));
    const longName = image(`${"n".repeat(120)}.png`, "image/png", Buffer.from("no image"));
    const single = await load([big]);
    expect(turnImageNotice(single.selection.skipped)!.message).toBe(
      "The model did not get 1 selected image as image content. \"big.png\": the file is larger than 3.5 MB."
    );

    const many = await load([big, ...gifs]);
    const message = turnImageNotice(many.selection.skipped)!.message;
    expect(message).toContain("The model did not get 7 selected images as image content.");
    expect(message).toContain("\"anim-3.gif\": the format is not supported (use PNG, JPEG or WebP).");
    expect(message).not.toContain("anim-4.gif");
    expect(message.endsWith("2 more images were not sent.")).toBe(true);

    const long = await load([longName]);
    expect(turnImageNotice(long.selection.skipped)!.message).toContain(`"${"n".repeat(80)}…": the file is not a valid image of its type.`);
  });
});
