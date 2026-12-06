// POST /messages with selected image artifacts: what reaches the runtime, what
// the user is told, and which selections the route refuses.

import { Readable } from "node:stream";
import { test, expect, onTestFinished } from "vitest";
import { EventType, type BaseEvent } from "@ag-ui/client";

import { createTestApp } from "../test-helpers/routes-test-support.js";
import { gifBytes, pngBytes } from "../test-helpers/image-fixtures.js";
import { MAX_TURN_IMAGE_BYTES } from "../services/turn-images.js";

type TestApp = Awaited<ReturnType<typeof createTestApp>>;

function parseAguiEvents(payload: string): Array<BaseEvent & { name?: string; value?: Record<string, unknown> }> {
  return payload
    .split("\n\n")
    .map((chunk) => chunk.split("\n").find((line) => line.startsWith("data: ")))
    .filter((line): line is string => Boolean(line))
    .map((line) => JSON.parse(line.slice("data: ".length)));
}

async function setup() {
  const harness = await createTestApp();
  onTestFinished(async () => { await harness.app.close(); });
  const session = await harness.sessions.create("test-tenant", "platform-user", "Image input");
  harness.runtimeManager.queueEvents(session.sessionId, [
    { type: "response.created", responseId: "resp-image" },
    { type: "response.output_text.delta", responseId: "resp-image", delta: "Reply." },
    { type: "response.output_item.done", responseId: "resp-image" },
    { type: "response.completed", responseId: "resp-image" }
  ]);
  return { ...harness, session };
}

let nextKey = 0;
async function storeImage(harness: TestApp, input: {
  sessionId: string; userId?: string; name: string; mimeType: string; bytes: Buffer;
  status?: "ready" | "pending"; detail?: Record<string, unknown>; artifactType?: "upload" | "generated";
}) {
  const storageKey = `test-tenant/${input.userId ?? "platform-user"}/${input.sessionId}/image-${nextKey += 1}`;
  await harness.artifactStorage.put({ storageKey, stream: Readable.from([input.bytes]) });
  return harness.artifacts.create({
    artifactType: input.artifactType ?? "upload",
    sessionId: input.sessionId,
    userId: input.userId ?? "platform-user",
    artifactName: input.name,
    mimeType: input.mimeType,
    storageBackend: "local",
    storageKey,
    fileSizeBytes: input.bytes.length,
    checksumSha256: "checksum",
    status: input.status ?? "ready",
    createdByType: "user",
    detail: input.detail
  });
}

function post(harness: TestApp, payload: Record<string, unknown>, userId = "platform-user") {
  return harness.app.inject({ method: "POST", url: "/messages", headers: { "x-user-id": userId }, payload });
}

const notices = (body: string) => parseAguiEvents(body)
  .filter((event) => event.type === EventType.CUSTOM && event.name === "runtime_notice")
  .map((event) => event.value!);

test("a selected image reaches a model that accepts images as image content", async () => {
  const harness = await setup();
  const bytes = pngBytes(640, 480);
  const image = await storeImage(harness, { sessionId: harness.session.sessionId, name: "chart.png", mimeType: "image/png", bytes });

  const response = await post(harness, {
    sessionId: harness.session.sessionId, text: "What does the chart show?", artifactIds: [image.artifactId]
  });

  expect(response.statusCode).toBe(200);
  const run = harness.runtimeManager.runMessageInputs.at(-1)!;
  expect(run.model).toBe("deepagents/claude-haiku-5-5");
  expect(run.userInputs).toHaveLength(2);
  expect(run.userInputs![0]).toMatchObject({ type: "text" });
  expect(run.userInputs![1]).toEqual({ type: "image", name: "chart.png", mimeType: "image/png", data: bytes.toString("base64") });
  const text = run.userInputs![0]!.type === "text" ? run.userInputs![0].text : "";
  expect(text).toContain("Images attached to this message as image content (1). You have them for this turn only.");
  expect(text).toContain(`chart.png (${image.artifactId}; image/png; 640x480 px)`);
  expect(notices(response.body)).toEqual([]);

  // The image bytes go to the runtime only. The stream to the browser and the
  // saved messages hold no copy.
  const base64 = bytes.toString("base64");
  expect(response.body).not.toContain(base64);
  const saved = await harness.messages.listBySession("test-tenant", harness.session.sessionId, "platform-user");
  expect(saved.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
  expect(JSON.stringify(saved)).not.toContain(base64);
  expect(saved.messages[0]!.content).toBe("What does the chart show?");
});

test("a model without image input gets no image, and the user gets a notice that stays after a reload", async () => {
  const harness = await setup();
  const image = await storeImage(harness, {
    sessionId: harness.session.sessionId, name: "chart.png", mimeType: "image/png", bytes: pngBytes(640, 480)
  });

  const response = await post(harness, {
    sessionId: harness.session.sessionId, text: "What does the chart show?", artifactIds: [image.artifactId],
    model: "zai/glm-5.3"
  });

  expect(response.statusCode).toBe(200);
  const run = harness.runtimeManager.runMessageInputs.at(-1)!;
  expect(run.model).toBe("zai/glm-5.3");
  expect(run.userInputs?.map((entry) => entry.type)).toEqual(["text"]);
  const text = run.userInputs![0]!.type === "text" ? run.userInputs![0].text : "";
  expect(text).toContain(
    "Images not attached to this message (1). You did not get their content. You cannot see these images. " +
    "Do not describe or interpret them, and do not read their files to look at them."
  );
  expect(text).not.toContain("Images attached to this message");

  const sent = notices(response.body);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    level: "warning",
    title: "Images not sent to the model",
    message: "The selected model does not accept image input, so it did not get 1 selected image as image content: " +
      "\"chart.png\". Select a model that accepts images to send them."
  });
  const saved = await harness.messages.listBySession("test-tenant", harness.session.sessionId, "platform-user");
  const reply = saved.messages.find((message) => message.role === "assistant")!;
  expect((reply.detail as { runtimeNotices?: Array<{ title: string }> }).runtimeNotices?.map((notice) => notice.title))
    .toEqual(["Images not sent to the model"]);
});

