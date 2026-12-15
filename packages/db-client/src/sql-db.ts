// `ClientDb` over any `AsyncSqlite` backend: JSON in the `state`/`held`/`op`/`receipt`/`item`
// columns, one transaction per `write` call. With an `OutboxCipher` (§12) the per-person columns
// `outbox.op`, `outbox.receipt`, `attention.item` and `pending_blob.bytes` (§23) are stored
// encrypted; `op_id`, `actor_id`, `sha` and `status` stay plain because the indexes need them.

import type { AttentionItem, EntityState, HeldOp, Op, Receipt } from "@lkup/sync";
import { b64ToBytes, bytesToB64, CipherError, ENC_PREFIX, isEncrypted } from "./cipher.ts";
import { META_SCHEMA_KEY, migrate } from "./schema.ts";
import type {
  AsyncSqlite,
  AttentionRow,
  ClientDb,
  ClientDbBackend,
  ClientDbWrite,
  OutboxCipher,
  OutboxRow,
  OutboxStatus,
  PendingBlobInfo,
  SqlParams,
} from "./types.ts";

interface Statement {
  sql: string;
  params?: SqlParams;
}

/** `ClientDbWrite` with the secret columns already serialised (and encrypted when configured). */
type PreparedWrite =
  | Exclude<ClientDbWrite, { t: "outbox" } | { t: "attention" } | { t: "blob" }>
  | {
      t: "outbox_raw";
      op_id: string;
      actor_id: string;
      op: string;
      status: OutboxStatus;
      receipt: string | null;
    }
  | { t: "attention_raw"; op_id: string; actor_id: string; item: string }
  | (PendingBlobInfo & { t: "blob_raw"; bytes: string });

function toStatements(writes: readonly PreparedWrite[]): Statement[] {
  const out: Statement[] = [];
  for (const w of writes) {
    switch (w.t) {
      case "meta":
        if (w.value === null) out.push({ sql: "DELETE FROM meta WHERE key = ?", params: [w.key] });
        else
          out.push({
            sql: "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
            params: [w.key, w.value],
          });
        break;
      case "state":
        out.push({
          sql: "INSERT OR REPLACE INTO replica_state (entity, entity_id, state) VALUES (?, ?, ?)",
          params: [w.state.entity, w.state.entity_id, JSON.stringify(w.state)],
        });
        break;
      case "state_del":
        out.push({
          sql: "DELETE FROM replica_state WHERE entity = ? AND entity_id = ?",
          params: [w.entity, w.entity_id],
        });
        break;
      case "replica_clear":
        out.push({ sql: "DELETE FROM replica_state" }, { sql: "DELETE FROM replica_held" });
        break;
      case "held":
        out.push({
          sql: "INSERT OR REPLACE INTO replica_held (op_id, entity, entity_id, held) VALUES (?, ?, ?, ?)",
          params: [w.held.op.op_id, w.held.op.entity, w.held.op.entity_id, JSON.stringify(w.held)],
        });
        break;
      case "held_del":
        out.push({ sql: "DELETE FROM replica_held WHERE op_id = ?", params: [w.op_id] });
        break;
      case "held_del_entity":
        out.push({
          sql: "DELETE FROM replica_held WHERE entity = ? AND entity_id = ?",
          params: [w.entity, w.entity_id],
        });
        break;
      case "outbox_raw":
        // An upsert keeps the rowid (insertion order) when a pending op becomes confirmed.
        out.push({
          sql:
            "INSERT INTO outbox (op_id, actor_id, op, status, receipt) VALUES (?, ?, ?, ?, ?) " +
            "ON CONFLICT (op_id) DO UPDATE SET actor_id = excluded.actor_id, op = excluded.op, " +
            "status = excluded.status, receipt = excluded.receipt",
          params: [w.op_id, w.actor_id, w.op, w.status, w.receipt],
        });
        break;
      case "outbox_del":
        out.push({ sql: "DELETE FROM outbox WHERE op_id = ?", params: [w.op_id] });
        break;
      case "outbox_del_pending":
        out.push({
          sql: "DELETE FROM outbox WHERE actor_id = ? AND status = 'pending'",
          params: [w.actor_id],
        });
        break;
      case "attention_raw":
        out.push({
          sql:
            "INSERT INTO attention (op_id, actor_id, item) VALUES (?, ?, ?) " +
            "ON CONFLICT (op_id) DO UPDATE SET actor_id = excluded.actor_id, item = excluded.item",
          params: [w.op_id, w.actor_id, w.item],
        });
        break;
      case "attention_del_actor":
        out.push({ sql: "DELETE FROM attention WHERE actor_id = ?", params: [w.actor_id] });
        break;
      case "blob_raw":
        // The hash names the bytes: a second attach of the same file keeps the first row.
        out.push({
          sql:
            "INSERT INTO pending_blob (actor_id, sha, mime, size, bytes, created_at, attempts, " +
            "last_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (actor_id, sha) DO NOTHING",
          params: [
            w.actor_id,
            w.sha,
            w.mime,
            w.size,
            w.bytes,
            w.created_at,
            w.attempts,
            w.last_error,
          ],
        });
        break;
      case "blob_attempt":
        out.push({
          sql: "UPDATE pending_blob SET attempts = ?, last_error = ? WHERE actor_id = ? AND sha = ?",
          params: [w.attempts, w.last_error, w.actor_id, w.sha],
        });
        break;
      case "blob_del":
        out.push({
          sql: "DELETE FROM pending_blob WHERE actor_id = ? AND sha = ?",
          params: [w.actor_id, w.sha],
        });
        break;
      case "blob_del_actor":
        out.push({ sql: "DELETE FROM pending_blob WHERE actor_id = ?", params: [w.actor_id] });
        break;
      case "wipe":
        out.push(
          { sql: "DELETE FROM replica_state" },
          { sql: "DELETE FROM replica_held" },
          { sql: "DELETE FROM outbox" },
          { sql: "DELETE FROM attention" },
          { sql: "DELETE FROM pending_blob" },
          { sql: "DELETE FROM meta WHERE key <> ?", params: [META_SCHEMA_KEY] },
        );
        break;
    }
  }
  return out;
}

