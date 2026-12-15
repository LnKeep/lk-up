// The world of the API's property tests (contracts §115.6, §123): a plant of two or three sites,
// people with a random role at each, and records of every resource — deleted, retracted and
// org-wide ones, operators' requests, helpers, orders with lines, and (contracts §123.5) labour
// entries and additional costs with their retracts — built straight into the authority as the
// instance (the world is the fixture; the API is what is tested), plus the oracles that read a
// person's own `bootstrap`. Shared by `api-v1.property.test.ts` and `mcp.property.test.ts`.

import { type Actor, type Role, seesCosts, TABLES } from "@lkup/schema";
import type { EntityState } from "@lkup/sync";
import fc from "fast-check";
import { expect } from "vitest";
import type { ApiResource } from "./api-resources.ts";
import { rec } from "./api-testkit.ts";
import { rawRow } from "./export.ts";
import type { InstanceWrite } from "./runtime.ts";
import { mainSiteId, pairClient, type TestServer } from "./testkit.ts";

export const DAY = 86_400_000;

/** The priorities and types the generated work orders and requests take (a work order is created open). */
const PRIORITIES = ["low", "medium", "high", "critical"] as const;
const WO_TYPES = ["corrective", "preventive", "inspection", "other"] as const;

// ----- the world ---------------------------------------------------------------------------------

export const idx = fc.nat(1000);
export const del = fc.integer({ min: 0, max: 3 }).map((n) => n === 0);
export const roleArb: fc.Arbitrary<Role | null> = fc.constantFrom(
  null,
  "viewer",
  "operator",
  "operator",
  "technician",
  "technician",
  "manager",
  "admin",
);

export type RecSpec =
  | { t: "location" | "asset" | "downtime" | "pm" | "meter"; site: number; del: boolean }
  | { t: "vendor" | "part"; site: number | null; del: boolean }
  | { t: "category"; del: boolean }
  | {
      t: "wo";
      site: number;
      assignee: number;
      helpers: number[];
      del: boolean;
      prio: number;
      status: number;
    }
  | { t: "request"; site: number; reporter: number; del: boolean; prio: number }
  | { t: "reading" | "movement" | "labor" | "cost"; site: number; retracted: boolean }
  | { t: "po"; site: number; lines: number; deletedLines: number; del: boolean };

export const recArb: fc.Arbitrary<RecSpec> = fc.oneof(
  fc.record({
    t: fc.constantFrom("location", "asset", "downtime", "pm", "meter") as fc.Arbitrary<
      "location" | "asset" | "downtime" | "pm" | "meter"
    >,
    site: idx,
    del,
  }),
  fc.record({
    t: fc.constantFrom("vendor", "part") as fc.Arbitrary<"vendor" | "part">,
    site: fc.option(idx, { nil: null }),
    del,
  }),
  fc.record({ t: fc.constant("category" as const), del }),
  fc.record({
    t: fc.constant("wo" as const),
    site: idx,
    assignee: idx,
    helpers: fc.array(idx, { maxLength: 2 }),
    del,
    prio: idx,
    status: idx,
  }),
  fc.record({ t: fc.constant("request" as const), site: idx, reporter: idx, del, prio: idx }),
  fc.record({
    t: fc.constantFrom("reading", "movement", "labor", "cost") as fc.Arbitrary<
      "reading" | "movement" | "labor" | "cost"
    >,
    site: idx,
    retracted: fc.boolean(),
  }),
  fc.record({
    t: fc.constant("po" as const),
    site: idx,
    lines: fc.integer({ min: 0, max: 3 }),
    deletedLines: fc.integer({ min: 0, max: 2 }),
    del,
  }),
);

export type WriteSpec =
  | { t: "update" | "delete" | "line" | "lineDelete" | "retract"; pick: number }
  | { t: "wo"; site: number; assignee: number }
  | { t: "request"; site: number; reporter: number }
  | { t: "reading"; pick: number };

export const writeArb: fc.Arbitrary<WriteSpec> = fc.oneof(
  fc.record({
    t: fc.constantFrom("update", "delete", "line", "lineDelete", "retract") as fc.Arbitrary<
      "update" | "delete" | "line" | "lineDelete" | "retract"
    >,
    pick: idx,
  }),
  fc.record({ t: fc.constant("wo" as const), site: idx, assignee: idx }),
  fc.record({ t: fc.constant("request" as const), site: idx, reporter: idx }),
  fc.record({ t: fc.constant("reading" as const), pick: idx }),
);