test("an image in a format or of a size that is not supported is not sent, with the reason", async () => {
  const harness = await setup();
  const sessionId = harness.session.sessionId;
  const good = await storeImage(harness, { sessionId, name: "good.png", mimeType: "image/png", bytes: pngBytes(32, 32) });
  const gif = await storeImage(harness, { sessionId, name: "loop.gif", mimeType: "image/gif", bytes: gifBytes(10, 10) });
  const fake = await storeImage(harness, {
    sessionId, name: "fake.png", mimeType: "image/png", bytes: Buffer.from("not an image"), artifactType: "generated"
  });
  const big = await storeImage(harness, {
    sessionId, name: "big.png", mimeType: "image/png", bytes: pngBytes(32, 32, MAX_TURN_IMAGE_BYTES + 1)
  });

  const response = await post(harness, {
    sessionId, text: "Compare them.", artifactIds: [good.artifactId, gif.artifactId, fake.artifactId, big.artifactId]
  });

  expect(response.statusCode).toBe(200);
  const run = harness.runtimeManager.runMessageInputs.at(-1)!;
  expect(run.userInputs?.filter((entry) => entry.type === "image").map((entry) => entry.name)).toEqual(["good.png"]);
  const sent = notices(response.body);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.message).toBe(
    "The model did not get 3 selected images as image content. " +
    "\"loop.gif\": the format is not supported (use PNG, JPEG or WebP). " +
    "\"fake.png\": the file is not a valid image of its type. " +
    "\"big.png\": the file is larger than 3.5 MB."
  );
});

test.each([
  { label: "an image of another member", make: (h: Awaited<ReturnType<typeof setup>>) =>
      storeImage(h, { sessionId: h.session.sessionId, userId: "other-user", name: "theirs.png", mimeType: "image/png", bytes: pngBytes(8, 8) }) },
  { label: "an image of another chat", make: async (h: Awaited<ReturnType<typeof setup>>) => {
      const other = await h.sessions.create("test-tenant", "platform-user", "Other chat");
      return storeImage(h, { sessionId: other.sessionId, name: "elsewhere.png", mimeType: "image/png", bytes: pngBytes(8, 8) });
    } },
  { label: "an image that PII policy blocked", make: (h: Awaited<ReturnType<typeof setup>>) =>
      storeImage(h, { sessionId: h.session.sessionId, name: "blocked.png", mimeType: "image/png", bytes: pngBytes(8, 8), detail: { pii: { status: "blocked" } } }) },
  { label: "an image with a failed PII scan", make: (h: Awaited<ReturnType<typeof setup>>) =>
      storeImage(h, { sessionId: h.session.sessionId, name: "failed.png", mimeType: "image/png", bytes: pngBytes(8, 8), detail: { pii: { status: "failed" } } }) },
  { label: "an image that is not ready", make: (h: Awaited<ReturnType<typeof setup>>) =>
      storeImage(h, { sessionId: h.session.sessionId, name: "pending.png", mimeType: "image/png", bytes: pngBytes(8, 8), status: "pending" }) }
])("refuses $label before the runtime runs", async ({ make }) => {
  const harness = await setup();
  const allowed = await storeImage(harness, {
    sessionId: harness.session.sessionId, name: "mine.png", mimeType: "image/png", bytes: pngBytes(8, 8)
  });
  const refused = await make(harness);

  const response = await post(harness, {
    sessionId: harness.session.sessionId, text: "Describe both.", artifactIds: [allowed.artifactId, refused.artifactId]
  });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toMatchObject({
    details: [{ path: "artifactIds", message: `Artifact ${refused.artifactId} is not ready or is not available in this session.` }]
  });
  // No turn ran, so no image of the request reached a model, the allowed one included.
  expect(harness.runtimeManager.runMessageInputs).toEqual([]);
});
