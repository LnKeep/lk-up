// PM that caught nothing on the device (contracts §157): the replica's PM work orders turned into the
// runs the rule of @lkup/schema reads (`pmCaughtNothing`), with what each run found — failed checklist
// answers, work orders made from it, parts — counted from the rows the replica holds, and the table
// the Reports block shows and exports. Everything reads the replica, so it works offline.

import {
  byMachine,
  machineOf,
  type PmCaughtNothing,
  type PmRun,
  pmCaughtNothing,
  type ReliabilityPeriod,
} from "@lkup/schema";
import {
  type MovementInput,
  type ReportTable,
  reachedAt,
  type TransitionRow,
  transitionsByWo,
  woFromState,
} from "@lkup/schema/report-data";
import type { EditableState, EntityState, WoLinkLine } from "@lkup/sync";
import { fieldString } from "../sync/replica.ts";
import type { DowntimeEvent } from "./downtime.ts";
import { checklistOf, isOutOfLimits } from "./pm.ts";
import { reliabilityAsset, stopsOf } from "./reliability.ts";
import type { Completeness } from "./reports.ts";

/** What the reader needs of the replica. */
export interface PmQuietSources {
  /** Every live work order (the links and follow-ups look the others up here). */
  workOrders: readonly EditableState[];
  transitions: readonly TransitionRow[];
  /** The `checklist_result` states; the retracted ones and the retract rows are left out here. */
  answers: Iterable<EntityState>;
  /** The live `wo_link` lines. */
  links: readonly WoLinkLine[];
  movements: readonly MovementInput[];
  /** The live `part_reservation` states. */
  reservations: readonly EditableState[];
  /** Every asset, deleted ones too (a stop on a part deleted since still finds its machine). */
  assets: readonly EntityState[];
  events: readonly DowntimeEvent[];
  plannedDefs?: ReadonlySet<string>;
  /** One site, or "" for every site of the person. */
  site: string;
}