/** One draw of a filtered, searched, ordered list: which column, which values, which text. */
export const drawArb = fc.record({
  pick: idx,
  pick2: idx,
  /** 1 = a column filter, 2 = `q`, 3 = both. */
  mode: fc.integer({ min: 1, max: 3 }),
  desc: fc.boolean(),
  start: idx,
  len: fc.integer({ min: 1, max: 5 }),
  upper: fc.boolean(),
  second: fc.boolean(),
});
export type Draw = typeof drawArb extends fc.Arbitrary<infer T> ? T : never;

/** A draw made concrete for one resource: the query it sends and the independent filter it must equal. */
export interface Drawn {
  filters: Record<string, string[]>;
  q: string | null;
  desc: boolean;
  /** The contract's filter on a record as the API gives it: «any of» per column, `q` case-insensitive. */
  pred: (record: Json) => boolean;
}

/**
 * The filters and the text of a draw, taken from the STATES of the entity — all of them, the ones
 * the person cannot read included, so a `q` or a filter value that only an unreadable row holds is
 * tried. The predicate is written from the contract alone (a column equals one of the values as a
 * string, null never; some search column contains the text, both lower-cased).
 */
export function drawFor(res: ApiResource, states: readonly EntityState[], d: Draw): Drawn {
  const columns = res.filters ?? [];
  const search = res.search ?? [];
  const filters: Record<string, string[]> = {};
  let q: string | null = null;
  if ((d.mode & 1) !== 0 && columns.length > 0) {
    const column = columns[d.pick % columns.length] as string;
    const values = [
      ...new Set(
        states
          .map((st) => st.fields[column])
          .filter((v) => v != null)
          .map(String),
      ),
    ].sort();
    const first = pickOf(values, d.pick2);
    if (first !== undefined) {
      const chosen = [first];
      const other = d.second ? pickOf(values, d.pick2 + 1) : undefined;
      if (other !== undefined && other !== first) chosen.push(other);
      filters[column] = chosen;
    }
  }
  if ((d.mode & 2) !== 0 && search.length > 0) {
    const texts = states.flatMap((st) =>
      search.flatMap((c) => {
        const v = st.fields[c];
        return typeof v === "string" && v !== "" ? [v] : [];
      }),
    );
    const text = pickOf(texts, d.start);
    if (text !== undefined) {
      const piece = text.slice(d.start % text.length, (d.start % text.length) + d.len).trim();
      if (piece !== "") q = d.upper ? piece.toUpperCase() : piece.toLowerCase();
    }
  }
  const pred = (r: Json): boolean => {
    for (const [column, values] of Object.entries(filters)) {
      const v = r[column];
      if (v === null || v === undefined || !values.includes(String(v))) return false;
    }
    if (q === null) return true;
    const needle = q.toLowerCase();
    return search.some((c) => {
      const v = r[c];
      return typeof v === "string" && v.toLowerCase().includes(needle);
    });
  };
  return { filters, q, desc: d.desc, pred };
}

/** The query parameters of a drawn list (filters comma-joined; `order=desc` when descending). */
export function paramsOf(drawn: Drawn): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [column, values] of Object.entries(drawn.filters)) params[column] = values.join(",");
  if (drawn.q !== null) params.q = drawn.q;
  if (drawn.desc) params.order = "desc";
  return params;
}

export const specArb = fc.record({
  siteCount: fc.integer({ min: 2, max: 3 }),
  people: fc.array(fc.tuple(roleArb, roleArb, roleArb), { minLength: 3, maxLength: 5 }),
  recs: fc.array(recArb, { minLength: 8, maxLength: 28 }),
  checks: fc.array(idx, { minLength: 1, maxLength: 2 }),
  limit: fc.integer({ min: 1, max: 7 }),
  writes: fc.array(writeArb, { minLength: 2, maxLength: 9 }),
  // contracts §123.5: filters, `q` and `order`, drawn from the rows (the unreadable ones too)
  draws: fc.array(drawArb, { minLength: 2, maxLength: 4 }),
});
export type Spec = typeof specArb extends fc.Arbitrary<infer T> ? T : never;

export interface Built {
  sites: string[];
  /** The people in order, with their role at each site (null = none). */
  people: Array<{ id: string; roles: Array<Role | null> }>;
  /** Per site: baseline records the others point at. */
  base: Array<{
    asset: string;
    part: string;
    vendor: string;
    meter: string;
    room: string;
    /** A work order of the site the cost rows hang on. */
    wo: string;
  }>;
  /** Editable records the writes phase may update or delete: [entity, id, field]. */
  editable: Array<[string, string, string]>;
  movements: string[];
  readings: Array<{ id: string; site: string; meter: string }>;
  /** Labour entries and additional costs (append-only, money), by site. */
  costs: Array<{ id: string; entity: "labor_entry" | "additional_cost"; site: string }>;
  pos: Array<{ id: string; site: string; room: string; lines: string[] }>;
  next: number;
}

