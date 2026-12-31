// Multi-batch commit validation and bulk PostgreSQL flushing for PostgresDurableStorage.
//
// Mirrors Pi Durable's SqliteStorage commit semantics: reads all check state up
// front inside one fenced transaction, validates each batch in memory against
// prior accepted batches, stops at the first semantic refusal (keeping earlier
// batches durable), and flushes accepted rows per table via parameterized
// multi-row `unnest(...)` expressions in one statement scoped to (tenant_id, session_id).

import type { PoolClient } from "pg";
import type {
  DocumentAddress,
  DocumentContent,
  DocumentCopySource,
  DocumentCreate,
  DocumentId,
  DocumentRecord,
  Seq,
  StorageWrite
} from "@earendil-works/pi-durable";

export type RecordTable = "conversation" | "entry" | "task" | "submission" | "document";

export type DocumentAction = {
  create?: DocumentCreate;
  copy?: DocumentCopySource;
  content?: DocumentContent;
  retire: boolean;
};

export type AddressParts = {
  kind: string;
  scopeKind: "session" | "conversation" | "task";
  ownerId: number;
  family: boolean;
  keyValue: string;
};

export function encodeJson(value: unknown): string {
  return JSON.stringify(value);
}

export function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

export function toSafeInt(value: string | number, label: string): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(num)) {
    throw new Error(`Invalid safe integer for ${label}: ${String(value)}`);
  }
  return num;
}

// The successor of the last mintable ID is an exhaustion sentinel. It can
// be persisted exactly as a bigint and must still allow reads on reopen.
export function readNextId(value: string): number {
  const exhausted = Number.MAX_SAFE_INTEGER + 1;
  return value === String(exhausted) ? exhausted : toSafeInt(value, "next_id");
}

export function scopeColumns(scope: DocumentRecord["scope"]): {
  scopeKind: "session" | "conversation" | "task";
  ownerId: number;
} {
  switch (scope.kind) {
    case "session":
      return { scopeKind: "session", ownerId: 0 };
    case "conversation":
      return { scopeKind: "conversation", ownerId: scope.conversationId };
    case "task":
      return { scopeKind: "task", ownerId: scope.taskId };
  }
}

export function addressParts(address: DocumentAddress | DocumentCreate | DocumentRecord): AddressParts {
  const scope = scopeColumns(address.scope);
  return {
    kind: address.kind,
    ...scope,
    family: address.key !== undefined,
    keyValue: address.key ?? ""
  };
}

export function addressColumnsKey(
  kind: string,
  scopeKind: string,
  ownerId: number,
  family: boolean,
  keyValue: string
): string {
  return JSON.stringify([kind, scopeKind, ownerId, family ? 1 : 0, keyValue]);
}

export function addressKey(address: DocumentAddress | DocumentCreate | DocumentRecord): string {
  const parts = addressParts(address);
  return addressColumnsKey(parts.kind, parts.scopeKind, parts.ownerId, parts.family, parts.keyValue);
}

export function isCurrentOnly(record: DocumentRecord): boolean {
  return record.scope.kind !== "conversation" || record.history === "latest";
}

export function claimOf(write: StorageWrite): { id: number; table: RecordTable } | undefined {
  switch (write.type) {
    case "conversation":
    case "entry":
    case "task":
    case "submission":
      return { id: write.value.id, table: write.type };
    case "document.create":
    case "document.copy":
      return { id: write.record.id, table: "document" };
    case "document.change":
    case "document.retire":
      return undefined;
  }
}