/** Whole numbers stay whole; fractions are rounded to six places against drift (as `stock.ts`). */
function tidy(n: number): number {
  const rounded = Math.round(n * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

function add<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  const set = map.get(key);
  if (set) set.add(value);
  else map.set(key, new Set([value]));
}

/**
 * The PM runs of the scope: every live work order with a `source_pm_id` at the site, with its
 * Done time (null while unfinished) and what it found (contracts §157.1). A finished run whose
 * Done time is unknown (no transition, no `closed_at`) is left out: it can be neither dated nor
 * called overdue.
 */
export function pmRunsOf(src: PmQuietSources): PmRun[] {
  const tree = new Map(
    src.assets
      .filter((a): a is EditableState => a.cls === "editable")
      .map((a) => {
        const asset = reliabilityAsset(a);
        return [asset.id, asset] as const;
      }),
  );
  const byWo = transitionsByWo(src.transitions);
  const live = new Map(src.workOrders.map((w) => [w.entity_id, w] as const));

  const runs: Array<{ state: EditableState; done: number | null }> = [];
  for (const w of src.workOrders) {
    if (!fieldString(w, "source_pm_id")) continue;
    if (src.site && fieldString(w, "site_id") !== src.site) continue;
    const status = fieldString(w, "status");
    if (status === "done" || status === "closed") {
      const at = reachedAt(woFromState(w), "done", byWo).at;
      if (at === null) continue;
      runs.push({ state: w, done: at });
    } else {
      runs.push({ state: w, done: null });
    }
  }
  const runIds = new Set(runs.map((r) => r.state.entity_id));

  // 1. failed items: every live answer of the run that is a Fail or a reading out of limits
  const failed = new Map<string, number>();
  const items = new Map<string, Map<string, { min?: number; max?: number; number: boolean }>>();
  for (const r of runs) {
    const checklist = checklistOf(r.state.fields.checklist_snapshot);
    if (!checklist) continue;
    items.set(
      r.state.entity_id,
      new Map(
        checklist.items.map((i) => [
          i.id,
          {
            number: i.kind === "number",
            ...(i.min !== undefined ? { min: i.min } : {}),
            ...(i.max !== undefined ? { max: i.max } : {}),
          },
        ]),
      ),
    );
  }
  for (const row of src.answers) {
    if (row.cls !== "row" || row.retracted_by !== null || row.fields.retracts != null) continue;
    const wo = row.fields.work_order_id;
    if (typeof wo !== "string" || !runIds.has(wo)) continue;
    let bad = row.fields.pass === false;
    const value = row.fields.value;
    if (!bad && typeof value === "number" && Number.isFinite(value)) {
      const itemId = row.fields.item_id;
      const item = typeof itemId === "string" ? items.get(wo)?.get(itemId) : undefined;
      bad = item?.number === true && isOutOfLimits(item, value);
    }
    if (bad) failed.set(wo, (failed.get(wo) ?? 0) + 1);
  }

  // 2. work orders made from the run
  const made = new Map<string, Set<string>>();
  for (const w of src.workOrders) {
    const source = fieldString(w, "source_work_order_id");
    if (source && source !== w.entity_id && runIds.has(source)) add(made, source, w.entity_id);
  }
  const corrective = (id: string): boolean => fieldString(live.get(id), "type") === "corrective";
  for (const l of src.links) {
    if (l.kind === "parent_of") {
      if (runIds.has(l.from) && live.has(l.to) && l.to !== l.from) add(made, l.from, l.to);
    } else if (l.kind === "related") {
      if (runIds.has(l.from) && corrective(l.to) && l.to !== l.from) add(made, l.from, l.to);
      if (runIds.has(l.to) && corrective(l.from) && l.to !== l.from) add(made, l.to, l.from);
    }
  }

  // 3. parts: issued (net) or reserved
  const issued = new Map<string, Map<string, number>>();
  for (const m of src.movements) {
    if (!m.live || m.work_order_id === null || !runIds.has(m.work_order_id)) continue;
    if (m.reason !== "consumption" && m.reason !== "return") continue;
    let perPart = issued.get(m.work_order_id);
    if (!perPart) {
      perPart = new Map();
      issued.set(m.work_order_id, perPart);
    }
    perPart.set(m.part_id, (perPart.get(m.part_id) ?? 0) - m.delta);
  }
  const parts = new Map<string, Set<string>>();
  for (const [wo, perPart] of issued) {
    for (const [part, net] of perPart) if (tidy(net) > 0) add(parts, wo, part);
  }
  for (const r of src.reservations) {
    const wo = fieldString(r, "work_order_id");
    const part = fieldString(r, "part_id");
    if (wo && part && runIds.has(wo)) add(parts, wo, part);
  }

  return runs.map(({ state, done }) => {
    const asset = fieldString(state, "asset_id");
    const due = state.fields.due_at;
    return {
      id: state.entity_id,
      schedule_id: fieldString(state, "source_pm_id") ?? "",
      machine_id: asset === null ? null : machineOf(asset, tree),
      due_at: typeof due === "number" && Number.isFinite(due) ? due : null,
      done_at: done,
      failed_items: failed.get(state.entity_id) ?? 0,
      made_orders: made.get(state.entity_id)?.size ?? 0,
      parts: parts.get(state.entity_id)?.size ?? 0,
    };
  });
}

/**
 * A schedule's name for the table: its own title, else the title its work orders carry (a schedule
 * removed since has no live row, its work orders keep the title).
 */
export function pmScheduleTitles(
  workOrders: readonly EditableState[],
  schedules: readonly EditableState[],
): Map<string, string> {
  const out = new Map<string, string>();
  for (const w of workOrders) {
    const id = fieldString(w, "source_pm_id");
    if (id && !out.has(id)) out.set(id, fieldString(w, "title") ?? id);
  }
  for (const s of schedules) out.set(s.entity_id, fieldString(s, "title") ?? s.entity_id);
  return out;
}

export interface PmQuietBlock extends PmCaughtNothing {
  completeness: Completeness;
}

/** The rule over the device's replica (contracts §157), cut at `now`. */
export function pmCaughtNothingBlock(
  src: PmQuietSources,
  period: ReliabilityPeriod,
  now: number,
): PmQuietBlock {
  const stops = byMachine(
    stopsOf(
      src.site ? src.events.filter((e) => e.site_id === src.site) : src.events,
      src.plannedDefs,
    ),
    [],
    src.assets.filter((a): a is EditableState => a.cls === "editable").map(reliabilityAsset),
    null,
  ).stops;
  const result = pmCaughtNothing({ runs: pmRunsOf(src), stops, period, now });
  return {
    ...result,
    completeness: {
      based_on: result.finished,
      gaps: result.unjudged > 0 ? [{ kind: "not_judged", count: result.unjudged }] : [],
    },
  };
}

/** The words of the table: its headers and the two sentences. */
export interface PmQuietWords {
  headers: {
    machine: string;
    schedule: string;
    suggestion: string;
    runs: string;
    breakdowns: string;
  };
  /** For a quiet schedule. */
  lengthen: string;
  /** For a machine that kept breaking down. */
  checklist: string;
}

/**
 * The table as shown and exported (contracts §157.4): the quiet schedules grouped under their
 * machine (machine label, then schedule label, byte order), then the machines that broke down
 * despite their PM. `machineLabel` / `scheduleLabel` give the words for an id.
 */
export function pmCaughtNothingTable(
  block: PmCaughtNothing,
  machineLabel: (id: string) => string,
  scheduleLabel: (id: string) => string,
  words: PmQuietWords,
): ReportTable {
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const quiet = block.schedules
    .map((s) => ({
      machine: s.machine_id === null ? "" : machineLabel(s.machine_id),
      schedule: scheduleLabel(s.schedule_id),
      runs: s.runs,
      breakdowns: s.breakdowns,
    }))
    .sort((a, b) => order(a.machine, b.machine) || order(a.schedule, b.schedule));
  const breaking = block.machines
    .map((m) => ({ machine: machineLabel(m.machine_id), runs: m.runs, breakdowns: m.breakdowns }))
    .sort((a, b) => order(a.machine, b.machine));
  return {
    columns: [
      words.headers.machine,
      words.headers.schedule,
      words.headers.suggestion,
      words.headers.runs,
      words.headers.breakdowns,
    ],
    rows: [
      ...quiet.map((r) => [
        r.machine,
        r.schedule,
        words.lengthen,
        String(r.runs),
        String(r.breakdowns),
      ]),
      ...breaking.map((r) => [
        r.machine,
        "",
        words.checklist,
        String(r.runs),
        String(r.breakdowns),
      ]),
    ],
  };
}
