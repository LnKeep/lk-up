// Batch kinds on a phone (contracts §194): the daily job writes one `wo_overdue` row per overdue
// work order and a `daily_digest` per site, often dozens at 07:00. Posted one each they bury the
// notifications that need a hand now, and Android stops showing an app's notifications at about
// fifty (`NotificationService`: «Package has already posted or enqueued N notifications»), so a
// `wo_assigned` after them is silently lost. A phone shows one notification per batch kind,
// under a fixed key, so each new one replaces the last; every other kind stays one per row.

import { COLLAPSED_NOTIFICATION_KINDS } from "@lkup/schema";

/** The kinds a phone collapses into one notification each (§194; the one list is in `@lkup/schema`). */
export const COLLAPSED_KINDS: ReadonlySet<string> = new Set(COLLAPSED_NOTIFICATION_KINDS);

/**
 * The key of a batch kind's one notification. The native services hash the same string
 * (`localNotificationId`), so a background round's note and a stream frame replace each other.
 */
export function collapsedKey(kind: string): string {
  return `kind:${kind}`;
}

/** One new unread notification of a background round, already in the reader's words. */
export interface RoundNote {
  /** The notification's ulid. */
  id: string;
  kind: string;
  body: string;
  href: string;
}

/** What a background round posts: `key` feeds `localNotificationId`. */
export interface PostedNote {
  key: string;
  body: string;
  href: string;
}

/**
 * A round's new notifications as the notes to post (§194): every kind outside
 * [COLLAPSED_KINDS] one per row, in order; each batch kind one note under [collapsedKey] at the
 * place of its first row. A batch kind with one row keeps that row's words and link; with more,
 * `wo_overdue` says how many ([overdueCount]) and opens the notifications list, any other batch
 * kind shows its newest row and opens the list.
 */
export function collapseRound(
  notes: readonly RoundNote[],
  overdueCount: (count: number) => string,
): PostedNote[] {
  const out: PostedNote[] = [];
  const batches = new Map<string, { at: number; rows: RoundNote[] }>();
  for (const n of notes) {
    if (!COLLAPSED_KINDS.has(n.kind)) {
      out.push({ key: n.id, body: n.body, href: n.href });
      continue;
    }
    const batch = batches.get(n.kind);
    if (batch) {
      batch.rows.push(n);
      continue;
    }
    batches.set(n.kind, { at: out.length, rows: [n] });
    out.push({ key: collapsedKey(n.kind), body: n.body, href: n.href });
  }
  for (const [kind, { at, rows }] of batches) {
    if (rows.length === 1) continue;
    const newest = rows[rows.length - 1] as RoundNote;
    out[at] = {
      key: collapsedKey(kind),
      body: kind === "wo_overdue" ? overdueCount(rows.length) : newest.body,
      href: "/notifications",
    };
  }
  return out;
}
