// When the nightly snapshot is due (plan 5.3, contracts §31): 02:00 on the wall clock of a zone —
// the oldest live site's, or the server's own when there is none. Pure: `Intl` through the PM
// calendar helpers of @lkup/schema, no timers.
//
// A night is named by its date in that zone, so a 02:00 that happens twice (clocks going back)
// is one slot: its first instant. A 02:00 that never happens (clocks going forward) moves to the
// first instant after the gap — 03:00 when the hour from 02:00 to 03:00 is skipped.

import { addToDate, instantOf, wallOf } from "@lkup/schema";

export const HOUR_MS = 60 * 60 * 1000;
/** The wall-clock hour of the nightly snapshot. */
export const NIGHTLY_HOUR = 2;
/** A snapshot newer than this makes the night's own unnecessary (the Mac app's daily one counts). */
export const FRESH_MS = 20 * HOUR_MS;

/** One night: the zone's date and the instant its 02:00 names. */
export interface Slot {
  date: string;
  at: number;
}

function dateKey(day: { y: number; mo: number; d: number }): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(day.y, 4)}-${pad(day.mo)}-${pad(day.d)}`;
}

/** The slot of the calendar day `day` in `zone`. */
export function slotOn(day: { y: number; mo: number; d: number }, zone: string): Slot {
  return {
    date: dateKey(day),
    at: instantOf({ y: day.y, mo: day.mo, d: day.d, h: NIGHTLY_HOUR, mi: 0, s: 0, ms: 0 }, zone),
  };
}

/** The latest slot at or before `now`: today's once its 02:00 has come, else yesterday's. */
export function currentSlot(now: number, zone: string): Slot {
  const today = wallOf(now, zone);
  const slot = slotOn(today, zone);
  return slot.at <= now ? slot : slotOn(addToDate(today, -1, "day"), zone);
}

/** The first slot strictly after `now`. */
export function nextSlot(now: number, zone: string): Slot {
  const today = wallOf(now, zone);
  const slot = slotOn(today, zone);
  return slot.at > now ? slot : slotOn(addToDate(today, 1, "day"), zone);
}

/**
 * When the next snapshot will be taken: `due` (the current slot is still open) means the next
 * tick; then every slot that a snapshot newer than `FRESH_MS` would make it skip is passed over.
 */
export function nextSnapshotAt(opts: {
  now: number;
  zone: string;
  /** The current slot has not been handled (taken or skipped) yet. */
  due: boolean;
  /** The newest snapshot's time, or null. */
  newest: number | null;
  /** A failed attempt waits for this (a retry an hour later). */
  retryAt: number | null;
}): number {
  const { now, zone, newest } = opts;
  if (opts.retryAt !== null) return Math.max(now, opts.retryAt);
  const fresh = (at: number) => newest !== null && at - newest < FRESH_MS;
  if (opts.due && !fresh(now)) return now;
  let slot = nextSlot(now, zone);
  for (let i = 0; i < 3 && fresh(slot.at); i++) slot = nextSlot(slot.at, zone);
  return slot.at;
}