export function prepareDocumentActions(writes: readonly StorageWrite[]): Map<DocumentId, DocumentAction> {
  const actions = new Map<DocumentId, DocumentAction>();
  for (const write of writes) {
    if (
      write.type !== "document.create" &&
      write.type !== "document.copy" &&
      write.type !== "document.change" &&
      write.type !== "document.retire"
    ) {
      continue;
    }
    const id = write.type === "document.create" || write.type === "document.copy" ? write.record.id : write.id;
    let action = actions.get(id);
    if (action === undefined) {
      action = { retire: false };
      actions.set(id, action);
    }
    switch (write.type) {
      case "document.create":
        if (action.create !== undefined || action.content !== undefined || action.copy !== undefined) {
          throw new Error(`Document ${id} has more than one content command`);
        }
        action.create = write.record;
        action.content = write.content;
        break;
      case "document.copy":
        if (action.create !== undefined || action.content !== undefined || action.copy !== undefined) {
          throw new Error(`Document ${id} has more than one content command`);
        }
        action.create = write.record;
        action.copy = write.source;
        break;
      case "document.change":
        if (action.content !== undefined || action.copy !== undefined) {
          throw new Error(`Document ${id} has more than one content command`);
        }
        action.content = write.content;
        break;
      case "document.retire":
        if (action.retire) {
          throw new Error(`Document ${id} is retired more than once`);
        }
        action.retire = true;
        break;
    }
  }
  return actions;
}

export class PostgresCommitState {
  private readonly recordIds: Map<number, RecordTable>;
  private readonly documents: Map<DocumentId, DocumentRecord>;
  private readonly versions: Map<DocumentId, number>;
  private readonly current: Map<string, DocumentId | undefined>;

  private constructor(
    recordIds: Map<number, RecordTable>,
    documents: Map<DocumentId, DocumentRecord>,
    versions: Map<DocumentId, number>,
    current: Map<string, DocumentId | undefined>
  ) {
    this.recordIds = recordIds;
    this.documents = documents;
    this.versions = versions;
    this.current = current;
  }

  /** Only a session with no commits can start with a complete empty index. */
  static empty(): PostgresCommitState {
    return new PostgresCommitState(new Map(), new Map(), new Map(), new Map());
  }

  /** Validation mutates the maps. A transaction that rolls back must leave
   * the published index untouched. Document records are replaced, never edited. */
  fork(): PostgresCommitState {
    return new PostgresCommitState(
      new Map(this.recordIds), new Map(this.documents), new Map(this.versions), new Map(this.current)
    );
  }

  static async read(
    client: PoolClient,
    tenantId: string,
    sessionId: string,
    batches: readonly (readonly StorageWrite[])[]
  ): Promise<PostgresCommitState> {
    const ids = new Set<number>();
    const documentIds = new Set<DocumentId>();
    const deltaIds = new Set<DocumentId>();
    const addresses = new Map<string, AddressParts>();

    for (const writes of batches) {
      for (const write of writes) {
        const claim = claimOf(write);
        if (claim !== undefined) ids.add(claim.id);
        switch (write.type) {
          case "document.create":
          case "document.copy":
            documentIds.add(write.record.id);
            addresses.set(addressKey(write.record), addressParts(write.record));
            break;
          case "document.change":
            documentIds.add(write.id);
            if (write.content.kind === "delta") deltaIds.add(write.id);
            break;
          case "document.retire":
            documentIds.add(write.id);
            break;
          default:
            break;
        }
      }
    }

    const recordIds = new Map<number, RecordTable>();
    if (ids.size > 0) {
      const result = await client.query<{ id: string; record_type: RecordTable }>(
        `SELECT id, record_type
         FROM pi_durable_record_ids
         WHERE tenant_id = $1 AND session_id = $2 AND id = ANY($3::bigint[])`,
        [tenantId, sessionId, [...ids]]
      );
      for (const row of result.rows) {
        recordIds.set(toSafeInt(row.id, "record_id"), row.record_type);
      }
    }

    const documents = new Map<DocumentId, DocumentRecord>();
    if (documentIds.size > 0) {
      const result = await client.query<{ record: string }>(
        `SELECT record
         FROM pi_durable_documents
         WHERE tenant_id = $1 AND session_id = $2 AND id = ANY($3::bigint[])`,
        [tenantId, sessionId, [...documentIds]]
      );
      for (const row of result.rows) {
        const record = parseJson<DocumentRecord>(row.record);
        documents.set(record.id, record);
      }
    }

    const versions = new Map<DocumentId, number>();
    if (deltaIds.size > 0) {
      const result = await client.query<{ document_id: string; version: number | null }>(
        `SELECT requested.document_id, (
           SELECT r.version
           FROM pi_durable_document_revisions r
           WHERE r.tenant_id = $1 AND r.session_id = $2 AND r.document_id = requested.document_id
           ORDER BY r.seq DESC
           LIMIT 1
         ) AS version
         FROM unnest($3::bigint[]) AS requested(document_id)`,
        [tenantId, sessionId, [...deltaIds]]
      );
      for (const row of result.rows) {
        if (row.version !== null) {
          versions.set(toSafeInt(row.document_id, "document_id") as DocumentId, row.version);
        }
      }
    }

    const current = new Map<string, DocumentId | undefined>();
    for (const key of addresses.keys()) current.set(key, undefined);
    if (addresses.size > 0) {
      const parts = [...addresses.values()];
      const result = await client.query<{
        id: string;
        kind: string;
        scope_kind: string;
        owner_id: string;
        family: boolean;
        key_value: string;
      }>(
        `SELECT d.id, d.kind, d.scope_kind, d.owner_id, d.family, d.key_value
         FROM unnest($3::text[], $4::text[], $5::bigint[], $6::boolean[], $7::text[])
           AS addr(kind, scope_kind, owner_id, family, key_value)
         JOIN pi_durable_documents d
           ON d.tenant_id = $1 AND d.session_id = $2
          AND d.kind = addr.kind
          AND d.scope_kind = addr.scope_kind
          AND d.owner_id = addr.owner_id
          AND d.family = addr.family
          AND d.key_value = addr.key_value
         WHERE d.retired_at IS NULL`,
        [
          tenantId,
          sessionId,
          parts.map((p) => p.kind),
          parts.map((p) => p.scopeKind),
          parts.map((p) => p.ownerId),
          parts.map((p) => p.family),
          parts.map((p) => p.keyValue)
        ]
      );
      for (const row of result.rows) {
        const key = addressColumnsKey(
          row.kind,
          row.scope_kind,
          toSafeInt(row.owner_id, "owner_id"),
          row.family,
          row.key_value
        );
        current.set(key, toSafeInt(row.id, "document_id") as DocumentId);
      }
    }

    return new PostgresCommitState(recordIds, documents, versions, current);
  }

