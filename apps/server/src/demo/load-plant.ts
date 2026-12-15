// The load plant (contracts §75.2; plan 5.9): a plant the size of a few years of a busy site —
// 10 000 work orders, 300 assets, 2 000 labour entries, 5 000 stock movements, with the history the
// report blocks and the export read beside them (status transitions, requests, stops, other
// costs, people) — for the latency budgets of the web report blocks (`apps/web/src/lib/reports.ts`,
// `reports.load.test.ts`) and of the server export (`sync/export.load.test.ts`).
//
// Pure and deterministic like the demo plan (`plan.ts`): its **own** RNG stream (a seed derived
// from `perf|<seed>|plant`, never the demo plan's), ids from that stream, every time on or before
// `now`. It builds the records' **states** (as a replica or the authority holds them, one HLC stamp
// per field), not ops: what is measured is reading and reporting on a grown plant, not pushing it
// (pushing 50 000 ops would take the budget of the whole check stage). Nothing here reads a clock,
// the machine or the network; the import graph is `node:crypto`, `@lkup/schema` and `@lkup/sync`,
// so the web tests take it through the `lkup-load-plant` alias as they take `lkup-demo-plan`.

import { createHash } from "node:crypto";
import { DEFAULT_WO_NUMBER_FORMAT, formatNumber } from "@lkup/schema";
import {
  type AppendRow,
  type EditableState,
  type EntityState,
  encodeHlc,
  mulberry32,
  type Prng,
  ulid,
} from "@lkup/sync";

/** The sizes of contracts §75.2 (the four named there) and of the history around them. */
export const LOAD_PLANT_SIZES = {
  work_orders: 10_000,
  assets: 300,
  labor_entries: 2_000,
  movements: 5_000,
  // around them, so every block and dataset has something to read
  people: 40,
  locations: 12,
  parts: 120,
  requests: 2_000,
  downtime_events: 1_500,
  additional_costs: 500,
} as const;

/** The seed the tests use unless told otherwise. */
export const LOAD_SEED = 75;
/** The history ends at `now` and starts this many days before it. */
export const LOAD_HISTORY_DAYS = 365;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** What the plant goes into: an org and a site that exist, and the site's storeroom. */
export interface LoadPlantBase {
  orgId: string;
  siteId: string;
  storeroomId: string;
}

export interface LoadPlantOptions {
  /** The end of the history: nothing is dated after it. */
  now: number;
  /** Default `LOAD_SEED`. */
  seed?: number;
}

export interface LoadPlant {
  /** Every record, in creation order of their kinds (people, places, assets, parts, history). */
  states: EntityState[];
  /** Records per entity, for the test's own checks. */
  counts: Record<string, number>;
  /** The people the plant made (technicians of the site), by id. */
  people: string[];
}

/** A 32-bit seed from the plant's seed and a key: PERF's own stream. */
function streamSeed(seed: number, key: string): number {
  return createHash("sha256").update(`perf|${seed}|${key}`).digest().readUInt32LE(0);
}

const TITLES = [
  "Pump leaking at the seal",
  "Conveyor belt tracking off",
  "Filler nozzle drips",
  "Guard switch faulty",
  "Bearing noise on the gearbox",
  "Air leak on the cylinder",
  "Label sensor misreads",
  "Motor overheating",
  "Lubrication round",
  "Safety inspection",
] as const;
const PRIORITIES = ["low", "medium", "medium", "high", "critical"] as const;
const HOLD = ["waiting_parts", "waiting_vendor", "waiting_approval"] as const;

/**
 * The load plant on `base`'s site: deterministic from the seed and `now` (the same states, ids
 * and order on every run and every machine).
 */
