// Inventory count sessions (contracts §104), pure: which parts a session covers, the count of each
// part (its latest live line), what the close writes and what the screens flag. Shared by the web
// (the session page, the close review, the history), the authority's tests and the property that
// no movement is ever lost: after the close, a counted part's on-hand in the storeroom is its
// latest count plus every movement made after that count.
//
// "Before the count" is by the rows' `at` (the writing device's clock): a movement with
// `at ≤ line.at` was on the shelf when the counter counted, a later one was not. A session's own
// `count` movements are never part of "before" or "after" — they are what the close adds.

import { lineCost } from "./money.ts";
import { isLiveMovement, type StockMovement } from "./stock.ts";
import type { StockCountStatus } from "./tables/stock-counts.ts";

/** What the count rules need of a movement row. */
export interface CountMovement extends StockMovement {
  id: string;
  reason: string;
  at: number;
  /** Set on a `count` row: the session whose close wrote it. */
  count_id?: string | null;
}

/** What the count rules need of a count line. */
export interface CountLine {
  id: string;
  count_id: string;
  part_id: string;
  qty: number;
  by: string;
  at: number;
  note?: string | null;
  /** Set on a retract row (the correction itself). */
  retracts?: string | null;
  /** Set on a line a retract cancelled. */
  retracted_by?: string | null;
}

/** What the count rules need of a session. */
export interface CountSession {
  id: string;
  site_id: string;
  storeroom_id: string;
  category_id: string | null;
  bin_prefix: string | null;
  blind: boolean;
  status: StockCountStatus;
  closed_at: number | null;
}

/** What the scope needs of a part. */
export interface CountPart {
  id: string;
  /** Null = org-wide (contracts §76). */
  site_id: string | null;
  bin: string | null;
  category_id: string | null;
  /** Contracts §94.2: a duplicate merged into another part is never counted. */
  merged_into_id?: string | null;
}

/** True for a line that counts: neither a correction nor corrected. */
export function isLiveLine(l: CountLine): boolean {
  return (l.retracts ?? null) === null && (l.retracted_by ?? null) === null;
}