/** Who has a role at a site (the pickers of an assignee, a reporter, a helper). */
export function members(b: Built, site: number): string[] {
  return b.people.filter((p) => p.roles[site] != null).map((p) => p.id);
}

export const pickOf = <T>(list: readonly T[], i: number): T | undefined =>
  list.length === 0 ? undefined : list[i % list.length];

export async function push(s: TestServer, writes: InstanceWrite[]): Promise<void> {
  const res = await s.runtime.instanceOps(writes);
  expect(res.rejected, "the generated world was refused").toEqual([]);
  s.clock.advance(1);
}

export async function build(s: TestServer, spec: Spec): Promise<Built> {
  const now = () => s.clock.now();
  const sites = [mainSiteId(s)];
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  for (let k = 1; k < spec.siteCount; k++) {
    const site = rec(
      "site",
      { org_id: org, name: `Plant ${k}`, timezone: "UTC", locale: "en-US", currency: "USD" },
      now(),
    );
    await push(s, [site]);
    sites.push(site.entity_id);
  }
  // people: the first site they have a role at via createPerson, the rest as memberships
  const people: Built["people"] = [];
  for (const [i, all] of spec.people.entries()) {
    const roles = all.slice(0, spec.siteCount);
    const first = roles.findIndex((r) => r !== null);
    let id: string;
    if (first < 0) {
      const p = rec("person", { name: `Nobody ${i}` }, now());
      await push(s, [p]);
      id = p.entity_id;
    } else {
      const made = await s.runtime.createPerson({
        name: `Person ${i}`,
        role: roles[first] as Role,
        site_id: sites[first],
      });
      if ("ok" in made) throw new Error(made.error);
      id = made.person_id;
      for (const [k, role] of roles.entries()) {
        if (k === first || role === null) continue;
        await push(s, [rec("membership", { person_id: id, site_id: sites[k], role }, now())]);
      }
    }
    people.push({ id, roles });
    s.clock.advance(1);
  }
  await s.runtime.storerooms.runNow();
  await s.runtime.storerooms.settled();
  const b: Built = {
    sites,
    people,
    base: [],
    editable: [],
    movements: [],
    readings: [],
    costs: [],
    pos: [],
    next: 0,
  };
  // baselines per site
  for (const [k, site] of sites.entries()) {
    const asset = rec("asset", { site_id: site, name: `Asset ${k}` }, now());
    const part = rec("part", { site_id: site, name: `Part ${k}` }, now());
    const vendor = rec("vendor", { site_id: site, name: `Vendor ${k}` }, now());
    const meter = rec(
      "meter",
      { site_id: site, asset_id: asset.entity_id, name: `Meter ${k}`, unit: "h" },
      now(),
    );
    const baseWo = rec("work_order", { site_id: site, title: `Baseline ${k}` }, now());
    await push(s, [asset, part, vendor, baseWo]);
    await push(s, [meter]);
    const room =
      [...s.runtime.authority.store.scan("storeroom")].find((r) => r.fields.site_id === site)
        ?.entity_id ?? "";
    b.base.push({
      asset: asset.entity_id,
      part: part.entity_id,
      vendor: vendor.entity_id,
      meter: meter.entity_id,
      room,
      wo: baseWo.entity_id,
    });
  }
  const site = (i: number): number => i % sites.length;
  // mixed case, so a `q` that ignores case has something to ignore
  const name = (): string => (b.next % 3 === 0 ? `N${b.next++}` : `n${b.next++}`);
  for (const r of spec.recs) {
    const at = now();
    const writes: InstanceWrite[] = [];
    const remember = (entity: string, w: InstanceWrite, field: string, deleted: boolean) => {
      writes.push(w);
      if (deleted) writes.push(rec(entity, {}, at + 1, "delete", w.entity_id));
      b.editable.push([entity, w.entity_id, field]);
    };
    switch (r.t) {
      case "location": {
        const k = site(r.site);
        remember(
          "location",
          rec("location", { site_id: sites[k], name: name() }, at),
          "name",
          r.del,
        );
        break;
      }
      case "asset": {
        const k = site(r.site);
        remember("asset", rec("asset", { site_id: sites[k], name: name() }, at), "name", r.del);
        break;
      }
      case "downtime": {
        const k = site(r.site);
        const w = rec(
          "downtime_event",
          { site_id: sites[k], asset_id: b.base[k]?.asset, started_at: at },
          at,
        );
        remember("downtime_event", w, "note", r.del);
        break;
      }
      case "pm": {
        const k = site(r.site);
        const w = rec(
          "pm_schedule",
          {
            site_id: sites[k],
            title: name(),
            interval_count: 1,
            interval_unit: "week",
            start_at: at + 60 * DAY,
          },
          at,
        );
        remember("pm_schedule", w, "title", r.del);
        break;
      }
      case "meter": {
        const k = site(r.site);
        const w = rec(
          "meter",
          { site_id: sites[k], asset_id: b.base[k]?.asset, name: name(), unit: "h" },
          at,
        );
        remember("meter", w, "name", r.del);
        break;
      }
      case "vendor":
      case "part": {
        const k = r.site === null ? null : site(r.site);
        const w = rec(r.t, { site_id: k === null ? null : sites[k], name: name() }, at);
        remember(r.t, w, "name", r.del);
        break;
      }
      case "category":
        remember(
          "category",
          rec("category", { name: name(), applies_to: "work_order" }, at),
          "name",
          r.del,
        );
        break;
      case "wo": {
        const k = site(r.site);
        const cands = members(b, k);
        const assignee =
          r.assignee % (cands.length + 1) === 0 ? undefined : pickOf(cands, r.assignee);
        const helpers = [...new Set(r.helpers.map((h) => pickOf(cands, h)))].filter(
          (h): h is string => h !== undefined && h !== assignee,
        );
        const w = rec(
          "work_order",
          {
            site_id: sites[k],
            title: name(),
            priority: PRIORITIES[r.prio % PRIORITIES.length],
            type: WO_TYPES[r.status % WO_TYPES.length],
            ...(assignee ? { assignee_id: assignee } : {}),
            ...(helpers.length > 0 ? { helper_ids: helpers } : {}),
          },
          at,
        );
        remember("work_order", w, "title", r.del);
        break;
      }
      case "request": {
        const k = site(r.site);
        const cands = members(b, k);
        const reporter =
          r.reporter % (cands.length + 1) === 0 ? undefined : pickOf(cands, r.reporter);
        const w = rec(
          "request",
          {
            site_id: sites[k],
            title: name(),
            priority: PRIORITIES[r.prio % PRIORITIES.length],
            ...(reporter ? { reporter_id: reporter } : {}),
          },
          at,
        );
        remember("request", w, "title", r.del);
        break;
      }
      case "movement": {
        const k = site(r.site);
        const base = b.base[k];
        const w = rec(
          "inventory_movement",
          {
            site_id: sites[k],
            part_id: base?.part,
            storeroom_id: base?.room,
            delta: 5,
            reason: "receipt",
            by: b.people[0]?.id,
          },
          at,
          "append",
        );
        writes.push(w);
        b.movements.push(w.entity_id);
        if (r.retracted) writes.push(retractMovement(b, k, w.entity_id, at + 1));
        break;
      }
      case "labor":
      case "cost": {
        const k = site(r.site);
        const base = b.base[k];
        const costRow = (retracts?: string): InstanceWrite => {
          const common = { site_id: sites[k], work_order_id: base?.wo, by: b.people[0]?.id };
          return r.t === "labor"
            ? rec(
                "labor_entry",
                {
                  ...common,
                  person_id: b.people[0]?.id,
                  minutes: 30 + b.next,
                  rate_at: 20,
                  worked_on: at,
                  ...(retracts ? { retracts } : {}),
                },
                retracts ? at + 1 : at,
                retracts ? "retract" : "append",
              )
            : rec(
                "additional_cost",
                {
                  ...common,
                  amount: 10 + b.next,
                  label: `Crane ${name()}`,
                  ...(retracts ? { retracts } : {}),
                },
                retracts ? at + 1 : at,
                retracts ? "retract" : "append",
              );
        };
        const w = costRow();
        writes.push(w);
        b.costs.push({
          id: w.entity_id,
          entity: r.t === "labor" ? "labor_entry" : "additional_cost",
          site: sites[k] as string,
        });
        if (r.retracted) writes.push(costRow(w.entity_id));
        break;
      }
      case "reading": {
        const k = site(r.site);
        const base = b.base[k];
        const w = rec(
          "meter_reading",
          {
            site_id: sites[k],
            meter_id: base?.meter,
            value: 10 + b.next,
            read_at: at,
            by: b.people[0]?.id,
          },
          at,
          "append",
        );
        b.next += 1;
        writes.push(w);
        b.readings.push({
          id: w.entity_id,
          site: sites[k] as string,
          meter: base?.meter as string,
        });
        if (r.retracted) writes.push(retractReading(b, k, w, at + 1));
        break;
      }
      case "po": {
        const k = site(r.site);
        const base = b.base[k];
        const po = rec("purchase_order", { site_id: sites[k], vendor_id: base?.vendor }, at);
        writes.push(po);
        const lines: string[] = [];
        for (let j = 0; j < r.lines; j++) {
          const part = rec("part", { site_id: sites[k], name: name() }, at);
          const line = rec(
            "purchase_order_line",
            {
              site_id: sites[k],
              purchase_order_id: po.entity_id,
              part_id: part.entity_id,
              storeroom_id: base?.room,
              qty: 1 + j,
            },
            at,
          );
          writes.push(part, line);
          lines.push(line.entity_id);
        }
        // the parts first, then the order and its lines, then the deletions
        writes.sort((x, y) => Number(y.entity === "part") - Number(x.entity === "part"));
        for (const id of lines.slice(0, r.deletedLines)) {
          writes.push(rec("purchase_order_line", {}, at + 1, "delete", id));
        }
        if (r.del) writes.push(rec("purchase_order", {}, at + 2, "delete", po.entity_id));
        b.pos.push({
          id: po.entity_id,
          site: sites[k] as string,
          room: base?.room as string,
          lines,
        });
        break;
      }
    }
    await push(s, writes);
  }
  return b;
}