export function planLoadPlant(base: LoadPlantBase, opts: LoadPlantOptions): LoadPlant {
  const seed = opts.seed ?? LOAD_SEED;
  const rng: Prng = mulberry32(streamSeed(seed, "plant"));
  const now = opts.now;
  const start = now - LOAD_HISTORY_DAYS * DAY;
  const system = ulid(start, rng.next);
  let counter = 0;
  const stamp = (at: number) => ({
    hlc: encodeHlc({ physical: at, counter: counter++ % 0xffff, node_id: system }),
    op_id: ulid(at, rng.next),
  });
  const states: EntityState[] = [];
  const counts: Record<string, number> = {};
  const count = (entity: string) => {
    counts[entity] = (counts[entity] ?? 0) + 1;
  };

  const editable = (entity: string, at: number, fields: Record<string, unknown>): string => {
    const id = ulid(at, rng.next);
    const all = { created_at: at, updated_at: at, deleted_at: null, ...fields };
    const clock = stamp(at);
    const _clocks: EditableState["_clocks"] = {};
    for (const key of Object.keys(all)) _clocks[key] = clock;
    states.push({ cls: "editable", entity, entity_id: id, fields: all, _clocks });
    count(entity);
    return id;
  };
  const row = (entity: string, at: number, by: string, fields: Record<string, unknown>): string => {
    const id = ulid(at, rng.next);
    const clock = stamp(at);
    const r: AppendRow = {
      cls: "row",
      entity,
      entity_id: id,
      op_id: clock.op_id,
      hlc: clock.hlc,
      actor_id: by,
      fields: { by, at, retracts: null, ...fields },
      retracted_by: null,
    };
    states.push(r);
    count(entity);
    return id;
  };
  const between = (from: number, to: number): number =>
    Math.min(now, Math.floor(from + rng.next() * Math.max(0, to - from)));

  const site = base.siteId;
  const sizes = LOAD_PLANT_SIZES;

  // ----- people and places -----
  const people: string[] = [];
  for (let i = 0; i < sizes.people; i++) {
    const id = editable("person", start, {
      name: `Technician ${String(i + 1).padStart(2, "0")}`,
      email: null,
      hourly_rate: 30 + rng.int(30),
      locale: null,
    });
    people.push(id);
    editable("membership", start, { person_id: id, site_id: site, role: "technician" });
  }
  const locations: string[] = [];
  for (let i = 0; i < sizes.locations; i++) {
    locations.push(
      editable("location", start, {
        site_id: site,
        name: `Hall ${i + 1}`,
        code: `H${i + 1}`,
        parent_id: null,
      }),
    );
  }
  // a machine in four has a sub-assembly under it, the reliability block's tree
  const assets: string[] = [];
  const machines: string[] = [];
  for (let i = 0; i < sizes.assets; i++) {
    const sub = i % 4 === 3 && machines.length > 0;
    const id = editable("asset", start, {
      site_id: site,
      location_id: rng.pick(locations),
      parent_id: sub ? rng.pick(machines) : null,
      name: sub ? `Gearbox ${i + 1}` : `Machine ${i + 1}`,
      code: `L-${String(i + 1).padStart(4, "0")}`,
      kind: sub ? "sub_assembly" : "machine",
      manufacturer: null,
      model: null,
      serial: null,
      status: "operational",
      criticality: rng.pick(["low", "medium", "high"] as const),
    });
    assets.push(id);
    if (!sub) machines.push(id);
  }
  const parts: Array<{ id: string; cost: number }> = [];
  for (let i = 0; i < sizes.parts; i++) {
    const cost = Math.round((1 + rng.next() * 200) * 100) / 100;
    const id = editable("part", start, {
      site_id: site,
      code: `P-${String(i + 1).padStart(5, "0")}`,
      name: `Part ${i + 1}`,
      unit: "pc",
      unit_cost: cost,
      min_qty: rng.int(5),
      bin: null,
    });
    parts.push({ id, cost });
  }

  // ----- the history: work orders oldest first, so numbers follow time -----
  const pmSchedules = Array.from({ length: 20 }, () => ulid(start, rng.next));
  const woTimes = Array.from({ length: sizes.work_orders }, () => between(start, now)).sort(
    (a, b) => a - b,
  );
  const workOrders: Array<{ id: string; created: number; asset: string | null; done: number }> = [];
  let woNumber = 0;
  for (const created of woTimes) {
    const type =
      rng.next() < 0.6
        ? "corrective"
        : rng.next() < 0.7
          ? "preventive"
          : rng.chance(0.5)
            ? "inspection"
            : "other";
    const recent = now - created < 14 * DAY;
    const roll = rng.next();
    const status = recent
      ? roll < 0.3
        ? "open"
        : roll < 0.5
          ? "in_progress"
          : roll < 0.6
            ? "on_hold"
            : roll < 0.8
              ? "done"
              : "closed"
      : roll < 0.02
        ? "open"
        : roll < 0.04
          ? "on_hold"
          : roll < 0.14
            ? "done"
            : "closed";
    const startedAt = between(created, created + 2 * DAY);
    const doneAt = between(startedAt, startedAt + 3 * DAY);
    const closedAt = between(doneAt, doneAt + 2 * DAY);
    const finished = status === "done" || status === "closed";
    const assignee = rng.pick(people);
    const asset = rng.chance(0.92) ? rng.pick(assets) : null;
    const id = editable("work_order", created, {
      site_id: site,
      number: formatNumber(DEFAULT_WO_NUMBER_FORMAT, ++woNumber),
      type,
      title: rng.pick(TITLES),
      description: null,
      status,
      hold_reason: status === "on_hold" ? rng.pick(HOLD) : null,
      priority: rng.pick(PRIORITIES),
      due_at: type === "preventive" || rng.chance(0.5) ? created + (1 + rng.int(10)) * DAY : null,
      assignee_id: assignee,
      helper_ids: rng.chance(0.2) ? [rng.pick(people)] : null,
      source_pm_id: type === "preventive" ? rng.pick(pmSchedules) : null,
      asset_id: asset,
      cause: finished ? "Worn seal" : null,
      action: finished ? "Replaced the seal" : null,
      closed_at: finished ? doneAt : null,
      closed_by: finished ? assignee : null,
      estimate_min: rng.chance(0.3) ? 30 + rng.int(240) : null,
    });
    workOrders.push({ id, created, asset, done: finished ? doneAt : created });
    count(`work_order:${status}`);
    const move = (from: string, to: string, at: number) =>
      row("wo_status_transition", at, assignee, {
        work_order_id: id,
        from_status: from,
        to_status: to,
        reason: null,
      });
    if (status !== "open") move("open", "in_progress", startedAt);
    if (status === "on_hold") move("in_progress", "on_hold", between(startedAt, now));
    if (finished) move("in_progress", "done", doneAt);
    if (status === "closed") move("done", "closed", closedAt);
  }

  // ----- requests, stops, labour, stock, other costs -----
  for (let i = 0; i < sizes.requests; i++) {
    const at = between(start, now);
    const roll = rng.next();
    editable("request", at, {
      site_id: site,
      number: `R-${i + 1}`,
      title: rng.pick(TITLES),
      asset_id: rng.chance(0.85) ? rng.pick(assets) : null,
      priority: rng.pick(PRIORITIES),
      status: roll < 0.1 ? "new" : roll < 0.8 ? "accepted" : roll < 0.9 ? "merged" : "rejected",
      reporter_id: rng.pick(people),
      work_order_id: null,
      triaged_at: roll < 0.1 ? null : at + HOUR,
    });
  }
  for (let i = 0; i < sizes.downtime_events; i++) {
    const startedAt = between(start, now);
    const ongoing = now - startedAt < DAY && rng.chance(0.3);
    editable("downtime_event", startedAt, {
      site_id: site,
      asset_id: rng.pick(assets),
      started_at: startedAt,
      ended_at: ongoing ? null : between(startedAt + MIN, startedAt + 8 * HOUR),
      reason: rng.chance(0.7) ? "breakdown" : rng.pick(["planned", "changeover"] as const),
      note: null,
      reported_by: rng.pick(people),
    });
  }
  for (let i = 0; i < sizes.labor_entries; i++) {
    const wo = rng.pick(workOrders);
    const worked = between(wo.created, wo.done);
    row("labor_entry", worked, rng.pick(people), {
      site_id: site,
      work_order_id: wo.id,
      person_id: rng.pick(people),
      minutes: 15 + rng.int(8) * 15,
      rate_at: rng.chance(0.9) ? 30 + rng.int(30) : null,
      worked_on: worked - (worked % DAY),
      note: null,
    });
  }
  // the opening receipts, then consumption and returns on work orders
  const receipts = Math.min(parts.length, sizes.movements);
  for (let i = 0; i < sizes.movements; i++) {
    const by = rng.pick(people);
    if (i < receipts) {
      const part = parts[i] as { id: string; cost: number };
      row("inventory_movement", start, by, {
        site_id: site,
        part_id: part.id,
        storeroom_id: base.storeroomId,
        delta: 500,
        reason: "receipt",
        work_order_id: null,
        note: null,
        unit_cost_at: part.cost,
      });
      continue;
    }
    const part = rng.pick(parts);
    const wo = rng.pick(workOrders);
    const back = rng.chance(0.08);
    row("inventory_movement", between(wo.created, wo.done), by, {
      site_id: site,
      part_id: part.id,
      storeroom_id: base.storeroomId,
      delta: back ? 1 : -(1 + rng.int(4)),
      reason: back ? "return" : "consumption",
      work_order_id: wo.id,
      note: null,
      unit_cost_at: rng.chance(0.95) ? part.cost : null,
    });
  }
  for (let i = 0; i < sizes.additional_costs; i++) {
    const wo = rng.pick(workOrders);
    row("additional_cost", between(wo.created, wo.done), rng.pick(people), {
      site_id: site,
      work_order_id: wo.id,
      amount: Math.round(rng.next() * 50_000) / 100,
      label: rng.chance(0.5) ? "Contractor" : "Crane hire",
      note: null,
    });
  }
  return { states, counts, people };
}