/** The order of count lines: by `at`, then by id — the same on every replica. */
export function compareLines(a: CountLine, b: CountLine): number {
  if (a.at !== b.at) return a.at - b.at;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Whole numbers stay whole; fractions are rounded to six places against drift (as `stock.ts`). */
function tidy(n: number): number {
  const rounded = Math.round(n * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

/** The live lines of one session per part, oldest first. */
export function linesByPart(lines: Iterable<CountLine>, countId: string): Map<string, CountLine[]> {
  const out = new Map<string, CountLine[]>();
  for (const l of lines) {
    if (l.count_id !== countId || !isLiveLine(l) || !Number.isFinite(l.qty)) continue;
    let list = out.get(l.part_id);
    if (!list) {
      list = [];
      out.set(l.part_id, list);
    }
    list.push(l);
  }
  for (const list of out.values()) list.sort(compareLines);
  return out;
}

/** The count of each part of a session: its latest live line (contracts §104.2). */
export function latestLines(lines: Iterable<CountLine>, countId: string): Map<string, CountLine> {
  const out = new Map<string, CountLine>();
  for (const [part, list] of linesByPart(lines, countId)) {
    const last = list[list.length - 1];
    if (last) out.set(part, last);
  }
  return out;
}

/** Whether a part's bin falls under a session's bin prefix (trimmed, any case; null = every bin). */
export function binMatches(bin: string | null, prefix: string | null): boolean {
  const p = prefix?.trim().toUpperCase() ?? "";
  if (p === "") return true;
  return (bin ?? "").trim().toUpperCase().startsWith(p);
}

/** A live movement of the part in the storeroom that is not one of the session's own `count` rows. */
function counts(m: CountMovement, partId: string, roomId: string, countId: string): boolean {
  if (m.part_id !== partId || m.storeroom_id !== roomId) return false;
  if (!isLiveMovement(m) || !Number.isFinite(m.delta)) return false;
  return !(m.reason === "count" && m.count_id === countId);
}

/**
 * The on-hand of a part in the storeroom at a moment (contracts §104.5): Σ of its live movements
 * there with `at ≤ at`, the session's own `count` movements left out.
 */
export function stockAtCount(
  movements: Iterable<CountMovement>,
  partId: string,
  roomId: string,
  at: number,
  countId: string,
): number {
  let sum = 0;
  for (const m of movements) if (counts(m, partId, roomId, countId) && m.at <= at) sum += m.delta;
  return tidy(sum);
}

/** What moved after a count: the net quantity, how many movements and the latest one's time. */
export interface MovedAfter {
  qty: number;
  movements: number;
  latest_at: number;
}

/** The live movements of a part in the storeroom after `at` (the session's own left out), or null. */
export function movedAfter(
  movements: Iterable<CountMovement>,
  partId: string,
  roomId: string,
  at: number,
  countId: string,
): MovedAfter | null {
  let qty = 0;
  let n = 0;
  let latest = Number.NEGATIVE_INFINITY;
  for (const m of movements) {
    if (!counts(m, partId, roomId, countId) || m.at <= at) continue;
    qty += m.delta;
    n += 1;
    if (m.at > latest) latest = m.at;
  }
  return n === 0 ? null : { qty: tidy(qty), movements: n, latest_at: latest };
}

/**
 * Contracts §104.6 «Counts differ»: the latest line of each person who counted the part, when two
 * or more of them disagree (oldest first); empty otherwise.
 */
export function differingCounts(list: readonly CountLine[]): CountLine[] {
  const byPerson = new Map<string, CountLine>();
  for (const l of list) byPerson.set(l.by, l);
  const latest = [...byPerson.values()].sort(compareLines);
  const qtys = new Set(latest.map((l) => l.qty));
  return qtys.size > 1 ? latest : [];
}

/** One counted part as the close sees it (contracts §104.5). */
export interface CountCloseLine {
  part_id: string;
  /** The latest live line: the count. */
  line: CountLine;
  counted: number;
  /** The on-hand in the storeroom when it was counted. */
  at_count: number;
  /** `counted − at_count`: what the close writes (nothing when zero). */
  difference: number;
  /** Movements after the count, kept on top of it (flag «Moved after the count»). */
  moved_after: MovedAfter | null;
  /** Flag «Counts differ»: each person's latest line when they disagree. */
  differing: CountLine[];
}

/**
 * The close of a session over what the device holds: one entry per part with a live line, in the
 * order of the parts' first lines. The `count` movements of the close are the entries with a
 * non-zero difference (`closeMovements`).
 */
export function planCountClose(input: {
  session: Pick<CountSession, "id" | "storeroom_id">;
  lines: Iterable<CountLine>;
  movements: readonly CountMovement[];
}): CountCloseLine[] {
  const { session } = input;
  const out: CountCloseLine[] = [];
  for (const [partId, list] of linesByPart(input.lines, session.id)) {
    const line = list[list.length - 1];
    if (!line) continue;
    const atCount = stockAtCount(
      input.movements,
      partId,
      session.storeroom_id,
      line.at,
      session.id,
    );
    out.push({
      part_id: partId,
      line,
      counted: line.qty,
      at_count: atCount,
      difference: tidy(line.qty - atCount),
      moved_after: movedAfter(input.movements, partId, session.storeroom_id, line.at, session.id),
      differing: differingCounts(list),
    });
  }
  return out;
}

/** The fields of one `count` movement of a close (the caller adds `site_id`, ids and cost). */
export interface CountMovementPlan {
  part_id: string;
  storeroom_id: string;
  delta: number;
  count_id: string;
}

/** The `count` movements a close writes: one per non-zero difference. */
export function closeMovements(
  session: Pick<CountSession, "id" | "storeroom_id">,
  plan: readonly CountCloseLine[],
): CountMovementPlan[] {
  return plan
    .filter((p) => p.difference !== 0)
    .map((p) => ({
      part_id: p.part_id,
      storeroom_id: session.storeroom_id,
      delta: p.difference,
      count_id: session.id,
    }));
}

/**
 * Contracts §104.6 on a closed session: per counted part, what the close wrote (Σ of the session's
 * live `count` movements of the part) against what the device now says it should have written
 * (latest count − on-hand at that count). A gap ≠ 0 means something arrived after the close — a
 * movement made before the count, or a count line — and is shown, never fixed by itself.
 */
export interface CountResultLine extends CountCloseLine {
  /** What the close wrote for the part. */
  applied: number;
  /** `difference − applied`; 0 when nothing changed since the close. */
  gap: number;
}

export function countResult(input: {
  session: Pick<CountSession, "id" | "storeroom_id">;
  lines: Iterable<CountLine>;
  movements: readonly CountMovement[];
}): CountResultLine[] {
  const applied = new Map<string, number>();
  for (const m of input.movements) {
    if (m.reason !== "count" || m.count_id !== input.session.id || !isLiveMovement(m)) continue;
    applied.set(m.part_id, tidy((applied.get(m.part_id) ?? 0) + m.delta));
  }
  return planCountClose(input).map((p) => {
    const done = applied.get(p.part_id) ?? 0;
    return { ...p, applied: done, gap: tidy(p.difference - done) };
  });
}

/**
 * The parts a session covers (contracts §104.4): live, not merged away, of the session's site or
 * org-wide, matching the category and the bin prefix, and in the storeroom — stock ≠ 0 there, a
 * live movement there or limits there; in the site's default storeroom every part of the site as
 * well. Parts with a live line in the session are always in (found on the shelf). Order as given.
 */
export function countScope<P extends CountPart>(input: {
  session: Pick<CountSession, "id" | "site_id" | "storeroom_id" | "category_id" | "bin_prefix">;
  parts: readonly P[];
  movements: Iterable<CountMovement>;
  /** Parts with a limits row in the session's storeroom (`part_storeroom_limits`). */
  limitedParts: ReadonlySet<string>;
  /** Whether the session's storeroom is its site's default. */
  isDefault: boolean;
  lines: Iterable<CountLine>;
}): P[] {
  const { session } = input;
  const inRoom = new Set(input.limitedParts);
  for (const m of input.movements) {
    if (m.storeroom_id === session.storeroom_id && isLiveMovement(m)) inRoom.add(m.part_id);
  }
  const found = new Set(latestLines(input.lines, session.id).keys());
  return input.parts.filter((p) => {
    if (found.has(p.id)) return p.site_id === null || p.site_id === session.site_id;
    if (p.merged_into_id) return false;
    if (p.site_id !== null && p.site_id !== session.site_id) return false;
    if (session.category_id && p.category_id !== session.category_id) return false;
    if (!binMatches(p.bin, session.bin_prefix)) return false;
    if (inRoom.has(p.id)) return true;
    return input.isDefault && p.site_id === session.site_id;
  });
}

/** Whether the person sees the expected quantity: always a manager, the others unless blind. */
export function seesExpected(session: Pick<CountSession, "blind">, isManager: boolean): boolean {
  return isManager || !session.blind;
}

/** The money a set of differences is worth at the parts' unit costs (parts without one add 0). */
export function differenceValue(
  lines: Iterable<{ part_id: string; difference: number }>,
  unitCost: (partId: string) => number | null,
): number {
  let sum = 0;
  for (const l of lines) {
    const cost = unitCost(l.part_id);
    if (cost === null || !Number.isFinite(cost)) continue;
    sum = Math.round((sum + lineCost(l.difference, cost)) * 100) / 100;
  }
  return sum === 0 ? 0 : sum;
}
