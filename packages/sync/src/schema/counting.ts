// The answers that count on a work order's checklist (contracts §53, §59.1): one pure function
// every reader shares — the web's checklist and its Done sheet, the authority's
// `checklist_incomplete` and the server's out-of-limits rule.
//
// **Time** is the order the answers already use (`latestVerdicts`): a row's `at`, then its op
// clock. A `checklist_result` row **holds** from its own time until it is retracted (the time of the
// row that retracts it; a row retracted no later than its own time never held; a live row holds
// on). An item's answer at a time is the newest row of that item holding then. **Visible at a
// time** is `visibleItemIds` over the verdicts of the answers that **count** at that time. The
// **changes** of an item are the times at which a row of an item in its chain (the items its
// `show_if` waits for, transitively) starts or stops holding. A row of an item with a condition
// **counts** while the item is visible now and was visible right after every change of the item
// strictly after the row's own time — so an answer given while the item was already hidden (an
// offline device still saw it) counts once the item shows, unless a change hid the item after
// the answer. Once a change leaves the item hidden, every row of the item holding then is
// **spent**: it never counts again, and the item reads as unanswered until it is answered anew.
// An item's counting answer is its newest live row when that row counts. Items without `show_if`
// have no changes: every live row counts and the newest is the answer, exactly as before §59.

import { type VisibilityItem, visibleItemIds } from "@lkup/schema";
import type { AppendRow, EntityState } from "../state.ts";
import { inSlot } from "./rounds.ts";

/**
 * One asset of a round (contracts §62.3): only the answers for that asset count — `key` null is
 * the main asset (answers with no `asset_id`, or the main asset's id), else a listed asset's id.
 */
export interface AnswerSlot {
  key: string | null;
  /** The work order's main asset (`work_order.asset_id`). */
  main: unknown;
}

/** A moment on the answers' time line: `at`, then the op clock. */
interface Moment {
  at: number;
  hlc: string;
}

function momentOf(row: AppendRow): Moment {
  const at = row.fields.at;
  return { at: typeof at === "number" && Number.isFinite(at) ? at : 0, hlc: row.hlc };
}

function compareMoments(a: Moment, b: Moment): number {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  return a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : 0;
}

/** One row as the time line reads it: when it starts and stops holding (null: it holds on). */
interface Span {
  row: AppendRow;
  item: string;
  start: Moment;
  end: Moment | null;
}

function verdictOf(row: AppendRow | undefined): boolean | undefined {
  const pass = row?.fields.pass;
  return typeof pass === "boolean" ? pass : undefined;
}

/** What a work order's checklist counts now (contracts §59.1). */
export interface CountingAnswers {
  /** The ids of the items visible now: `visibleItemIds` over the counting answers' verdicts. */
  visible: Set<string>;
  /** The counting answer per item: its newest live row while the item shows and it is not spent. */
  answers: Map<string, AppendRow>;
  /** The rows a change of their item's chain left hidden after they were given (entity ids). */
  spent: Set<string>;
  /** Whether a row counts: a live row of this work order, its item visible now, not spent. */
  counts(row: EntityState): boolean;
}

/**
 * The answers that count on work order `workOrderId` whose checklist holds `items` (contracts
 * §59.1), from its `checklist_result` rows — every row, retracted ones included (they held for a
 * while). Rows of other work orders and of items the checklist does not hold are ignored. With a
 * `slot` (contracts §62.3) only that asset's rows are read: an answer of asset X never shows or
 * hides an item of asset Y; without one every row counts as before §62 (a work order with no
 * extra assets answers only its main asset, so both read the same).
 */
export function countingAnswers(
  workOrderId: string,
  items: readonly VisibilityItem[],
  rows: Iterable<EntityState>,
  slot?: AnswerSlot,
): CountingAnswers {
  const known = new Set(items.map((i) => i.id));
  const byId = new Map<string, AppendRow>();
  const mine: AppendRow[] = [];
  for (const row of rows) {
    if (row.cls !== "row") continue;
    const f = row.fields;
    if (f.work_order_id !== workOrderId || typeof f.item_id !== "string") continue;
    byId.set(row.entity_id, row);
    if (slot && !inSlot(f, slot.key, slot.main)) continue;
    if (known.has(f.item_id)) mine.push(row);
  }

  // The chain of each item: the items its `show_if` waits for, transitively.
  const chains = new Map<string, Set<string>>();
  for (const item of items) {
    const chain = new Set<string>();
    const target = item.show_if?.item;
    if (target !== undefined) {
      chain.add(target);
      for (const id of chains.get(target) ?? []) chain.add(id);
    }
    chains.set(item.id, chain);
  }

  // The time line: every start and stop of a row holding, grouped by moment.
  const spans: Span[] = [];
  for (const row of mine) {
    const start = momentOf(row);
    let end: Moment | null = null;
    if (row.retracted_by !== null) {
      const by = byId.get(row.retracted_by);
      if (!by) continue;
      end = momentOf(by);
      if (compareMoments(end, start) <= 0) continue;
    }
    spans.push({ row, item: row.fields.item_id as string, start, end });
  }
  interface Change {
    at: Moment;
    starts: Span[];
    ends: Span[];
  }
  const changes = new Map<string, Change>();
  const changeAt = (at: Moment): Change => {
    const key = `${at.at}\u0000${at.hlc}`;
    let change = changes.get(key);
    if (!change) {
      change = { at, starts: [], ends: [] };
      changes.set(key, change);
    }
    return change;
  };
  for (const span of spans) {
    changeAt(span.start).starts.push(span);
    if (span.end) changeAt(span.end).ends.push(span);
  }
  const timeline = [...changes.values()].sort((a, b) => compareMoments(a.at, b.at));

  const held = new Map<string, Span[]>(items.map((i) => [i.id, []]));
  const spent = new Set<string>();
  let visible = visibleItemIds(items, () => undefined);
  let answers = new Map<string, AppendRow>();
  for (const change of timeline) {
    for (const span of change.ends) {
      const list = held.get(span.item);
      if (list) list.splice(list.indexOf(span), 1);
    }
    // Starts come in time order, so every list stays sorted by start.
    for (const span of change.starts) held.get(span.item)?.push(span);
    const touched = new Set([...change.starts, ...change.ends].map((s) => s.item));
    // In checklist order: an item's condition names an earlier item, whose counting answer
    // (and spent rows) at this moment are settled by then.
    const shown = new Set<string>();
    const counting = new Map<string, AppendRow>();
    for (const item of items) {
      const cond = item.show_if;
      const visibleNow =
        !cond ||
        (shown.has(cond.item) && verdictOf(counting.get(cond.item)) === (cond.answer === "pass"));
      if (visibleNow) shown.add(item.id);
      const list = held.get(item.id) ?? [];
      if (cond && !visibleNow && [...(chains.get(item.id) ?? [])].some((id) => touched.has(id))) {
        for (const span of list) {
          if (compareMoments(span.start, change.at) < 0) spent.add(span.row.entity_id);
        }
      }
      const newest = list.at(-1);
      if (visibleNow && newest && !spent.has(newest.row.entity_id))
        counting.set(item.id, newest.row);
    }
    visible = shown;
    answers = counting;
  }

  return {
    visible,
    answers,
    spent,
    counts(row) {
      if (row.cls !== "row" || row.retracted_by !== null) return false;
      const f = row.fields;
      if (f.work_order_id !== workOrderId || typeof f.item_id !== "string") return false;
      if (slot && !inSlot(f, slot.key, slot.main)) return false;
      return known.has(f.item_id) && visible.has(f.item_id) && !spent.has(row.entity_id);
    },
  };
}