  check(writes: readonly StorageWrite[], actions: Map<DocumentId, DocumentAction>): void {
    this.checkIds(writes);
    this.checkDocuments(actions);
  }

  apply(writes: readonly StorageWrite[], actions: Map<DocumentId, DocumentAction>, seq: Seq): void {
    for (const write of writes) {
      const claim = claimOf(write);
      if (claim !== undefined) this.recordIds.set(claim.id, claim.table);
    }
    for (const [id, action] of actions) {
      if (action.create !== undefined) {
        const record: DocumentRecord = {
          ...action.create,
          scope: { ...action.create.scope },
          createdAt: seq,
          ...(action.retire ? { retiredAt: seq } : {})
        } as DocumentRecord;
        this.documents.set(id, record);
        if (!action.retire) this.current.set(addressKey(record), id);
      } else if (action.retire) {
        const existing = this.documents.get(id)!;
        const record: DocumentRecord = { ...existing, retiredAt: seq } as DocumentRecord;
        this.documents.set(id, record);
        const key = addressKey(record);
        if (this.current.get(key) === id) this.current.set(key, undefined);
      }
      if (action.content !== undefined) {
        this.versions.set(id, action.content.version);
      }
    }
  }

  hasRecord(id: number): boolean {
    return this.recordIds.has(id);
  }

  document(id: DocumentId): DocumentRecord {
    return this.documents.get(id)!;
  }

  private checkIds(writes: readonly StorageWrite[]): void {
    const claimed = new Map<number, RecordTable>();
    for (const write of writes) {
      const claim = claimOf(write);
      if (claim === undefined) continue;
      const { id, table } = claim;
      const existing = this.recordIds.get(id);
      const earlier = claimed.get(id);
      if (table === "conversation" || table === "entry" || table === "document") {
        if (existing !== undefined) throw new Error(`ID ${id} already belongs to ${existing}`);
        if (earlier !== undefined) throw new Error(`ID ${id} is written more than once`);
      } else {
        if (existing !== undefined && existing !== table) {
          throw new Error(`ID ${id} already belongs to ${existing}`);
        }
        if (earlier !== undefined && earlier !== table) {
          throw new Error(`ID ${id} is written as two record types`);
        }
      }
      claimed.set(id, table);
    }
  }

