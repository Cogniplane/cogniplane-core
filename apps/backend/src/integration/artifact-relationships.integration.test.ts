import { describe, expect, test } from "vitest";
import { ARTIFACT_RELATIONSHIPS_PAGE_SIZE } from "@cogniplane/shared-types";

import { ArtifactStore } from "../services/artifacts/artifact-store.js";
import { ProjectStore } from "../services/project-store.js";
import { adminDatabaseUrl, appPool, superuserPool } from "./support/database.js";
import { seedArtifact, seedMembership, seedSession, seedTenantGraph, seedUser } from "./support/fixtures.js";

async function setSource(child: string, source: string) {
  await superuserPool().query("UPDATE artifacts SET source_artifact_id = $2 WHERE artifact_id = $1", [child, source]);
}

describe.skipIf(!adminDatabaseUrl())("artifact relationships", () => {
  test("follows direct links one step at a time through a cycle and a missing source", async () => {
    const { tenantId, userId, sessionId, artifactId: root } = await seedTenantGraph();
    const child = await seedArtifact(tenantId, userId, sessionId);
    const leaf = await seedArtifact(tenantId, userId, sessionId);
    await setSource(child, root);
    await setSource(leaf, child);
    await superuserPool().query("UPDATE artifacts SET artifact_type = 'derived' WHERE artifact_id = $1", [child]);
    const store = new ArtifactStore(appPool());
    const read = (id: string) => store.getRelationships(tenantId, id, userId);
    const link = (artifactId: string) => ({ artifactId, artifactName: "report.txt" });

    expect(await read(root)).toMatchObject({ source: null, derived: [link(child)], nextCursor: null });
    expect(await read(child)).toMatchObject({ source: link(root), derived: [link(leaf)] });
    expect(await read(leaf)).toMatchObject({ source: link(child), derived: [] });
    await setSource(root, leaf);
    expect(await read(root)).toMatchObject({ source: link(leaf), derived: [link(child)] });
    await setSource(root, root);
    expect(await read(root)).toMatchObject({ source: null, derived: [link(child)] });

    await superuserPool().query("UPDATE artifacts SET status = 'deleted' WHERE artifact_id = $1", [root]);
    expect(await read(root)).toBeNull();
    expect(await read(child)).toMatchObject({ source: null, derived: [link(leaf)] });
    await superuserPool().query("DELETE FROM artifacts WHERE artifact_id = $1", [root]);
    expect(await read(child)).toMatchObject({ source: null, derived: [link(leaf)] });
  });

  test("checks the tenant and project role on the current file, source and children", async () => {
    const { tenantId, userId, artifactId: own } = await seedTenantGraph();
    const otherUser = await seedUser();
    await seedMembership(tenantId, otherUser);
    const otherSession = await seedSession(tenantId, otherUser);
    const projectFile = await seedArtifact(tenantId, otherUser, otherSession);
    const privateSession = await seedSession(tenantId, otherUser);
    const privateFile = await seedArtifact(tenantId, otherUser, privateSession);
    const foreign = await seedTenantGraph();
    await setSource(own, projectFile);
    await setSource(projectFile, privateFile);
    await setSource(privateFile, own);
    await setSource(foreign.artifactId, own);
    const store = new ArtifactStore(appPool());
    const read = (id: string) => store.getRelationships(tenantId, id, userId);
    const librarySource = async () => (await store.listForUser(tenantId, userId, {})).items[0]?.sourceArtifactId;
    expect(await read(own)).toMatchObject({ source: null, derived: [] });
    expect(await librarySource()).toBeNull();
    expect(await read(privateFile)).toBeNull();
    expect(await read(foreign.artifactId)).toBeNull();

    const project = await new ProjectStore(appPool()).create(tenantId, otherUser, "Shared source");
    await superuserPool().query("UPDATE sessions SET project_id = $2 WHERE session_id = $1", [otherSession, project.projectId]);
    await superuserPool().query("INSERT INTO project_memberships (tenant_id, project_id, user_id, role) VALUES ($1,$2,$3,'viewer')",
      [tenantId, project.projectId, userId]);
    expect(await read(own)).toMatchObject({ source: { artifactId: projectFile }, derived: [] });
    expect(await read(projectFile)).toMatchObject({ derived: [{ artifactId: own }] });
    expect(await librarySource()).toBe(projectFile);
    for (const listing of [
      await store.listBySession(tenantId, otherSession, userId),
      await store.listByProject(tenantId, userId, project.projectId)
    ]) {
      expect(listing.map(file => [file.artifactId, file.sourceArtifactId])).toEqual([[projectFile, null]]);
    }
    await superuserPool().query("DELETE FROM project_memberships WHERE tenant_id = $1 AND project_id = $2 AND user_id = $3",
      [tenantId, project.projectId, userId]);
    expect(await read(projectFile)).toBeNull();
    expect(await read(own)).toMatchObject({ source: null, derived: [] });
    expect(await librarySource()).toBeNull();
  });

  test("pages a wide branch and limits the response to navigation and preview metadata", async () => {
    const { tenantId, userId, sessionId, artifactId } = await seedTenantGraph();
    const ids: string[] = [];
    for (let i = 0; i < ARTIFACT_RELATIONSHIPS_PAGE_SIZE + 2; i++) {
      const child = await seedArtifact(tenantId, userId, sessionId);
      await setSource(child, artifactId);
      ids.push(child);
    }
    await superuserPool().query(`UPDATE artifacts SET detail_json = '{"pii":{"status":"blocked"},"text":"private content"}'
      WHERE artifact_id = $1`, [artifactId]);
    const store = new ArtifactStore(appPool());
    const first = await store.getRelationships(tenantId, artifactId, userId);
    expect(first?.artifact).toEqual({
      artifactId, artifactName: "report.txt", mimeType: "text/plain", fileSizeBytes: 0, canReadContent: false
    });
    expect(first?.derived).toHaveLength(ARTIFACT_RELATIONSHIPS_PAGE_SIZE);
    expect(first?.nextCursor).toBe(first!.derived.at(-1)!.artifactId);
    await superuserPool().query("UPDATE artifacts SET status = 'unknown' WHERE artifact_id = $1", [artifactId]);
    const last = await store.getRelationships(tenantId, artifactId, userId, first!.nextCursor!);
    expect(last?.artifact.canReadContent).toBe(false);
    expect(last?.nextCursor).toBeNull();
    expect([...first!.derived, ...last!.derived]).toEqual(ids.sort().map(id => ({ artifactId: id, artifactName: "report.txt" })));
  });
});
