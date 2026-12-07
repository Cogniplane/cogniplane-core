import { skipUploadScan } from "../test-helpers/composition-stubs.js";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, expect, onTestFinished } from "vitest";
import { uuidv7 } from "../lib/uuid.js";

import multipart from "@fastify/multipart";
import Fastify from "fastify";
import { EventType, type BaseEvent } from "@ag-ui/client";
import { MessagePostRequestSchema } from "@cogniplane/shared-types";
import { GatewayMcpClient } from "../services/deep-agents/gateway-mcp-client.js";

import { testRuntimePolicy } from "../test-helpers/test-runtime-policy.js";
import { createProxyMcpUpstream } from "../test-helpers/mcp-route-test-support.js";
import {
  createTestApp,
  createTestToolContext,
  TEST_RUNTIME_TOKEN_SECRET
} from "../test-helpers/routes-test-support.js";
import { registerArtifactRoutes } from "../routes/artifacts.js";
import { LocalArtifactStorage } from "../services/artifacts/artifact-storage.js";
import { isArtifactPiiEligible } from "../services/artifacts/artifact-store.js";
import { generateRuntimeToken } from "../lib/runtime-token.js";
import { InMemoryAuditEventStore } from "../test-helpers/in-memory-audit-events.js";

function parseAguiEvents(payload: string): BaseEvent[] {
  return payload
    .split("\n\n")
    .map((chunk) => chunk.split("\n").find((line) => line.startsWith("data: ")))
    .filter((line): line is string => Boolean(line))
    .map((line) => JSON.parse(line.slice("data: ".length)) as BaseEvent);
}

// The MCP gateway is runtime-token-only: every /mcp request must carry a valid
// rt_* token, and tool contexts are bound to its tenant, session, user and runtime ID.
// Defaults mirror createTestToolContext (session-1 / test-user).
function mcpAuthHeaders(claims: { sid?: string; uid?: string; rid?: string } = {}): { authorization: string } {
  const sid = claims.sid ?? "session-1";
  return {
    authorization: `Bearer ${generateRuntimeToken(
      { sid, tid: "test-tenant", uid: claims.uid ?? "test-user", rid: claims.rid ?? `runtime-${sid}`, exp: "2099-01-01T00:00:00.000Z" },
      TEST_RUNTIME_TOKEN_SECRET
    )}`
  };
}


