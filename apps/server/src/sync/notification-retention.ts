// Notification retention (contracts §31; §25 left the table without one): the daily retention task
// soft-deletes notifications read more than 90 days ago and any older than 180 days, through
// instance-signed `delete` ops (`deleted_at`, LWW like every soft delete) in batches of 200. The
// app already hides deleted rows. The windows are fixed: `LKUP_RETENTION_DAYS` is about the
// journal and the `ops` log, not about these messages.

import type { EntityState, PushResult } from "@lkup/sync";
import { DAY_MS } from "./retention.ts";
import type { InstanceWrite } from "./runtime.ts";

export const NOTIFICATION_READ_KEEP_DAYS = 90;
export const NOTIFICATION_KEEP_DAYS = 180;
export const NOTIFICATION_PRUNE_BATCH = 200;

/** Live notifications read before `now − 90 d` or created before `now − 180 d`, oldest first. */
export function staleNotificationIds(states: Iterable<EntityState>, now: number): string[] {
  const readCutoff = now - NOTIFICATION_READ_KEEP_DAYS * DAY_MS;
  const ageCutoff = now - NOTIFICATION_KEEP_DAYS * DAY_MS;
  const out: Array<{ id: string; at: number }> = [];
  for (const state of states) {
    if (state.cls !== "editable" || state.entity !== "notification") continue;
    const f = state.fields;
    if (f.deleted_at != null) continue;
    const createdAt = typeof f.created_at === "number" ? f.created_at : null;
    const readAt = typeof f.read_at === "number" ? f.read_at : null;
    const old = createdAt !== null && createdAt < ageCutoff;
    const readLongAgo = readAt !== null && readAt < readCutoff;
    if (old || readLongAgo) out.push({ id: state.entity_id, at: createdAt ?? 0 });
  }
  return out.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)).map((n) => n.id);
}

export interface NotificationPruneReport {
  deleted: number;
  batches: number;
  rejected: number;
}

/** Soft-deletes the stale notifications in batches (one push each); returns what happened. */
export async function pruneNotifications(opts: {
  states: () => Iterable<EntityState>;
  instanceOps: (writes: readonly InstanceWrite[]) => Promise<PushResult>;
  now: number;
  batch?: number;
}): Promise<NotificationPruneReport> {
  const ids = staleNotificationIds(opts.states(), opts.now);
  const size = opts.batch ?? NOTIFICATION_PRUNE_BATCH;
  const report: NotificationPruneReport = { deleted: 0, batches: 0, rejected: 0 };
  for (let i = 0; i < ids.length; i += size) {
    const writes: InstanceWrite[] = ids.slice(i, i + size).map((id) => ({
      entity: "notification",
      entity_id: id,
      kind: "delete",
      payload: { deleted_at: opts.now },
    }));
    const res = await opts.instanceOps(writes);
    report.batches += 1;
    report.rejected += res.rejected.length;
    report.deleted += writes.length - res.rejected.length;
  }
  return report;
}