export interface SqlClientDbOptions {
  /** False for a throwaway database (`:memory:` on Node). Default true. */
  persistent?: boolean;
  /** Encrypts the per-person columns at rest (§12). Without it they are plain JSON. */
  cipher?: OutboxCipher;
}

export class SqlClientDb implements ClientDb {
  readonly backend: ClientDbBackend;
  readonly persistent: boolean;
  private readonly sql: AsyncSqlite;
  private readonly cipher: OutboxCipher | undefined;
  private unreadableOutbox = 0;
  private unreadableAttention = 0;

  private constructor(sql: AsyncSqlite, backend: ClientDbBackend, opts: SqlClientDbOptions) {
    this.sql = sql;
    this.backend = backend;
    this.persistent = opts.persistent ?? true;
    this.cipher = opts.cipher;
  }

  /** Runs the migrations and returns the database. */
  static async open(
    sql: AsyncSqlite,
    backend: ClientDbBackend,
    opts: SqlClientDbOptions = {},
  ): Promise<SqlClientDb> {
    await migrate(sql);
    return new SqlClientDb(sql, backend, opts);
  }

  get unreadable(): number {
    return this.unreadableOutbox + this.unreadableAttention;
  }

  async hasSealedRows(actorId: string): Promise<boolean> {
    const like = `${ENC_PREFIX}%`;
    const rows = await this.sql.all<{ n: number }>(
      "SELECT (EXISTS (SELECT 1 FROM outbox WHERE actor_id = ? AND (op LIKE ? OR receipt LIKE ?)) " +
        "OR EXISTS (SELECT 1 FROM attention WHERE actor_id = ? AND item LIKE ?) " +
        "OR EXISTS (SELECT 1 FROM pending_blob WHERE actor_id = ? AND bytes LIKE ?)) AS n",
      [actorId, like, like, actorId, like, actorId, like],
    );
    return Boolean(rows[0]?.n);
  }

  async meta(key: string): Promise<string | null> {
    const rows = await this.sql.all<{ value: string }>("SELECT value FROM meta WHERE key = ?", [
      key,
    ]);
    return rows[0]?.value ?? null;
  }

  async allMeta(): Promise<Map<string, string>> {
    const rows = await this.sql.all<{ key: string; value: string }>(
      "SELECT key, value FROM meta WHERE key <> ?",
      [META_SCHEMA_KEY],
    );
    return new Map(rows.map((r) => [r.key, r.value]));
  }

  async states(): Promise<EntityState[]> {
    const rows = await this.sql.all<{ state: string }>("SELECT state FROM replica_state");
    return rows.map((r) => JSON.parse(r.state) as EntityState);
  }

  async held(): Promise<HeldOp[]> {
    const rows = await this.sql.all<{ held: string }>(
      "SELECT held FROM replica_held ORDER BY rowid",
    );
    return rows.map((r) => JSON.parse(r.held) as HeldOp);
  }

  async outbox(): Promise<OutboxRow[]> {
    const rows = await this.sql.all<{
      op_id: string;
      actor_id: string;
      op: string;
      status: OutboxStatus;
      receipt: string | null;
    }>("SELECT op_id, actor_id, op, status, receipt FROM outbox ORDER BY rowid");
    this.unreadableOutbox = 0;
    const out: OutboxRow[] = [];
    for (const r of rows) {
      const op = await this.reveal(r.actor_id, r.op);
      const receipt = r.receipt === null ? "" : await this.reveal(r.actor_id, r.receipt);
      if (op === null || receipt === null) {
        // A confirmed op is on the server: skipped, not counted (the person lost nothing).
        if (r.status !== "confirmed") this.unreadableOutbox += 1;
        warnUnreadable("outbox", r.op_id, r.actor_id);
        continue;
      }
      out.push({
        op_id: r.op_id,
        actor_id: r.actor_id,
        op: JSON.parse(op) as Op,
        status: r.status,
        receipt: receipt === "" ? null : (JSON.parse(receipt) as Receipt),
      });
    }
    return out;
  }

