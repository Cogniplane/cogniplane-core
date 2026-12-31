// Replay the append-only entry journal and the surviving document revisions.
// Tasks and submissions are snapshots. Replaying their final state avoids
// retaining overwritten data or a second copy of prompts and tool results.
import type { DocumentId, DocumentRecord, StorageWrite } from "@earendil-works/pi-durable";
import type { PoolClient } from "pg";
import { isCurrentOnly, parseJson, toSafeInt } from "./postgres-storage-commit.js";

type JournalRow = {
  kind: "conversation" | "entry" | "task" | "submission" | "document" | "base" | "delta";
  seq: string;
  payload: string;
  document_id: string | null;
  version: number;
};

export async function readJournal(
  client: PoolClient, tenantId: string, sessionId: string, nextSeq: number, maxBytes: number
): Promise<StorageWrite[][] | undefined> {
  // One MVCC snapshot. If a writer advanced the header after open, or the
  // payload exceeds the memory budget, stay on the indexed SQL read path.
  const result = await client.query<JournalRow>(
    `WITH journal(kind, seq, payload, document_id, version) AS (
       SELECT 'entry', commit_seq, record, NULL::bigint, NULL::integer
       FROM pi_durable_entries WHERE tenant_id = $1 AND session_id = $2
       UNION ALL SELECT 'conversation', 1, record, NULL, NULL
       FROM pi_durable_conversations WHERE tenant_id = $1 AND session_id = $2
       UNION ALL SELECT 'task', 1, record, NULL, NULL
       FROM pi_durable_tasks WHERE tenant_id = $1 AND session_id = $2
       UNION ALL SELECT 'submission', 1, record, NULL, NULL
       FROM pi_durable_submissions WHERE tenant_id = $1 AND session_id = $2
       UNION ALL SELECT 'document', created_at, record, id, NULL
       FROM pi_durable_documents WHERE tenant_id = $1 AND session_id = $2
       UNION ALL SELECT kind, seq, content, document_id, version
       FROM pi_durable_document_revisions WHERE tenant_id = $1 AND session_id = $2
     )
     SELECT * FROM journal
     WHERE EXISTS (SELECT 1 FROM pi_durable_sessions
                   WHERE tenant_id = $1 AND session_id = $2 AND next_seq = $3)
       AND (SELECT sum(octet_length(payload) + 32) FROM journal) <= $4
     ORDER BY document_id NULLS FIRST, (kind = 'document') DESC, seq`,
    [tenantId, sessionId, nextSeq, maxBytes]
  );
  if (!result.rows.length) return undefined;
  const batches = Array.from({ length: nextSeq - 1 }, (): StorageWrite[] => []);
  const documents = new Map<DocumentId, DocumentRecord>();
  for (const row of result.rows) {
    const seq = toSafeInt(row.seq, "journal_seq");
    const batch = batches[seq - 1];
    if (!batch) return undefined;
    if (row.kind === "document") {
      const doc = parseJson<DocumentRecord>(row.payload);
      // Current-only records can have all revisions erased at retirement.
      if (doc.retiredAt && isCurrentOnly(doc)) return undefined;
      documents.set(doc.id, doc);
      if (doc.retiredAt) batches[doc.retiredAt - 1]!.push({ type: "document.retire", id: doc.id });
    } else if (row.kind === "base" || row.kind === "delta") {
      const id = toSafeInt(row.document_id!, "document_id") as DocumentId;
      const doc = documents.get(id);
      if (doc) {
        if (row.kind !== "base" || (seq !== doc.createdAt && !isCurrentOnly(doc))) return undefined;
        const { createdAt, retiredAt: _retired, ...record } = doc;
        // A latest-only base can replace the original. Its original creation
        // point remains observable even though its older content is gone.
        batches[createdAt - 1]!.push({
          type: "document.create", record,
          content: { kind: "base", version: row.version, value: parseJson(row.payload) }
        });
        documents.delete(id);
      } else {
        batch.push({
          type: "document.change", id,
          content: row.kind === "base"
            ? { kind: "base", version: row.version, value: parseJson(row.payload) }
            : { kind: "delta", version: row.version, ops: parseJson(row.payload) }
        });
      }
    } else {
      batch.push({ type: row.kind, value: JSON.parse(row.payload) });
    }
  }
  return documents.size ? undefined : batches;
}