export function retractMovement(b: Built, k: number, target: string, at: number): InstanceWrite {
  const base = b.base[k];
  return rec(
    "inventory_movement",
    {
      site_id: b.sites[k],
      part_id: base?.part,
      storeroom_id: base?.room,
      delta: -5,
      reason: "adjustment",
      by: b.people[0]?.id,
      retracts: target,
    },
    at,
    "retract",
  );
}

export function retractReading(
  b: Built,
  k: number,
  reading: InstanceWrite,
  at: number,
): InstanceWrite {
  return rec(
    "meter_reading",
    {
      site_id: b.sites[k],
      meter_id: b.base[k]?.meter,
      value: reading.payload.value,
      read_at: reading.payload.read_at,
      by: b.people[0]?.id,
      retracts: reading.entity_id,
    },
    at,
    "retract",
  );
}

// ----- the oracles -------------------------------------------------------------------------------

export type Json = Record<string, unknown>;
export const byId = (a: Json, b: Json): number => ((a.id as string) < (b.id as string) ? -1 : 1);
export const isDeleted = (r: Json): boolean => r.deleted_at != null;
export const ids = (rows: Json[]): string[] => rows.map((r) => r.id as string);

/** What a bootstrap holds of one resource, as the API should give it. */
export function expectedRecords(
  boot: EntityState[],
  res: ApiResource,
  opts: { includeDeleted: boolean; siteId?: string; actor?: Actor },
): Json[] {
  const of = (entity: string): EntityState[] => boot.filter((s) => s.entity === entity);
  const lines = res.lines ? of(res.lines.entity) : [];
  const column = TABLES[res.entity].siteColumn;
  return (
    of(res.entity)
      .map((s) => rawRow(s) as Json)
      // contracts §123.5: the cost resources are money all through — the sites where the person sees costs
      .filter(
        (r) =>
          !res.money || (opts.actor !== undefined && seesCosts(opts.actor, r.site_id as string)),
      )
      .filter((r) => opts.includeDeleted || !isDeleted(r))
      .filter((r) => {
        if (opts.siteId === undefined) return true;
        const v = column === "id" ? r.id : column ? r[column] : undefined;
        return v === opts.siteId || (res.orgWide === true && v == null);
      })
      .map((r) => {
        if (!res.lines) return r;
        const mine = lines
          .map((l) => rawRow(l) as Json)
          .filter((l) => l[res.lines?.parent as string] === r.id)
          .filter((l) => opts.includeDeleted || !isDeleted(l))
          .sort(byId);
        return { ...r, lines: mine };
      })
      .sort(byId)
  );
}

export async function bootstrapOf(s: TestServer, personId: string): Promise<EntityState[]> {
  const invite = await s.runtime.createInvite(personId, 3_600_000);
  const phone = await pairClient(s, invite.code);
  const res = await phone.fetch("/sync/bootstrap");
  expect(res.status).toBe(200);
  return ((await res.json()) as { states: EntityState[] }).states;
}

export async function settle(s: TestServer): Promise<void> {
  await s.runtime.pm.settled();
  await s.runtime.outOfLimits.idle();
  await s.runtime.approvals.idle();
  await s.runtime.stockAlerts.idle();
  await s.runtime.purchasing.idle();
  await s.runtime.storerooms.settled();
}
