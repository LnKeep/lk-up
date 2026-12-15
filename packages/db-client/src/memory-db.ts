// The explicit non-persistent `ClientDb`: plain Maps. Chosen when the browser has no OPFS (Safari
// private mode, an old WebView) and for jsdom tests. `persistent` is false and the UI says so.
// Queued blobs (§23) are kept as bytes; like the rest of this backend they die with the tab.

import type { EntityState, HeldOp } from "@lkup/sync";
import type {
  AttentionRow,
  ClientDb,
  ClientDbWrite,
  OutboxRow,
  PendingBlobInfo,
  PendingBlobRow,
} from "./types.ts";

const key = (entity: string, entityId: string) => `${entity}/${entityId}`;
const blobKey = (actorId: string, sha: string) => `${actorId}\u0000${sha}`;

export class MemoryClientDb implements ClientDb {
  readonly backend = "memory" as const;
  readonly persistent = false;
  /** Nothing is encrypted here (the cipher of §12 is ignored), so nothing is unreadable. */
  readonly unreadable = 0;

  /** Nothing is sealed here, so a new key never orphans anything. */
  async hasSealedRows(_actorId: string): Promise<boolean> {
    return false;
  }
  /** Why a persistent backend was not used (`no_opfs`, a worker error), for the UI. */
  readonly fallbackReason: string | null;
  private readonly metaMap = new Map<string, string>();
  private readonly stateMap = new Map<string, EntityState>();
  private readonly heldMap = new Map<string, HeldOp>();
  private readonly outboxMap = new Map<string, OutboxRow>();
  private readonly attentionMap = new Map<string, AttentionRow>();
  private readonly blobMap = new Map<string, PendingBlobRow>();

  constructor(fallbackReason: string | null = null) {
    this.fallbackReason = fallbackReason;
  }

  async meta(k: string): Promise<string | null> {
    return this.metaMap.get(k) ?? null;
  }

  async allMeta(): Promise<Map<string, string>> {
    return new Map(this.metaMap);
  }

  async states(): Promise<EntityState[]> {
    return [...this.stateMap.values()].map((s) => structuredClone(s));
  }

  async held(): Promise<HeldOp[]> {
    return [...this.heldMap.values()].map((h) => structuredClone(h));
  }

  async outbox(): Promise<OutboxRow[]> {
    return [...this.outboxMap.values()].map((r) => structuredClone(r));
  }

  async attention(): Promise<AttentionRow[]> {
    return [...this.attentionMap.values()].map((r) => structuredClone(r));
  }

  async pendingBlobs(): Promise<PendingBlobInfo[]> {
    return [...this.blobMap.values()].map(({ bytes: _bytes, ...info }) => ({ ...info }));
  }

  async pendingBlobBytes(actorId: string, sha: string): Promise<Uint8Array | null> {
    const row = this.blobMap.get(blobKey(actorId, sha));
    return row ? row.bytes.slice() : null;
  }

  async write(writes: readonly ClientDbWrite[]): Promise<void> {
    for (const w of writes) {
      switch (w.t) {
        case "meta":
          if (w.value === null) this.metaMap.delete(w.key);
          else this.metaMap.set(w.key, w.value);
          break;
        case "state":
          this.stateMap.set(key(w.state.entity, w.state.entity_id), structuredClone(w.state));
          break;
        case "state_del":
          this.stateMap.delete(key(w.entity, w.entity_id));
          break;
        case "replica_clear":
          this.stateMap.clear();
          this.heldMap.clear();
          break;
        case "held":
          this.heldMap.set(w.held.op.op_id, structuredClone(w.held));
          break;
        case "held_del":
          this.heldMap.delete(w.op_id);
          break;
        case "held_del_entity":
          for (const [id, h] of this.heldMap) {
            if (h.op.entity === w.entity && h.op.entity_id === w.entity_id) this.heldMap.delete(id);
          }
          break;
        case "outbox": {
          const existing = this.outboxMap.get(w.row.op_id);
          // Keep the insertion position of an existing row, like the rowid does in SQL.
          if (existing) Object.assign(existing, structuredClone(w.row));
          else this.outboxMap.set(w.row.op_id, structuredClone(w.row));
          break;
        }
        case "outbox_del":
          this.outboxMap.delete(w.op_id);
          break;
        case "outbox_del_pending":
          for (const [id, r] of this.outboxMap) {
            if (r.actor_id === w.actor_id && r.status === "pending") this.outboxMap.delete(id);
          }
          break;
        case "attention": {
          const existing = this.attentionMap.get(w.row.op_id);
          if (existing) Object.assign(existing, structuredClone(w.row));
          else this.attentionMap.set(w.row.op_id, structuredClone(w.row));
          break;
        }
        case "attention_del_actor":
          for (const [id, r] of this.attentionMap) {
            if (r.actor_id === w.actor_id) this.attentionMap.delete(id);
          }
          break;
        case "blob": {
          const k = blobKey(w.row.actor_id, w.row.sha);
          if (!this.blobMap.has(k)) {
            this.blobMap.set(k, { ...w.row, bytes: w.row.bytes.slice() });
          }
          break;
        }
        case "blob_attempt": {
          const row = this.blobMap.get(blobKey(w.actor_id, w.sha));
          if (row) {
            row.attempts = w.attempts;
            row.last_error = w.last_error;
          }
          break;
        }
        case "blob_del":
          this.blobMap.delete(blobKey(w.actor_id, w.sha));
          break;
        case "blob_del_actor":
          for (const [k, row] of this.blobMap) {
            if (row.actor_id === w.actor_id) this.blobMap.delete(k);
          }
          break;
        case "wipe":
          this.metaMap.clear();
          this.stateMap.clear();
          this.heldMap.clear();
          this.outboxMap.clear();
          this.attentionMap.clear();
          this.blobMap.clear();
          break;
      }
    }
  }

  async close(): Promise<void> {
    // Nothing to release.
  }
}