  async attention(): Promise<AttentionRow[]> {
    const rows = await this.sql.all<{ op_id: string; actor_id: string; item: string }>(
      "SELECT op_id, actor_id, item FROM attention ORDER BY rowid",
    );
    this.unreadableAttention = 0;
    const out: AttentionRow[] = [];
    for (const r of rows) {
      const item = await this.reveal(r.actor_id, r.item);
      if (item === null) {
        this.unreadableAttention += 1;
        warnUnreadable("attention", r.op_id, r.actor_id);
        continue;
      }
      out.push({ op_id: r.op_id, actor_id: r.actor_id, item: JSON.parse(item) as AttentionItem });
    }
    return out;
  }

  async pendingBlobs(): Promise<PendingBlobInfo[]> {
    const rows = await this.sql.all<PendingBlobInfo>(
      "SELECT actor_id, sha, mime, size, created_at, attempts, last_error FROM pending_blob " +
        "ORDER BY rowid",
    );
    // Backends hand INTEGER columns back as number or bigint; the contract is number.
    return rows.map((r) => ({
      actor_id: r.actor_id,
      sha: r.sha,
      mime: r.mime,
      size: Number(r.size),
      created_at: Number(r.created_at),
      attempts: Number(r.attempts),
      last_error: r.last_error ?? null,
    }));
  }

  async pendingBlobBytes(actorId: string, sha: string): Promise<Uint8Array | null> {
    const rows = await this.sql.all<{ bytes: string }>(
      "SELECT bytes FROM pending_blob WHERE actor_id = ? AND sha = ?",
      [actorId, sha],
    );
    const stored = rows[0]?.bytes;
    if (stored === undefined) return null;
    if (!isEncrypted(stored)) return b64ToBytes(stored);
    if (!this.cipher) throw new CipherError("encrypted value without a cipher");
    if (this.cipher.decryptBytes) return this.cipher.decryptBytes(actorId, stored);
    return b64ToBytes(await this.cipher.decrypt(actorId, stored));
  }

  async write(writes: readonly ClientDbWrite[]): Promise<void> {
    const prepared: PreparedWrite[] = [];
    for (const w of writes) prepared.push(await this.prepare(w));
    const statements = toStatements(prepared);
    if (statements.length === 0) return;
    if (statements.length === 1 && statements[0]) {
      await this.sql.run(statements[0].sql, statements[0].params);
      return;
    }
    await this.sql.batch(statements);
  }

  close(): Promise<void> {
    return this.sql.close();
  }

  /** Serialises (and encrypts) the secret columns of a write. */
  private async prepare(w: ClientDbWrite): Promise<PreparedWrite> {
    switch (w.t) {
      case "outbox":
        return {
          t: "outbox_raw",
          op_id: w.row.op_id,
          actor_id: w.row.actor_id,
          op: await this.conceal(w.row.actor_id, JSON.stringify(w.row.op)),
          status: w.row.status,
          receipt:
            w.row.receipt === null
              ? null
              : await this.conceal(w.row.actor_id, JSON.stringify(w.row.receipt)),
        };
      case "attention":
        return {
          t: "attention_raw",
          op_id: w.row.op_id,
          actor_id: w.row.actor_id,
          item: await this.conceal(w.row.actor_id, JSON.stringify(w.row.item)),
        };
      case "blob": {
        const { bytes, ...info } = w.row;
        return { t: "blob_raw", ...info, bytes: await this.sealBytes(info.actor_id, bytes) };
      }
      default:
        return w;
    }
  }

  /** The bytes of a queued blob as stored: base64, or the envelope of the person's key. */
  private async sealBytes(actorId: string, bytes: Uint8Array): Promise<string> {
    if (!this.cipher) return bytesToB64(bytes);
    if (this.cipher.encryptBytes) return this.cipher.encryptBytes(actorId, bytes);
    return this.cipher.encrypt(actorId, bytesToB64(bytes));
  }

  private conceal(actorId: string, plaintext: string): Promise<string> | string {
    return this.cipher ? this.cipher.encrypt(actorId, plaintext) : plaintext;
  }

  /**
   * The plaintext of a stored value, or null when it cannot be read: encrypted without a cipher,
   * or the cipher has no key for that person / the value was tampered with. A plain value (written
   * before the cipher existed) is returned as is.
   */
  private async reveal(actorId: string, stored: string): Promise<string | null> {
    if (!isEncrypted(stored)) return stored;
    if (!this.cipher) return null;
    try {
      return await this.cipher.decrypt(actorId, stored);
    } catch {
      return null;
    }
  }
}

function warnUnreadable(table: string, opId: string, actorId: string): void {
  console.warn(`[db-client] ${table} row ${opId} of ${actorId} cannot be decrypted; skipped`);
}