test("session lifecycle: create, stream, replay persisted history", async () => {
  const { app, runtimeManager } = await createTestApp();
  onTestFinished(() => app.close());
  const createResponse = await app.inject({
    method: "POST",
    url: "/sessions",
    headers: {
      "x-user-id": "platform-user"
    },
    payload: {
      name: "Regression session"
    }
  });

  expect(createResponse.statusCode).toBe(201);
  const createPayload = createResponse.json();
  const sessionId = createPayload.session.sessionId as string;
  runtimeManager.queueEvents(sessionId, [
    { type: "response.created", responseId: "resp-1" },
    {
      type: "response.tool.started",
      responseId: "resp-1",
      toolCall: {
        itemId: "cmd-1",
        kind: "command",
        title: "Shell command",
        status: "in_progress",
        command: "pwd",
        cwd: "/tmp/cogniplane-tests",
        server: null,
        toolName: null,
        input: "pwd",
        output: "",
        exitCode: null,
        durationMs: null
      }
    },
    {
      type: "response.tool.output.delta",
      responseId: "resp-1",
      itemId: "cmd-1",
      delta: "/tmp/cogniplane-tests\n"
    },
    {
      type: "response.tool.completed",
      responseId: "resp-1",
      toolCall: {
        itemId: "cmd-1",
        kind: "command",
        title: "Shell command",
        status: "completed",
        command: "pwd",
        cwd: "/tmp/cogniplane-tests",
        server: null,
        toolName: null,
        input: "pwd",
        output: "/tmp/cogniplane-tests\n",
        exitCode: 0,
        durationMs: 42
      }
    },
    { type: "response.output_text.delta", responseId: "resp-1", delta: "Hello" },
    { type: "response.output_text.delta", responseId: "resp-1", delta: " world" },
    { type: "response.output_item.done", responseId: "resp-1" },
    { type: "response.completed", responseId: "resp-1" }
  ]);

  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });

  const messageResponse = await fetch(`${baseUrl}/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3000",
      "x-user-id": "platform-user"
    },
    body: JSON.stringify({
      sessionId,
      text: "Say hello"
    })
  });

  expect(messageResponse.status).toBe(200);
  expect(messageResponse.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");

  const streamedBody = await messageResponse.text();
  const streamedEvents = parseAguiEvents(streamedBody);

  expect(streamedEvents[0]?.type).toBe(EventType.RUN_STARTED);
  expect(streamedEvents.at(-1)?.type).toBe(EventType.RUN_FINISHED);
  expect(
    streamedEvents.find((event) => event.type === EventType.TOOL_CALL_START)
  ).toMatchObject({ toolCallId: "cmd-1" });
  expect(
    streamedEvents.find((event) => event.type === EventType.TOOL_CALL_RESULT)
  ).toMatchObject({ toolCallId: "cmd-1", content: "/tmp/cogniplane-tests\n" });
  expect(
    streamedEvents
      .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
      .map((event) => event.delta)
  ).toEqual(["Hello", " world"]);

  const replayResponse = await app.inject({
    method: "GET",
    url: `/sessions/${sessionId}/messages`,
    headers: {
      "x-user-id": "platform-user"
    }
  });

  expect(replayResponse.statusCode).toBe(200);
  const replayPayload = replayResponse.json();
  expect(replayPayload.messages.length).toBe(2);
  expect(replayPayload.messages[0].role).toBe("user");
  expect(replayPayload.messages[0].content).toBe("Say hello");
  expect(replayPayload.messages[1].role).toBe("assistant");
  expect(replayPayload.messages[1].status).toBe("completed");
  expect(replayPayload.messages[1].content).toBe("Hello world");
  expect(replayPayload.messages[1].toolResults.length).toBe(1);
  expect(replayPayload.messages[1].toolResults[0].command).toBe("pwd");
  expect(replayPayload.messages[1].toolResults[0].output).toBe("/tmp/cogniplane-tests\n");
});

test("rejects concurrent turns on the same session", async () => {
  const { app, runtimeManager } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const createResponse = await app.inject({
    method: "POST",
    url: "/sessions",
    payload: {
      name: "Busy session"
    }
  });
  const sessionId = createResponse.json().session.sessionId as string;

  runtimeManager.busySessions.add(sessionId);

  const response = await app.inject({
    method: "POST",
    url: "/messages",
    payload: {
      sessionId,
      text: "This should be rejected"
    }
  });

  expect(response.statusCode).toBe(429);
  expect(response.json()).toEqual({
        error: "session_busy"
      });
});

// The turn's tool context keeps the security version that admitted the turn.
// After a security change of the account, the gateway refuses that turn's tool
// calls (services/auth/security-change.ts).
test("the turn's tool context keeps the requester's security version", async () => {
  const { app, runtimeManager, toolContexts } = await createTestApp();
  onTestFinished(async () => {
    await app.close();
  });
  const turn = async (headers: Record<string, string>) => {
    const created = await app.inject({ method: "POST", url: "/sessions", headers, payload: { name: "Versioned turn" } });
    const sessionId = created.json().session.sessionId as string;
    runtimeManager.queueEvents(sessionId, [
      { type: "response.created", responseId: `resp-${sessionId}` },
      { type: "response.completed", responseId: `resp-${sessionId}` }
    ]);
    const response = await app.inject({ method: "POST", url: "/messages", headers, payload: { sessionId, text: "Hello" } });
    expect(response.statusCode).toBe(200);
  };

  // A local session: the version that the session carries, not the account's version now.
  toolContexts.securityVersions.set("test-user", 8);
  await turn({ "x-test-session-security-version": "7" });
  // AUTH_MODE=dev-headers has no session: the account's version now.
  await turn({});
  // A user without a local account (WorkOS): none.
  await turn({ "x-user-id": "workos-user" });

  expect(toolContexts.ownerSecurityVersions).toEqual([7, 8, null]);
});

test("omitted artifact scope leaves the turn unscoped by default", async () => {
  const { app, sessions, artifacts, runtimeManager, toolContexts } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const session = await sessions.create("test-tenant", "platform-user", "Scoped artifacts");
  // A PDF goes through the fake processor and needs no storage read, so a
  // default-all scope would reach the runtime as artifact userInputs.
  const artifact = await artifacts.create({
    artifactType: "upload",
    sessionId: session.sessionId,
    userId: "platform-user",
    artifactName: "document.pdf",
    mimeType: "application/pdf",
    storageBackend: "local",
    storageKey: "artifacts/document.pdf",
    fileSizeBytes: 2_048,
    checksumSha256: "checksum",
    status: "ready",
    createdByType: "user"
  });
  // The route reads this list to find eligible artifacts. The test is only
  // meaningful if the seeded upload is in the list and eligible.
  const sessionArtifacts = await artifacts.listBySession("test-tenant", session.sessionId, "platform-user");
  expect(sessionArtifacts.map((candidate) => candidate.artifactId)).toEqual([artifact.artifactId]);
  expect(sessionArtifacts[0]).toMatchObject({ sessionId: session.sessionId, userId: "platform-user", status: "ready" });
  expect(isArtifactPiiEligible(artifact)).toBe(true);

  runtimeManager.queueEvents(session.sessionId, [
    { type: "response.created", responseId: "resp-artifact-default" },
    { type: "response.output_text.delta", responseId: "resp-artifact-default", delta: "Summary" },
    { type: "response.output_item.done", responseId: "resp-artifact-default" },
    { type: "response.completed", responseId: "resp-artifact-default" }
  ]);

  const payload = {
    sessionId: session.sessionId,
    text: "Summarize the uploaded document."
  };
  // The wire schema must keep an omitted scope omitted, not default it.
  expect(MessagePostRequestSchema.parse(payload)).not.toHaveProperty("artifactIds");

  const response = await app.inject({
    method: "POST",
    url: "/messages",
    headers: {
      "x-user-id": "platform-user"
    },
    payload
  });

  expect(response.statusCode).toBe(200);
  const streamedEvents = parseAguiEvents(response.body);
  expect(streamedEvents[0]?.type).toBe(EventType.RUN_STARTED);
  expect(streamedEvents.at(-1)?.type).toBe(EventType.RUN_FINISHED);
  expect(
    streamedEvents
      .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
      .map((event) => event.delta)
  ).toEqual(["Summary"]);

  expect(toolContexts.createdContexts).toHaveLength(1);
  const defaultScopedContext = toolContexts.createdContexts[0]?.metadata as {
    selectedArtifactIds: string[];
    runtimePolicy: { id: string };
  };
  expect(defaultScopedContext.selectedArtifactIds).toEqual([]);
  expect(defaultScopedContext.runtimePolicy.id).toBe("tenant-settings:test-tenant");
  expect(runtimeManager.runMessageInputs).toHaveLength(1);
  expect(runtimeManager.runMessageInputs[0]?.userInputs).toBe(undefined);
});

test("preserves an explicit empty artifact scope on a message turn", async () => {
  const { app, sessions, artifacts, runtimeManager, toolContexts } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const session = await sessions.create("test-tenant", "platform-user", "Manual empty scope");
  await artifacts.create({
    artifactType: "upload",
    sessionId: session.sessionId,
    userId: "platform-user",
    artifactName: "notes.txt",
    mimeType: "text/plain",
    storageBackend: "local",
    storageKey: "artifacts/notes.txt",
    fileSizeBytes: 128,
    checksumSha256: "checksum",
    status: "ready",
    createdByType: "user"
  });

  runtimeManager.queueEvents(session.sessionId, [
    { type: "response.created", responseId: "resp-explicit-empty" },
    { type: "response.output_item.done", responseId: "resp-explicit-empty" },
    { type: "response.completed", responseId: "resp-explicit-empty" }
  ]);

  const response = await app.inject({
    method: "POST",
    url: "/messages",
    headers: {
      "x-user-id": "platform-user"
    },
    payload: {
      sessionId: session.sessionId,
      text: "Reply without using uploaded files.",
      artifactIds: []
    }
  });

  expect(response.statusCode).toBe(200);
  const explicitEmptyScopeContext = toolContexts.createdContexts.at(-1)?.metadata as {
    selectedArtifactIds: string[];
    runtimePolicy: { id: string };
  };
  expect(explicitEmptyScopeContext.selectedArtifactIds).toEqual([]);
  expect(explicitEmptyScopeContext.runtimePolicy.id).toBe("tenant-settings:test-tenant");
  expect(runtimeManager.runMessageInputs.at(-1)?.prompt ?? "").not.toMatch(/Artifact context:/);
});

test("attaches extracted PDF text to the runtime turn for summaries", async () => {
  const { app, sessions, artifacts, runtimeManager, toolContexts } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const session = await sessions.create("test-tenant", "platform-user", "PDF fallback");
  const artifact = await artifacts.create({
    artifactType: "upload",
    sessionId: session.sessionId,
    userId: "platform-user",
    artifactName: "Document 2.pdf",
    mimeType: "application/pdf",
    storageBackend: "local",
    storageKey: "artifacts/document-2.pdf",
    fileSizeBytes: 10_400,
    checksumSha256: "checksum",
    status: "ready",
    createdByType: "user"
  });

  runtimeManager.queueEvents(session.sessionId, [
    { type: "response.created", responseId: "resp-pdf-fallback" },
    { type: "response.output_text.delta", responseId: "resp-pdf-fallback", delta: "Summary body." },
    { type: "response.output_item.done", responseId: "resp-pdf-fallback" },
    { type: "response.completed", responseId: "resp-pdf-fallback" }
  ]);

  const response = await app.inject({
    method: "POST",
    url: "/messages",
    headers: {
      "x-user-id": "platform-user"
    },
    payload: {
      sessionId: session.sessionId,
      text: "Make a summary.",
      artifactIds: [artifact.artifactId]
    }
  });

  expect(response.statusCode).toBe(200);
  expect(response.body).toMatch(/Summary body\./);
  const pdfContext = toolContexts.createdContexts.at(-1)?.metadata as {
    selectedArtifactIds: string[];
    runtimePolicy: { id: string };
  };
  expect(pdfContext.selectedArtifactIds).toEqual([
        artifact.artifactId
      ]);
  expect(pdfContext.runtimePolicy.id).toBe("tenant-settings:test-tenant");
  const userInputs = runtimeManager.runMessageInputs.at(-1)?.userInputs ?? [];
  expect(userInputs).toHaveLength(1);
  expect(userInputs[0]?.type).toBe("text");
  expect(userInputs[0]?.type === "text" ? userInputs[0].text : "").toMatch(/Document 2\.pdf/);
  expect(userInputs[0]?.type === "text" ? userInputs[0].text : "").toMatch(/Extracted PDF text for testing\./);
});

test("deleting a session aborts its runtime", async () => {
  const { app, runtimeManager } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const createResponse = await app.inject({
    method: "POST",
    url: "/sessions",
    headers: {
      "x-user-id": "platform-user"
    },
    payload: {
      name: "Disposable session"
    }
  });
  const sessionId = createResponse.json().session.sessionId as string;

  const deleteResponse = await app.inject({
    method: "DELETE",
    url: `/sessions/${sessionId}`,
    headers: {
      "x-user-id": "platform-user"
    }
  });

  expect(deleteResponse.statusCode).toBe(204);
  expect(runtimeManager.abortedSessions).toEqual([
        {
          tenantId: "test-tenant",
          sessionId,
          userId: "platform-user"
        }
      ]);
});

test("uploads a user artifact, lists it on the session, and downloads it with a token", async () => {
  const { app, auditEvents } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const createResponse = await app.inject({
    method: "POST",
    url: "/sessions",
    headers: {
      "x-user-id": "platform-user"
    },
    payload: {
      name: "Artifact session"
    }
  });
  const sessionId = createResponse.json().session.sessionId as string;
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });

  const form = new FormData();
  form.set("sessionId", sessionId);
  form.set("file", new Blob(["artifact body"], { type: "text/plain" }), "notes.txt");

  const uploadResponse = await fetch(`${baseUrl}/artifacts`, {
    method: "POST",
    headers: {
      origin: "http://localhost:3000",
      "x-user-id": "platform-user"
    },
    body: form
  });

  expect(uploadResponse.status).toBe(201);
  const uploadPayload = await uploadResponse.json();
  const artifactId = uploadPayload.artifact.artifactId as string;
  expect(uploadPayload.artifact.artifactName).toBe("notes.txt");
  expect(uploadPayload.artifact.mimeType).toBe("text/plain");

  const listResponse = await app.inject({
    method: "GET",
    url: `/sessions/${sessionId}/artifacts`,
    headers: {
      "x-user-id": "platform-user"
    }
  });

  expect(listResponse.statusCode).toBe(200);
  const listPayload = listResponse.json();
  expect(listPayload.artifacts.length).toBe(1);
  expect(listPayload.artifacts[0].artifactId).toBe(artifactId);
  expect(listPayload.artifacts[0].status).toBe("ready");

  const tokenResponse = await app.inject({
    method: "POST",
    url: `/artifacts/${artifactId}/download-token`,
    headers: {
      "x-user-id": "platform-user"
    }
  });

  expect(tokenResponse.statusCode).toBe(200);
  const tokenPayload = tokenResponse.json();
  expect(tokenPayload.download.url as string).toMatch(/^\/downloads\/download-1$/);

  const downloadResponse = await app.inject({
    method: "GET",
    url: tokenPayload.download.url as string,
    headers: {
      "x-user-id": "platform-user"
    }
  });

  expect(downloadResponse.statusCode).toBe(200);
  expect(downloadResponse.headers["content-type"]).toBe("text/plain");
  expect(downloadResponse.body).toBe("artifact body");
  expect(auditEvents.events.filter((event) => event.type === "artifact_uploaded").length).toBe(1);
  expect(auditEvents.events.filter((event) => event.type === "artifact_downloaded").length).toBe(1);
});

test("a download token is the credential: it works without identity headers, once", async () => {
  const { app } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const createResponse = await app.inject({
    method: "POST",
    url: "/sessions",
    headers: { "x-user-id": "user-a" },
    payload: { name: "Artifact session" }
  });
  const sessionId = createResponse.json().session.sessionId as string;
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });

  const form = new FormData();
  form.set("sessionId", sessionId);
  form.set("file", new Blob(["secret body"], { type: "text/plain" }), "secret.txt");

  const uploadResponse = await fetch(`${baseUrl}/artifacts`, {
    method: "POST",
    headers: { origin: "http://localhost:3000", "x-user-id": "user-a" },
    body: form
  });
  expect(uploadResponse.status).toBe(201);
  const artifactId = (await uploadResponse.json()).artifact.artifactId as string;

  const tokenResponse = await app.inject({
    method: "POST",
    url: `/artifacts/${artifactId}/download-token`,
    headers: { "x-user-id": "user-a" }
  });
  expect(tokenResponse.statusCode).toBe(200);
  const tokenUrl = tokenResponse.json().download.url as string;

  // Browser navigations and <img> tags send no identity, so the single-use
  // token alone authorizes the download.
  const download = await app.inject({ method: "GET", url: tokenUrl });
  expect(download.statusCode).toBe(200);
  expect(download.body).toBe("secret body");

  const replay = await app.inject({ method: "GET", url: tokenUrl, headers: { "x-user-id": "user-a" } });
  expect(replay.statusCode).toBe(404);
});

// Personal artifacts survive the deletion of their chat (artifactReadAccessSql):
// the owner can mint a new token for the artifact, so an outstanding token keeps
// working too. DOWNLOAD_TOKEN_GATING checks no session status for a personal session.
test("a download token for a personal artifact keeps working after its chat is deleted", async () => {
  const { app, sessions } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const createResponse = await app.inject({
    method: "POST",
    url: "/sessions",
    headers: {
      "x-user-id": "platform-user"
    },
    payload: {
      name: "Revoked download session"
    }
  });
  const sessionId = createResponse.json().session.sessionId as string;
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });

  const form = new FormData();
  form.set("sessionId", sessionId);
  form.set("file", new Blob(["artifact body"], { type: "text/plain" }), "notes.txt");

  const uploadResponse = await fetch(`${baseUrl}/artifacts`, {
    method: "POST",
    headers: {
      origin: "http://localhost:3000",
      "x-user-id": "platform-user"
    },
    body: form
  });

  expect(uploadResponse.status).toBe(201);
  const uploadPayload = await uploadResponse.json();
  const artifactId = uploadPayload.artifact.artifactId as string;

  const tokenResponse = await app.inject({
    method: "POST",
    url: `/artifacts/${artifactId}/download-token`,
    headers: {
      "x-user-id": "platform-user"
    }
  });

  expect(tokenResponse.statusCode).toBe(200);
  const tokenUrl = tokenResponse.json().download.url as string;

  expect(await sessions.remove("test-tenant", sessionId, "platform-user")).toEqual({ releasedSandboxId: null });

  const downloadResponse = await app.inject({
    method: "GET",
    url: tokenUrl
  });

  expect(downloadResponse.statusCode).toBe(200);
  expect(downloadResponse.body).toBe("artifact body");
});

test("uploads a PDF as a single visible artifact and keeps conversion on demand", async () => {
  const { app, artifacts, auditEvents } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const createResponse = await app.inject({
    method: "POST",
    url: "/sessions",
    headers: {
      "x-user-id": "platform-user"
    },
    payload: {
      name: "PDF processing session"
    }
  });
  const sessionId = createResponse.json().session.sessionId as string;
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });

  const form = new FormData();
  form.set("sessionId", sessionId);
  form.set("file", new Blob(["pdf-binary-placeholder"], { type: "application/pdf" }), "report.pdf");

  const uploadResponse = await fetch(`${baseUrl}/artifacts`, {
    method: "POST",
    headers: {
      origin: "http://localhost:3000",
      "x-user-id": "platform-user"
    },
    body: form
  });

  expect(uploadResponse.status).toBe(201);
  const uploadPayload = await uploadResponse.json();
  const sourceArtifactId = uploadPayload.artifact.artifactId as string;
  expect(uploadPayload.artifact.status).toBe("ready");

  const sessionArtifacts = await artifacts.listBySession("test-tenant", sessionId, "platform-user");
  const sourceArtifact = sessionArtifacts.find((artifact) => artifact.artifactId === sourceArtifactId);
  const derivedArtifact = sessionArtifacts.find(
    (artifact) => artifact.artifactType === "derived" && artifact.sourceArtifactId === sourceArtifactId
  );

  expect(sourceArtifact).toBeTruthy();
  expect(sourceArtifact?.status).toBe("ready");
  expect((sourceArtifact?.detail.processing as { state?: string } | undefined)?.state).toBe(undefined);
  expect(derivedArtifact).toBe(undefined);
  const listResponse = await app.inject({
    method: "GET",
    url: `/sessions/${sessionId}/artifacts`,
    headers: {
      "x-user-id": "platform-user"
    }
  });
  expect(listResponse.statusCode).toBe(200);
  expect(listResponse.json().artifacts.length).toBe(1);
  expect(listResponse.json().artifacts[0].artifactId).toBe(sourceArtifactId);
  expect(auditEvents.events.filter((event) => event.type === "artifact_uploaded").length).toBe(1);
});

test("lists pending approvals and resolves a decision", async () => {
  const { app, approvals, runtimeManager, sessions } = await createTestApp();
  // The approvals list needs read access to an existing session.
  const sessionId = (await sessions.create("test-tenant", "test-user", "Approvals")).sessionId;
  onTestFinished(async () => {
        await app.close();
      });

  approvals.rows.set("approval-1", {
    approvalId: "approval-1",
    tenantId: "test-tenant",
    sessionId,
    userId: "test-user",
    runtimeId: "runtime-1",
    turnId: "turn-1",
    itemId: "cmd-1",
    requestMethod: "item/commandExecution/requestApproval",
    requestId: "1",
    kind: "command_execution",
    title: "Approve shell command",
    summary: "pwd",
    status: "pending",
    decision: null,
    toolCallId: "card-1",
    requestPayload: { policyApproval: { toolContextId: "internal-context", argumentHash: "internal-hash" } },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    resolvedAt: null,
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  });

  const listResponse = await app.inject({
    method: "GET",
    url: `/sessions/${sessionId}/approvals`
  });

  expect(listResponse.statusCode).toBe(200);
  expect(listResponse.headers["cache-control"]).toBe("private, no-store");
  expect(listResponse.json().approvals.length).toBe(1);
  // The read names the card of the proposed call; the decision still takes the approval ID.
  expect(listResponse.json().approvals[0]).toEqual({
    approvalId: "approval-1", sessionId, itemId: "cmd-1", toolCallId: "card-1",
    kind: "command_execution", title: "Approve shell command", summary: "pwd", status: "pending",
    allowForTurn: true
  });

  // A durable write (memory_save) is approved for its exact values only: the read offers no turn option,
  // as the live event does not.
  approvals.rows.set("approval-memory", {
    ...approvals.rows.get("approval-1")!,
    approvalId: "approval-memory", itemId: "approval-memory", kind: "mcp_tool", title: 'Replace memory "units"',
    requestMethod: "policy/toolApproval",
    requestPayload: { name: "units", content: "metric", bound: { previousContentSha256: null } }
  });
  const withMemory = (await app.inject({ method: "GET", url: `/sessions/${sessionId}/approvals` })).json().approvals;
  expect(withMemory.find((row: { approvalId: string }) => row.approvalId === "approval-memory"))
    .toMatchObject({ allowForTurn: false });
  approvals.rows.delete("approval-memory");

  // A session the caller cannot read gives no list, even for its own approval rows.
  const hidden = await sessions.create("test-tenant", "another-user", "Hidden");
  expect((await app.inject({ method: "GET", url: `/sessions/${hidden.sessionId}/approvals` })).statusCode).toBe(404);

  const decisionResponse = await app.inject({
    method: "POST",
    url: "/approvals/approval-1/decision",
    payload: {
      decision: "approve"
    }
  });

  expect(decisionResponse.statusCode).toBe(200);
  expect(runtimeManager.resolvedApprovals).toEqual([
        {
          approvalId: "approval-1",
          tenantId: "test-tenant",
          userId: "test-user",
          decision: "approve",
          rememberForTurn: undefined
        }
      ]);
});

test("serves the managed MCP tool and resolves context from toolContextId", async () => {
  const { app, sessions, messages, toolContexts } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const session = await sessions.create("test-tenant", "test-user", "Managed MCP");
  await messages.create({
    tenantId: "test-tenant",
    sessionId: session.sessionId,
    userId: "test-user",
    role: "assistant",
    status: "completed",
    content: "Stored assistant message"
  });
  const toolContext = await createTestToolContext(toolContexts, {
    sessionId: session.sessionId
  });

  const response = await app.inject({
    method: "POST",
    url: "/mcp/managed-session-context",
    headers: mcpAuthHeaders({ sid: session.sessionId, rid: toolContext.runtimeId }),
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "session_context",
        arguments: {
          toolContextId: toolContext.toolContextId,
          recentMessageCount: 1
        }
      }
    }
  });

  expect(response.statusCode).toBe(200);
  const payload = response.json();
  expect(payload.result.isError).toBe(false);
  expect(payload.result.structuredContent.session.sessionId).toBe(session.sessionId);
});

test("managed MCP tools/list advertises output schemas accepted by the current client", async () => {
  const { app, toolContexts } = await createTestApp();
  await createTestToolContext(toolContexts, { metadata: { runtimePolicy: {
    ...testRuntimePolicy, enabledMcpServers: ["managed-session-context"],
    enabledToolIds: [...testRuntimePolicy.enabledToolIds, "write_artifact"]
  } } });
  const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  const client = new GatewayMcpClient({
    servers: [{ id: "managed", url: `${baseUrl}/mcp/managed-session-context`, authorization: mcpAuthHeaders().authorization }],
    resolveInvocation: () => undefined,
    logger: { warn: () => {} },
    sessionId: "test-session"
  });

  try {
    const response = await app.inject({
      method: "POST",
      url: "/mcp/managed-session-context",
      headers: mcpAuthHeaders(),
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list"
      }
    });

    expect(response.statusCode).toBe(200);
    const advertisedTool = response
      .json()
      .result.tools.find((entry: { name: string }) => entry.name === "write_artifact");
    expect(advertisedTool.outputSchema.type).toBe("object");
    expect(advertisedTool.outputSchema.oneOf).toHaveLength(2);

    const [toolset] = await client.loadTools();
    expect(toolset?.tools.map((tool) => tool.name)).toContain("write_artifact");
  } finally {
    await client.close();
    await app.close();
  }
});

test("managed MCP tools/list only exposes tools enabled by the active runtime policy", async () => {
  const { app, toolContexts } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const sessionId = "session-filtered-tools";
  await createTestToolContext(toolContexts, {
    sessionId,
    runtimeId: "runtime-session-filtered-tools",
    metadata: {
      runtimePolicy: {
        ...testRuntimePolicy,
        enabledToolIds: ["session_context", "list_artifacts"],
        enabledMcpServers: ["managed-session-context"]
      }
    }
  });

  const runtimeToken = generateRuntimeToken(
    { sid: sessionId, tid: "test-tenant", uid: "test-user", rid: "runtime-session-filtered-tools", exp: "2099-01-01T00:00:00.000Z" },
    TEST_RUNTIME_TOKEN_SECRET
  );

  const response = await app.inject({
    method: "POST",
    url: "/mcp/managed-session-context",
    headers: {
      authorization: `Bearer ${runtimeToken}`
    },
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list"
    }
  });

  expect(response.statusCode).toBe(200);
  const toolNames = response.json().result.tools.map((entry: { name: string }) => entry.name);
  expect(toolNames).toEqual(["session_context", "list_artifacts"]);
});

test("lists and reads scoped text artifacts through the managed MCP server", async () => {
  const { app, sessions, artifacts, toolContexts } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const session = await sessions.create("test-tenant", "test-user", "Artifact MCP");
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const form = new FormData();
  form.set("sessionId", session.sessionId);
  form.set("file", new Blob(["artifact text content"], { type: "text/plain" }), "scope.txt");

  const uploadResponse = await fetch(`${baseUrl}/artifacts`, {
    method: "POST",
    headers: {
      origin: "http://localhost:3000",
      "x-user-id": "test-user"
    },
    body: form
  });
  const uploadPayload = await uploadResponse.json();
  const artifactId = uploadPayload.artifact.artifactId as string;

  const toolContext = await createTestToolContext(toolContexts, {
    sessionId: session.sessionId,
    userId: "test-user",
    metadata: {
      selectedArtifactIds: [artifactId]
    }
  });

  const listResponse = await app.inject({
    method: "POST",
    url: "/mcp/managed-session-context",
    headers: mcpAuthHeaders({ sid: session.sessionId, rid: toolContext.runtimeId }),
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "list_artifacts",
        arguments: {
          toolContextId: toolContext.toolContextId
        }
      }
    }
  });

  expect(listResponse.statusCode).toBe(200);
  expect(listResponse.json().result.structuredContent.artifacts.length).toBe(1);
  expect(listResponse.json().result.structuredContent.artifacts[0].artifactId).toBe(artifactId);

  const readResponse = await app.inject({
    method: "POST",
    url: "/mcp/managed-session-context",
    headers: mcpAuthHeaders({ sid: session.sessionId, rid: toolContext.runtimeId }),
    payload: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "read_text_artifact",
        arguments: {
          toolContextId: toolContext.toolContextId,
          artifactId
        }
      }
    }
  });

  expect(readResponse.statusCode).toBe(200);
  expect(readResponse.json().result.structuredContent.content).toBe("artifact text content");
  expect(await artifacts.getOwned("test-tenant", artifactId, "test-user")).toBeTruthy();
});

test("denies managed MCP tools that are not enabled by the runtime policy", async () => {
  const { app, toolContexts } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const toolContext = await createTestToolContext(toolContexts, {
    runtimePolicyId: "baseline-chat",
    metadata: {
      runtimePolicy: {
        ...testRuntimePolicy,
        id: "baseline-chat",
        label: "Baseline chat",
        allowCommandExecution: false,
        autoApproveReadOnlyTools: false,
        enabledToolIds: ["write_artifact"],
        enabledMcpServers: ["managed-session-context"]
      }
    }
  });

  const response = await app.inject({
    method: "POST",
    url: "/mcp/managed-session-context",
    headers: mcpAuthHeaders(),
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "session_context",
        arguments: {
          toolContextId: toolContext.toolContextId
        }
      }
    }
  });

  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: -32000,
          message:
            "Managed tool session_context is not allowed by runtime policy baseline-chat."
          }
      });
});

test("allows write_artifact through the baseline runtime policy", async () => {
  const { app, sessions, artifacts, toolContexts } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });
  const session = await sessions.create("test-tenant", "test-user", "baseline artifact");

  const toolContext = await createTestToolContext(toolContexts, {
    sessionId: session.sessionId,
    runtimeId: `runtime-${session.sessionId}`,
    runtimePolicyId: "baseline-chat",
    metadata: {
      runtimePolicy: {
        ...testRuntimePolicy,
        id: "baseline-chat",
        label: "Baseline chat",
        allowCommandExecution: false,
        autoApproveReadOnlyTools: false,
        enabledToolIds: ["write_artifact"],
        enabledMcpServers: ["managed-session-context"]
      }
    }
  });

  const response = await app.inject({
    method: "POST",
    url: "/mcp/managed-session-context",
    headers: mcpAuthHeaders({ sid: session.sessionId, rid: `runtime-${session.sessionId}` }),
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "write_artifact",
        arguments: {
          toolContextId: toolContext.toolContextId,
          name: "baseline.txt",
          content: "saved from baseline"
        }
      }
    }
  });

  expect(response.statusCode).toBe(200);
  const payload = response.json();
  expect(payload.result.isError).toBe(false);
  expect(payload.result.structuredContent.artifactName).toBe("baseline.txt");

  const artifactId = String(payload.result.structuredContent.artifactId);
  const artifact = await artifacts.getOwned("test-tenant", artifactId, "test-user");
  expect(artifact).toBeTruthy();
  if (!artifact) {
    throw new Error("Expected write_artifact to persist an artifact");
  }
  expect(artifact.artifactName).toBe("baseline.txt");
});

test("read-only managed tools are not blocked when autoApproveReadOnlyTools is off", async () => {
  // autoApproveReadOnlyTools controls whether the runtime's approval layer
  // (Claude's in-sandbox canUseTool) prompts for read-only tools — it is NOT a
  // gateway allow/deny gate. With the flag off, the approval already happened
  // before the HTTP call; the gateway must dispatch the tool, not refuse it.
  const { app, sessions, messages, toolContexts } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const session = await sessions.create("test-tenant", "test-user", "No auto-approve");
  await messages.create({
    tenantId: "test-tenant",
    sessionId: session.sessionId,
    userId: "test-user",
    role: "assistant",
    status: "completed",
    content: "Stored assistant message"
  });
  const toolContext = await createTestToolContext(toolContexts, {
    sessionId: session.sessionId,
    metadata: {
      runtimePolicy: {
        ...testRuntimePolicy,
        autoApproveReadOnlyTools: false
      }
    }
  });

  const response = await app.inject({
    method: "POST",
    url: "/mcp/managed-session-context",
    headers: mcpAuthHeaders({ sid: session.sessionId, rid: toolContext.runtimeId }),
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "session_context",
        arguments: {
          toolContextId: toolContext.toolContextId,
          recentMessageCount: 1
        }
      }
    }
  });

  expect(response.statusCode).toBe(200);
  const payload = response.json();
  expect(payload.error).toBeUndefined();
  expect(payload.result.isError).toBe(false);
});

test("surfaces managed MCP broker errors as JSON-RPC failures", async () => {
  const { app, toolContexts } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const toolContext = await createTestToolContext(toolContexts, {
    sessionId: uuidv7()
  });

  const response = await app.inject({
    method: "POST",
    url: "/mcp/managed-session-context",
    headers: mcpAuthHeaders({ sid: toolContext.sessionId, rid: toolContext.runtimeId }),
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "session_context",
        arguments: {
          toolContextId: toolContext.toolContextId
        }
      }
    }
  });

  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: -32000,
          message: "Session not found for tool context."
        }
      });
});

test("forwards proxy MCP calls with validated context headers", async () => {
  const { upstream, upstreamUrl, upstreamRequests } = await createProxyMcpUpstream();
  const { app, toolContexts } = await createTestApp({
    proxyUpstreamUrl: `${upstreamUrl}/`
  });
  onTestFinished(async () => {
        await Promise.all([app.close(), upstream.close()]);
      });

  const toolContext = await createTestToolContext(toolContexts, {
    metadata: {
      runtimePolicy: {
        ...testRuntimePolicy,
        enabledMcpServers: [...testRuntimePolicy.enabledMcpServers, "test-proxy"],
        enabledToolIds: [...testRuntimePolicy.enabledToolIds, "test-proxy"]
      }
    }
  });

  const response = await app.inject({
    method: "POST",
    url: "/mcp/test-proxy",
    headers: mcpAuthHeaders(),
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "echo",
        arguments: {
          toolContextId: toolContext.toolContextId,
          query: "session summary"
        }
      }
    }
  });

  expect(response.statusCode).toBe(200);
  const toolRequests = upstreamRequests.filter((request) => request.body.method === "tools/call");
  expect(toolRequests).toHaveLength(1);
  expect(response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
          isError: false,
          structuredContent: {
            echoedArguments: {
              query: "session summary"
            }
          }
        }
      });
  expect(toolRequests[0].body).toEqual({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "echo",
          arguments: {
            query: "session summary"
          }
        }
      });
  expect(toolRequests[0].headers["x-framework-user-id"]).toBe("test-user");
  expect(toolRequests[0].headers["x-framework-session-id"]).toBe("session-1");
  expect(toolRequests[0].headers["x-framework-runtime-id"]).toBe("runtime-session-1");

  expect(toolRequests[0].headers["x-framework-signature-version"]).toBe("v2");
  expect(toolRequests[0].headers["x-framework-tenant-id"]).toBe("test-tenant");
  expect(toolRequests[0].headers["x-framework-server-id"]).toBe("test-proxy");

  // The signature must verify under the per-server key derived for
  // (test-tenant, test-proxy), over the raw body the upstream received. It must
  // NOT verify under the deployment-wide upstream secret or the raw
  // DATA_ENCRYPTION_SECRET: an upstream holds only its own per-server key, so it
  // cannot sign for another server or tenant.
  const { proxyServerSigningKey, verifyProxyHeaders } = await import(
    "../lib/mcp-proxy-signature.js"
  );
  const { createTestConfig } = await import("../test-helpers/test-config.js");
  const { proxySignatureSecret } = await import("../lib/derived-secrets.js");
  const rootSecret = createTestConfig().DATA_ENCRYPTION_SECRET;
  const upstreamSecret = proxySignatureSecret(rootSecret);
  const serverKey = proxyServerSigningKey(upstreamSecret, {
    tenantId: "test-tenant",
    serverId: "test-proxy"
  });
  const { headers, rawBody } = toolRequests[0];
  const options = { serverId: "test-proxy", maxAgeMs: 60_000 };

  const verified = verifyProxyHeaders(headers, rawBody, serverKey, options);
  expect(verified).toMatchObject({
    ok: true,
    tenantId: "test-tenant",
    serverId: "test-proxy",
    nonce: headers["x-framework-nonce"]
  });

  for (const wrongKey of [upstreamSecret, rootSecret]) {
    expect(verifyProxyHeaders(headers, rawBody, wrongKey, options).ok).toBe(false);
  }
  expect(verifyProxyHeaders(headers, `${rawBody} `, serverKey, options)).toEqual({
    ok: false,
    reason: "body_mismatch"
  });
});

test("rejects invalid message payloads with a 400 response", async () => {
  const { app } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const response = await app.inject({
    method: "POST",
    url: "/messages",
    payload: {
      sessionId: "not-a-uuid",
      text: ""
    }
  });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({
        error: "invalid_request",
        details: [
          {
            path: "sessionId",
            message: "Invalid UUID"
          },
          {
            path: "text",
            message: "Too small: expected string to have >=1 characters"
          }
        ]
      });
});

test("rejects invalid session payloads with a 400 response", async () => {
  const { app } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const response = await app.inject({
    method: "POST",
    url: "/sessions",
    payload: {
      name: ""
    }
  });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({
        error: "invalid_request",
        details: [
          {
            path: "name",
            message: "Too small: expected string to have >=1 characters"
          }
        ]
      });
});

test("allows CORS preflight for tenant-scoped session requests", async () => {
  const { app } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const response = await app.inject({
    method: "OPTIONS",
    url: "/sessions",
    headers: {
      origin: "http://localhost:3000",
      "access-control-request-method": "GET",
      "access-control-request-headers": "X-User-Id, X-Tenant-Id"
    }
  });

  expect(response.statusCode).toBe(204);
  expect(response.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
  expect(String(response.headers["access-control-allow-headers"] ?? "")).toMatch(/X-Tenant-Id/i);
});

test("allows CORS preflight for PATCH requests (message feedback, policy rule edits)", async () => {
  const { app } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const response = await app.inject({
    method: "OPTIONS",
    url: "/messages/some-message-id/feedback",
    headers: {
      origin: "http://localhost:3000",
      "access-control-request-method": "PATCH",
      "access-control-request-headers": "Content-Type, X-User-Id, X-Tenant-Id"
    }
  });

  expect(response.statusCode).toBe(204);
  expect(response.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
  expect(String(response.headers["access-control-allow-methods"] ?? "")).toMatch(/\bPATCH\b/);
});

test("rate limits session creation per user with a structured 429 response", async () => {
  const { app } = await createTestApp({
    SESSION_CREATE_LIMIT_PER_USER_PER_WINDOW: 1
  });
  onTestFinished(async () => {
        await app.close();
      });

  const first = await app.inject({
    method: "POST",
    url: "/sessions",
    headers: {
      "x-user-id": "platform-user",
      "x-tenant-id": "tenant-a"
    },
    payload: {
      name: "First"
    }
  });
  expect(first.statusCode).toBe(201);

  const second = await app.inject({
    method: "POST",
    url: "/sessions",
    headers: {
      "x-user-id": "platform-user",
      "x-tenant-id": "tenant-a"
    },
    payload: {
      name: "Second"
    }
  });

  expect(second.statusCode).toBe(429);
  expect(second.json().error).toBe("limit_exceeded");
  expect(second.json().limitType).toBe("rate_limit");
  expect(second.json().scope).toBe("user");
  expect(second.json().resource).toBe("session_create");
});

test("rate limits message turns per tenant before runtime execution starts", async () => {
  const { app, sessions, runtimeManager } = await createTestApp({
    MESSAGE_LIMIT_PER_TENANT_PER_WINDOW: 1
  });
  onTestFinished(async () => {
        await app.close();
      });

  const sessionA = await sessions.create("test-tenant", "user-a", "Tenant limited A");
  const sessionB = await sessions.create("test-tenant", "user-b", "Tenant limited B");

  runtimeManager.queueEvents(sessionA.sessionId, [
    { type: "response.created", responseId: "resp-tenant-1" },
    { type: "response.completed", responseId: "resp-tenant-1" }
  ]);

  const first = await app.inject({
    method: "POST",
    url: "/messages",
    headers: {
      "x-user-id": "user-a",
      "x-tenant-id": "tenant-shared"
    },
    payload: {
      sessionId: sessionA.sessionId,
      text: "First tenant-scoped message."
    }
  });
  expect(first.statusCode).toBe(200);

  const second = await app.inject({
    method: "POST",
    url: "/messages",
    headers: {
      "x-user-id": "user-b",
      "x-tenant-id": "tenant-shared"
    },
    payload: {
      sessionId: sessionB.sessionId,
      text: "Second tenant-scoped message."
    }
  });

  expect(second.statusCode).toBe(429);
  expect(second.json().error).toBe("limit_exceeded");
  expect(second.json().scope).toBe("tenant");
  expect(second.json().resource).toBe("message_turn");
  expect(runtimeManager.runMessageInputs.length).toBe(1);
});

test("enforces daily per-user turn quotas before runtime execution starts", async () => {
  const { app, sessions, runtimeManager, messages } = await createTestApp({
    TURN_QUOTA_PER_USER_PER_DAY: 1
  });
  onTestFinished(async () => {
        await app.close();
      });

  const session = await sessions.create("tenant-a", "quota-user", "Quota limited");

  runtimeManager.queueEvents(session.sessionId, [
    { type: "response.created", responseId: "resp-quota-1" },
    { type: "response.completed", responseId: "resp-quota-1" }
  ]);

  const first = await app.inject({
    method: "POST",
    url: "/messages",
    headers: {
      "x-user-id": "quota-user",
      "x-tenant-id": "tenant-a"
    },
    payload: {
      sessionId: session.sessionId,
      text: "First quota-counted message."
    }
  });
  expect(first.statusCode).toBe(200);

  const messageCountBefore = (await messages.listBySession("tenant-a", session.sessionId, "quota-user")).messages.length;
  const second = await app.inject({
    method: "POST",
    url: "/messages",
    headers: {
      "x-user-id": "quota-user",
      "x-tenant-id": "tenant-a"
    },
    payload: {
      sessionId: session.sessionId,
      text: "Second quota-counted message."
    }
  });

  expect(second.statusCode).toBe(429);
  expect(second.json().error).toBe("limit_exceeded");
  expect(second.json().limitType).toBe("usage_quota");
  expect(second.json().scope).toBe("user");
  const messageCountAfter = (await messages.listBySession("tenant-a", session.sessionId, "quota-user")).messages.length;
  expect(messageCountAfter).toBe(messageCountBefore);
  expect(runtimeManager.runMessageInputs.length).toBe(1);
});

test("GET /models returns the hardcoded model list", async () => {
  const { app } = await createTestApp();
  onTestFinished(async () => { await app.close(); });

  const response = await app.inject({
    method: "GET",
    url: "/models",
    headers: { "x-user-id": "platform-user" }
  });

  expect(response.statusCode).toBe(200);
  const body = response.json() as {
    models: Array<{ id: string; displayName: string; description: string; isDefault: boolean; provider: string; supportedEfforts: string[] }>;
    showEffortSelector: boolean;
  };
  expect(Array.isArray(body.models)).toBeTruthy();
  expect(body.models.length > 0).toBeTruthy();
  expect(body.showEffortSelector).toBe(false);
  const defaultModel = body.models.find((m) => m.isDefault);
  expect(defaultModel).toBeTruthy();
  if (!defaultModel) {
    throw new Error("Expected the model catalog to include a default model");
  }
  expect(defaultModel.id).toBe("deepagents/claude-haiku-5-5");
  // Reasoning-capable models advertise effort levels. The Anthropic default
  // supports the low/medium/high/xhigh/max scale.
  expect(defaultModel.supportedEfforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
});

// Per-provider filtering of /models is covered comprehensively by
// routes/models.test.ts (anthropic-only, single-provider, empty-state). The
// former "lists every model with the anthropic provider" duplicate here has
// been dropped; the default-model contract test above is the unique coverage
// this integration app adds.

test("POST /messages accepts optional model override", async () => {
  const { app, runtimeManager } = await createTestApp();
  onTestFinished(async () => { await app.close(); });

  const createResponse = await app.inject({
    method: "POST",
    url: "/sessions",
    headers: { "x-user-id": "platform-user" },
    payload: { name: "model-override-test" }
  });
  const { session } = createResponse.json() as { session: { sessionId: string } };

  runtimeManager.queueEvents(session.sessionId, [
    { type: "response.created", responseId: "resp-1" },
    { type: "response.completed", responseId: "resp-1", status: "completed", tokenUsage: undefined, costUsd: undefined, modelName: "deepagents/claude-haiku-4-5" }
  ]);

  const msgResponse = await app.inject({
    method: "POST",
    url: "/messages",
    headers: { "x-user-id": "platform-user" },
    payload: { sessionId: session.sessionId, text: "hello", model: "deepagents/claude-haiku-4-5" }
  });

  expect(msgResponse.statusCode).toBe(200);
  expect(runtimeManager.runMessageInputs.at(-1)?.model).toBe("deepagents/claude-haiku-4-5");
});



test("POST /messages passes a supported effort through to the runtime", async () => {
  const { app, runtimeManager } = await createTestApp();
  onTestFinished(async () => { await app.close(); });

  const createResponse = await app.inject({
    method: "POST",
    url: "/sessions",
    headers: { "x-user-id": "platform-user" },
    payload: { name: "effort-passthrough-test" }
  });
  const { session } = createResponse.json() as { session: { sessionId: string } };

  runtimeManager.queueEvents(session.sessionId, [
    { type: "response.created", responseId: "resp-1" },
    { type: "response.completed", responseId: "resp-1", status: "completed", tokenUsage: undefined, costUsd: undefined, modelName: "deepagents/claude-sonnet-5" }
  ]);

  const msgResponse = await app.inject({
    method: "POST",
    url: "/messages",
    headers: { "x-user-id": "platform-user" },
    payload: { sessionId: session.sessionId, text: "hello", model: "deepagents/claude-sonnet-5", effort: "medium" }
  });

  expect(msgResponse.statusCode).toBe(200);
  // Effort reaches runMessage so the graph can bake it into initChatModel.
  expect(runtimeManager.runMessageInputs.at(-1)?.effort).toBe("medium");
});

test("POST /messages rejects an unsupported effort for the selected model", async () => {
  const { app } = await createTestApp();
  onTestFinished(async () => { await app.close(); });

  const createResponse = await app.inject({
    method: "POST",
    url: "/sessions",
    headers: { "x-user-id": "platform-user" },
    payload: { name: "invalid-effort-test" }
  });
  const { session } = createResponse.json() as { session: { sessionId: string } };

  const msgResponse = await app.inject({
    method: "POST",
    url: "/messages",
    headers: { "x-user-id": "platform-user" },
    payload: { sessionId: session.sessionId, text: "hello", model: "deepagents/claude-sonnet-5", effort: "xhigh" }
  });

  expect(msgResponse.statusCode).toBe(400);
  expect(msgResponse.body).toMatch(/deepagents\/claude-sonnet-5/);
});

test("GET /artifacts/:id/preview-text returns extracted text for a ready PDF artifact", async () => {
  const { app, sessions, artifacts } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const session = await sessions.create("test-tenant", "platform-user", "Preview text session");

  const artifact = await artifacts.create({
    artifactType: "upload",
    sessionId: session.sessionId,
    userId: "platform-user",
    artifactName: "document.pdf",
    mimeType: "application/pdf",
    storageBackend: "local",
    storageKey: "platform-user/session/document.pdf",
    fileSizeBytes: 1024,
    checksumSha256: "abc123",
    status: "ready",
    createdByType: "user"
  });

  const response = await app.inject({
    method: "GET",
    url: `/artifacts/${artifact.artifactId}/preview-text`,
    headers: {
      "x-user-id": "platform-user"
    }
  });

  expect(response.statusCode).toBe(200);
  expect(response.json().text).toBe("Extracted PDF text for testing.");
});

test("GET /artifacts/:id/preview-text returns 422 for a non-PDF artifact", async () => {
  const { app, sessions, artifacts } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const session = await sessions.create("test-tenant", "platform-user", "Preview text non-pdf session");

  const artifact = await artifacts.create({
    artifactType: "upload",
    sessionId: session.sessionId,
    userId: "platform-user",
    artifactName: "notes.txt",
    mimeType: "text/plain",
    storageBackend: "local",
    storageKey: "platform-user/session/notes.txt",
    fileSizeBytes: 512,
    checksumSha256: "def456",
    status: "ready",
    createdByType: "user"
  });

  const response = await app.inject({
    method: "GET",
    url: `/artifacts/${artifact.artifactId}/preview-text`,
    headers: {
      "x-user-id": "platform-user"
    }
  });

  expect(response.statusCode).toBe(422);
  expect(response.json().error).toBe("not_a_pdf");
});

test("GET /artifacts/:id/preview-text returns 404 for unknown artifact", async () => {
  const { app } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const response = await app.inject({
    method: "GET",
    url: `/artifacts/00000000-0000-0000-0000-000000000000/preview-text`,
    headers: {
      "x-user-id": "platform-user"
    }
  });

  expect(response.statusCode).toBe(404);
  expect(response.json().error).toBe("artifact_not_found");
});

test("GET /artifacts/:id/preview-text returns 422 artifact_not_ready for a pending PDF artifact", async () => {
  const { app, sessions, artifacts } = await createTestApp();
  onTestFinished(async () => {
        await app.close();
      });

  const session = await sessions.create("test-tenant", "platform-user", "Preview text pending session");

  const artifact = await artifacts.create({
    artifactType: "upload",
    sessionId: session.sessionId,
    userId: "platform-user",
    artifactName: "document.pdf",
    mimeType: "application/pdf",
    storageBackend: "local",
    storageKey: "platform-user/session/document.pdf",
    fileSizeBytes: 1024,
    checksumSha256: "abc123",
    status: "pending",
    createdByType: "user"
  });

  const response = await app.inject({
    method: "GET",
    url: `/artifacts/${artifact.artifactId}/preview-text`,
    headers: {
      "x-user-id": "platform-user"
    }
  });

  expect(response.statusCode).toBe(422);
  expect(response.json().error).toBe("artifact_not_ready");
});

test.each(["pending", "failed"] as const)(
  "POST /artifacts/:id/download-token refuses a %s upload until its PII scan makes it ready",
  async (status) => {
    const { app, sessions, artifacts } = await createTestApp();
    onTestFinished(async () => {
      await app.close();
    });

    const session = await sessions.create("test-tenant", "platform-user", "Download pending upload");
    const artifact = await artifacts.create({
      artifactType: "upload",
      sessionId: session.sessionId,
      userId: "platform-user",
      artifactName: "notes.txt",
      mimeType: "text/plain",
      storageBackend: "local",
      storageKey: "platform-user/session/notes.txt",
      fileSizeBytes: 12,
      checksumSha256: "abc123",
      status,
      createdByType: "user"
    });

    const response = await app.inject({
      method: "POST",
      url: `/artifacts/${artifact.artifactId}/download-token`,
      headers: { "x-user-id": "platform-user" }
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe("artifact_not_ready");
  }
);

test("GET /artifacts/:id/preview-text returns 422 pdf_extraction_failed when processor returns null", async () => {
  const artifactStorageRoot = await mkdtemp(path.join(os.tmpdir(), "cogniplane-pdf-extract-null-test-"));
  const artifactId = uuidv7();
  const nullProcessor = { async extractArtifactText() { return null; } };
  const artifactRecord = {
    id: 1,
    artifactId,
    artifactType: "upload" as const,
    sessionId: "session-null",
    userId: "platform-user",
    sourceArtifactId: null,
    artifactName: "broken.pdf",
    tags: [],
    description: "",
    mimeType: "application/pdf",
    storageBackend: "local" as const,
    storageKey: "platform-user/session-null/broken.pdf",
    fileSizeBytes: 512,
    checksumSha256: "deadbeef",
    status: "ready" as const,
    createdByType: "user" as const,
    createdByRef: null,
    detail: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  const stubStores = {
    piiScanEnqueuer: skipUploadScan,
    sessions: { async requireUploadAccess() { return null; }, async getReadable() { return null; } },
    messages: { async getOwned() { return null; } },
    artifacts: {
      async listForUser() { return { items: [], nextCursor: null }; },
      async deleteOwned() { throw new Error("Unexpected deleteOwned call"); },
      async getRelationships() { throw new Error("Unexpected getRelationships call"); },
      async getReadable(_tenantId: string, id: string, userId: string) {
        return id === artifactId && userId === "platform-user" ? artifactRecord : null;
      },
      async createUpload() { return artifactRecord; },
      async update() { return artifactRecord; },
      async listBySession() { return []; },
      async createDownloadToken() { throw new Error("Unexpected createDownloadToken call"); },
      async peekDownloadToken() { return null; },
      async consumeDownloadToken() { return null; }
    },
    auditEvents: new InMemoryAuditEventStore(),
    storage: new LocalArtifactStorage(artifactStorageRoot),
    processor: nullProcessor,
    pdfPages: {
      async getInfo(): Promise<never> { throw new Error("No page preview in this test"); },
      async renderPage(): Promise<never> { throw new Error("No page preview in this test"); }
    },
    office: {
      async preview(): Promise<never> { throw new Error("No Office preview in this test"); }
    },
    limits: {
      async consumeRateLimit() { return null; }
    }
  };
  const app = Fastify();
  await app.register(multipart);
  app.addHook("preHandler", async (request) => {
    request.auth = { userId: "platform-user", tenantId: "test-tenant", isAdmin: true, role: "owner" as const };
  });
  await registerArtifactRoutes(app, stubStores);
  await app.ready();

  onTestFinished(async () => {
        await app.close();
        await rm(artifactStorageRoot, { recursive: true, force: true });
      });

  const response = await app.inject({
    method: "GET",
    url: `/artifacts/${artifactId}/preview-text`,
    headers: {
      "x-user-id": "platform-user"
    }
  });

  expect(response.statusCode).toBe(422);
  expect(response.json().error).toBe("pdf_extraction_failed");
});