  private checkDocuments(actions: Map<DocumentId, DocumentAction>): void {
    const liveCounts = new Map<string, number>();
    for (const [id, action] of actions) {
      if (action.copy !== undefined && actions.has(action.copy.id)) {
        throw new Error(`Document copy ${id} source is changed in the copy batch`);
      }
      const existing = this.documents.get(id);
      if (action.create === undefined && existing === undefined) {
        throw new Error(`Unknown document: ${id}`);
      }
      if (action.create !== undefined && existing !== undefined) {
        throw new Error(`Document ${id} already exists`);
      }
      if (existing?.retiredAt !== undefined) {
        throw new Error(`Document ${id} is retired`);
      }
      if (action.content?.kind === "delta") {
        const previous = this.versions.get(id);
        if (previous === undefined) throw new Error(`Document ${id} delta has no base`);
        if (previous !== action.content.version) {
          throw new Error(`Document ${id} version transition requires a base`);
        }
      }
      if (action.create === undefined && !action.retire) continue;
      const key = addressKey((action.create ?? existing)!);
      let live = liveCounts.get(key);
      if (live === undefined) live = this.current.get(key) === undefined ? 0 : 1;
      if (action.retire && existing !== undefined) live--;
      if (action.create !== undefined && !action.retire) live++;
      liveCounts.set(key, live);
    }
    for (const live of liveCounts.values()) {
      if (live > 1) throw new Error("Document address already has a current incarnation");
    }
  }
}

type ConversationRow = { id: number; ownerConversationId: number | null; ownerTaskId: number | null; record: string };
type EntryRow = { id: number; conversationId: number; head: number | null; commitSeq: number; record: string };
type TaskRow = {
  id: number;
  conversationId: number;
  kind: string;
  status: string;
  abortRequested: boolean;
  background: boolean;
  record: string;
};
type SubmissionRow = {
  id: number;
  conversationId: number;
  requestId: string | null;
  status: string;
  record: string;
};
type RevisionRow = { documentId: number; seq: number; kind: "base" | "delta"; version: number; content: string };

export class PostgresPendingWrites {
  private readonly recordIds = new Map<number, RecordTable>();
  private readonly conversations: ConversationRow[] = [];
  private readonly entries: EntryRow[] = [];
  private readonly tasks = new Map<number, TaskRow>();
  private readonly submissions = new Map<number, SubmissionRow>();
  private readonly documents = new Map<DocumentId, DocumentRecord>();
  private readonly cleared = new Set<DocumentId>();
  private readonly revisions = new Map<DocumentId, RevisionRow[]>();

  add(
    writes: readonly StorageWrite[],
    actions: Map<DocumentId, DocumentAction>,
    seq: Seq,
    state: PostgresCommitState
  ): void {
    // A task or submission can be updated repeatedly. Its identity has
    // already been checked under the header lock and needs only one insert.
    for (const write of writes) {
      const claim = claimOf(write);
      if (claim && !state.hasRecord(claim.id)) this.recordIds.set(claim.id, claim.table);
      this.addWrite(write, seq);
    }
    state.apply(writes, actions, seq);
    for (const [id, action] of actions) this.addDocument(id, action, seq, state.document(id));
  }

  private addWrite(write: StorageWrite, seq: Seq): void {
    switch (write.type) {
      case "conversation":
        this.conversations.push({
          id: write.value.id,
          ownerConversationId: write.value.owner?.conversationId ?? null,
          ownerTaskId: write.value.owner?.taskId ?? null,
          record: encodeJson(write.value)
        });
        break;
      case "entry":
        this.entries.push({
          id: write.value.id,
          conversationId: write.value.conversationId,
          head: write.value.head ?? null,
          commitSeq: seq,
          record: encodeJson(write.value)
        });
        break;
      case "task":
        this.tasks.set(write.value.id, {
          id: write.value.id,
          conversationId: write.value.conversationId,
          kind: write.value.kind,
          status: write.value.state.status,
          abortRequested: write.value.abortRequested,
          background: write.value.background,
          record: encodeJson(write.value)
        });
        break;
      case "submission":
        this.submissions.set(write.value.id, {
          id: write.value.id,
          conversationId: write.value.conversationId,
          requestId: write.value.requestId ?? null,
          status: write.value.status,
          record: encodeJson(write.value)
        });
        break;
      default:
        break;
    }
  }

  private addDocument(id: DocumentId, action: DocumentAction, seq: Seq, record: DocumentRecord): void {
    if (action.create !== undefined || action.retire) {
      this.documents.set(id, record);
    }
    const content = action.content;
    if (content !== undefined) {
      if (content.kind === "base" && isCurrentOnly(record)) this.clear(id);
      const encoded = content.kind === "base" ? encodeJson(content.value) : encodeJson(content.ops);
      let list = this.revisions.get(id);
      if (list === undefined) {
        list = [];
        this.revisions.set(id, list);
      }
      list.push({ documentId: id, seq, kind: content.kind, version: content.version, content: encoded });
    }
    if (action.retire && isCurrentOnly(record)) {
      this.clear(id);
    }
  }

  private clear(id: DocumentId): void {
    this.cleared.add(id);
    this.revisions.delete(id);
  }

  async flush(
    client: PoolClient, tenantId: string, sessionId: string,
    header?: { sql: string; params: unknown[] }
  ): Promise<void> {
    // The event journal and its projections become visible together. No
    // command reads a sibling's output. A clear removes only old revisions,
    // whose sequences precede every insertion in this flush.
    const commands: string[] = [];
    const values: unknown[] = [];
    const append = (sql: string, params: unknown[]) => {
      const bound = sql.replace(/\$(\d+)/g, (_, n: string) => `$${values.length + Number(n)}`);
      commands.push(`write_${commands.length} AS (${bound})`);
      values.push(...params);
    };
    if (this.recordIds.size > 0) {
      const entries = [...this.recordIds];
      append(
        `INSERT INTO pi_durable_record_ids (tenant_id, session_id, id, record_type)
         SELECT $1, $2, r.id, r.record_type
         FROM unnest($3::bigint[], $4::text[]) AS r(id, record_type)
         ON CONFLICT (tenant_id, session_id, id) DO NOTHING`,
        [tenantId, sessionId, entries.map(([id]) => id), entries.map(([, table]) => table)]
      );
    }

    if (this.conversations.length > 0) {
      append(
        `INSERT INTO pi_durable_conversations (tenant_id, session_id, id, owner_conversation_id, owner_task_id, record)
         SELECT $1, $2, c.id, c.owner_conversation_id, c.owner_task_id, c.record
         FROM unnest($3::bigint[], $4::bigint[], $5::bigint[], $6::text[])
           AS c(id, owner_conversation_id, owner_task_id, record)`,
        [
          tenantId,
          sessionId,
          this.conversations.map((c) => c.id),
          this.conversations.map((c) => c.ownerConversationId),
          this.conversations.map((c) => c.ownerTaskId),
          this.conversations.map((c) => c.record)
        ]
      );
    }

    if (this.entries.length > 0) {
      append(
        `INSERT INTO pi_durable_entries (tenant_id, session_id, id, conversation_id, head, commit_seq, record)
         SELECT $1, $2, e.id, e.conversation_id, e.head, e.commit_seq, e.record
         FROM unnest($3::bigint[], $4::bigint[], $5::bigint[], $6::bigint[], $7::text[])
           AS e(id, conversation_id, head, commit_seq, record)`,
        [
          tenantId,
          sessionId,
          this.entries.map((e) => e.id),
          this.entries.map((e) => e.conversationId),
          this.entries.map((e) => e.head),
          this.entries.map((e) => e.commitSeq),
          this.entries.map((e) => e.record)
        ]
      );
    }

    if (this.tasks.size > 0) {
      const list = [...this.tasks.values()];
      append(
        `INSERT INTO pi_durable_tasks
           (tenant_id, session_id, id, conversation_id, kind, status, abort_requested, background, record)
         SELECT $1, $2, t.id, t.conversation_id, t.kind, t.status, t.abort_requested, t.background, t.record
         FROM unnest($3::bigint[], $4::bigint[], $5::text[], $6::text[], $7::boolean[], $8::boolean[], $9::text[])
           AS t(id, conversation_id, kind, status, abort_requested, background, record)
         ON CONFLICT (tenant_id, session_id, id) DO UPDATE SET
           conversation_id = EXCLUDED.conversation_id,
           kind = EXCLUDED.kind,
           status = EXCLUDED.status,
           abort_requested = EXCLUDED.abort_requested,
           background = EXCLUDED.background,
           record = EXCLUDED.record`,
        [
          tenantId,
          sessionId,
          list.map((t) => t.id),
          list.map((t) => t.conversationId),
          list.map((t) => t.kind),
          list.map((t) => t.status),
          list.map((t) => t.abortRequested),
          list.map((t) => t.background),
          list.map((t) => t.record)
        ]
      );
    }

    if (this.submissions.size > 0) {
      const list = [...this.submissions.values()];
      append(
        `INSERT INTO pi_durable_submissions
           (tenant_id, session_id, id, conversation_id, request_id, status, record)
         SELECT $1, $2, s.id, s.conversation_id, s.request_id, s.status, s.record
         FROM unnest($3::bigint[], $4::bigint[], $5::text[], $6::text[], $7::text[])
           AS s(id, conversation_id, request_id, status, record)
         ON CONFLICT (tenant_id, session_id, id) DO UPDATE SET
           conversation_id = EXCLUDED.conversation_id,
           request_id = EXCLUDED.request_id,
           status = EXCLUDED.status,
           record = EXCLUDED.record`,
        [
          tenantId,
          sessionId,
          list.map((s) => s.id),
          list.map((s) => s.conversationId),
          list.map((s) => s.requestId),
          list.map((s) => s.status),
          list.map((s) => s.record)
        ]
      );
    }

    if (this.documents.size > 0) {
      const list = [...this.documents.values()];
      const parts = list.map((record) => addressParts(record));
      append(
        `INSERT INTO pi_durable_documents
           (tenant_id, session_id, id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record)
         SELECT $1, $2, d.id, d.kind, d.family, d.key_value, d.scope_kind, d.owner_id, d.created_at, d.retired_at, d.record
         FROM unnest(
           $3::bigint[], $4::text[], $5::boolean[], $6::text[],
           $7::text[], $8::bigint[], $9::bigint[], $10::bigint[], $11::text[]
         ) AS d(id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record)
         ON CONFLICT (tenant_id, session_id, id) DO UPDATE SET
           retired_at = EXCLUDED.retired_at,
           record = EXCLUDED.record`,
        [
          tenantId,
          sessionId,
          list.map((d) => d.id),
          parts.map((p) => p.kind),
          parts.map((p) => p.family),
          parts.map((p) => p.keyValue),
          parts.map((p) => p.scopeKind),
          parts.map((p) => p.ownerId),
          list.map((d) => d.createdAt),
          list.map((d) => d.retiredAt ?? null),
          list.map((d) => encodeJson(d))
        ]
      );
    }

    if (this.cleared.size > 0) {
      append(
        `DELETE FROM pi_durable_document_revisions
         WHERE tenant_id = $1 AND session_id = $2 AND document_id = ANY($3::bigint[])`,
        [tenantId, sessionId, [...this.cleared]]
      );
    }

    const flatRevisions = [...this.revisions.values()].flat();
    if (flatRevisions.length > 0) {
      append(
        `INSERT INTO pi_durable_document_revisions
           (tenant_id, session_id, document_id, seq, kind, version, content)
         SELECT $1, $2, r.document_id, r.seq, r.kind, r.version, r.content
         FROM unnest($3::bigint[], $4::bigint[], $5::text[], $6::integer[], $7::text[])
           AS r(document_id, seq, kind, version, content)`,
        [
          tenantId,
          sessionId,
          flatRevisions.map((r) => r.documentId),
          flatRevisions.map((r) => r.seq),
          flatRevisions.map((r) => r.kind),
          flatRevisions.map((r) => r.version),
          flatRevisions.map((r) => r.content)
        ]
      );
    }

    if (header) append(header.sql, header.params);
    if (commands.length) await client.query(`WITH ${commands.join(",\n")} SELECT 1`, values);

    this.recordIds.clear();
    this.conversations.length = 0;
    this.entries.length = 0;
    this.tasks.clear();
    this.submissions.clear();
    this.documents.clear();
    this.cleared.clear();
    this.revisions.clear();
  }
}
