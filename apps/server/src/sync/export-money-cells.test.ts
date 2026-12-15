// Money cells of the mixed export files, per site (contracts §126.1, track TLS4; §40, §118.5, §122.13 and
// its review M1). `work-orders` (labor_cost … total_cost), `assets` (purchase_cost), `parts` (unit_cost),
// `movements` (unit_cost_at), `vendor-parts` (unit_price) and `stock-counts` (difference_value) keep every
// site of the caller, but a money cell of a row whose site the caller does not see money at
// (`seesCosts(actor, site)`; an org-wide row: no site at all with the right) is EMPTY — the row and its
// other cells stay. CSV, xlsx and JSON all follow. This file proves it per file for the manager at A who
// is an operator at B, by a property over random memberships, and by a schema-driven test that fails when
// a dataset gains a column that looks like money and is neither in the money table nor in the «not
// money» list.

import { type Actor, columnsOf, ROLES, type Role, roleAt, ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import fc from "fast-check";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDataset,
  CSV_COLUMNS,
  DATASET_ENTITY,
  EXPORT_DATASETS,
  EXPORT_MONEY,
  EXPORT_NOT_MONEY,
  type ExportDataset,
  ExportView,
  moneyAtOf,
} from "./export.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import type { InstanceWrite } from "./runtime.ts";
import { storeroomIdOf } from "./storerooms.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const T0 = Date.UTC(2026, 9, 2, 17, 0, 0);
/** The files with a money column among others. */
const MIXED = [
  "work-orders",
  "assets",
  "parts",
  "movements",
  "vendor-parts",
  "stock-counts",
] as const satisfies readonly ExportDataset[];
/** The files whose every row is a cost: already cut to the money sites by the route, masked here too. */
const COST_FILES = ["labor", "costs", "costs-by-gl"] as const satisfies readonly ExportDataset[];
const WITH_MONEY = [...MIXED, ...COST_FILES] as const;

// ----- the table and the schema-driven guard -----

/** The columns of a header that look like money and are listed nowhere. */
function unclassified(
  header: readonly string[],
  money: readonly string[],
  notMoney: readonly string[],
): string[] {
  return header.filter(
    (name) =>
      /cost|price|amount|rate|value/.test(name) &&
      !money.includes(name) &&
      !notMoney.includes(name),
  );
}

describe("the money table of the export (contracts §126.1)", () => {
  it("names the money columns of exactly the files with money, every one a CSV column", () => {
    const withMoney = EXPORT_DATASETS.filter((d) => EXPORT_MONEY[d].columns.length > 0);
    expect([...withMoney].sort()).toEqual([...WITH_MONEY].sort());
    for (const dataset of EXPORT_DATASETS) {
      for (const column of EXPORT_MONEY[dataset].columns) {
        expect(CSV_COLUMNS[dataset], `${dataset}.${column}`).toContain(column);
      }
    }
    expect(EXPORT_MONEY["work-orders"].columns).toEqual([
      "labor_cost",
      "parts_cost",
      "other_cost",
      "total_cost",
    ]);
    expect(EXPORT_MONEY.assets.columns).toEqual(["purchase_cost"]);
    expect(EXPORT_MONEY.parts.columns).toEqual(["unit_cost"]);
    expect(EXPORT_MONEY.movements.columns).toEqual(["unit_cost_at"]);
    expect(EXPORT_MONEY["vendor-parts"].columns).toEqual(["unit_price"]);
    expect(EXPORT_MONEY["stock-counts"].columns).toEqual(["difference_value"]);
  });

  it("is driven by MONEY_FIELDS where a column is a stored field", () => {
    const fieldsOf = (d: ExportDataset): readonly string[] => EXPORT_MONEY[d].fields;
    expect(fieldsOf("assets")).toEqual(["purchase_cost"]);
    expect(fieldsOf("parts")).toEqual(["unit_cost"]);
    expect(fieldsOf("movements")).toEqual(["unit_cost_at"]);
    expect(fieldsOf("vendor-parts")).toEqual(["unit_price"]);
    expect(fieldsOf("labor")).toEqual(["rate_at"]);
    expect(fieldsOf("costs")).toEqual(["amount"]);
    // the totals of a work order and of a count are computed: no stored field to take from a row
    expect(fieldsOf("work-orders")).toEqual([]);
    expect(fieldsOf("stock-counts")).toEqual([]);
    // costs-by-gl builds its JSON rows itself: its `amount` is the row's own key
    expect(fieldsOf("costs-by-gl")).toEqual(["amount"]);
    // every stored field is also a column of the file
    for (const dataset of EXPORT_DATASETS) {
      for (const field of fieldsOf(dataset)) {
        expect(EXPORT_MONEY[dataset].columns, `${dataset}.${field}`).toContain(field);
      }
    }
  });

  it("fails for a dataset that gains a column that looks like money and is in neither list", () => {
    // the guard itself: a new column is caught, a listed one is not
    expect(unclassified(["code", "markup_price"], [], [])).toEqual(["markup_price"]);
    expect(unclassified(["code", "markup_price"], ["markup_price"], [])).toEqual([]);
    expect(unclassified(["code", "last_value"], [], ["last_value"])).toEqual([]);
    for (const name of ["x_cost", "price_x", "amount", "pay_rate", "value"]) {
      expect(unclassified([name], [], []), name).toEqual([name]);
    }
  });

  it("every CSV column that looks like money (*cost*, *price*, *amount*, *rate*, *value*) is listed", () => {
    const missing: string[] = [];
    for (const dataset of EXPORT_DATASETS) {
      for (const name of unclassified(
        CSV_COLUMNS[dataset],
        EXPORT_MONEY[dataset].columns,
        EXPORT_NOT_MONEY[dataset] ?? [],
      )) {
        missing.push(`${dataset}.${name}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("every stored column of a dataset's entity that looks like money is a money field or listed as not money (JSON)", () => {
    const missing: string[] = [];
    for (const dataset of EXPORT_DATASETS) {
      if (dataset === "costs-by-gl") continue;
      const entity = DATASET_ENTITY[dataset];
      const names = columnsOf(entity).map((c) => c.name);
      for (const name of unclassified(
        names,
        EXPORT_MONEY[dataset].fields,
        EXPORT_NOT_MONEY[dataset] ?? [],
      )) {
        missing.push(`${dataset} (${entity}).${name}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("the «not money» list names only columns that exist", () => {
    for (const [dataset, names] of Object.entries(EXPORT_NOT_MONEY)) {
      for (const name of names ?? []) {
        expect(CSV_COLUMNS[dataset as ExportDataset], `${dataset}.${name}`).toContain(name);
      }
    }
  });
});

// ----- buildDataset over a view of three sites and an org-wide row -----

const SITES = ["siteA", "siteB", "siteC"] as const;
const state = (entity: string, id: string, fields: Record<string, unknown>) =>
  ({ cls: "editable", entity, entity_id: id, fields, _clocks: {} }) as const;
const row = (entity: string, id: string, fields: Record<string, unknown>) =>
  ({
    cls: "row",
    entity,
    entity_id: id,
    op_id: id,
    hlc: "0",
    actor_id: "x",
    fields,
    retracted_by: null,
  }) as const;

/**
 * One of everything at each site, and an org-wide part and offer: every file that has money has a row
 * with each of its money cells filled at every site. `siteOf` maps the `id` cell of a row to its site
 * (null: org-wide).
 */
function fixture() {
  const siteOf = new Map<string, string | null>();
  const states = [];
  SITES.forEach((site, i) => {
    const n = i + 1;
    const mine = (id: string) => {
      siteOf.set(id, site);
      return id;
    };
    states.push(
      state("site", site, { name: `Plant ${site}`, timezone: "UTC", currency: "USD" }),
      state("asset", mine(`asset-${site}`), {
        site_id: site,
        code: `AS-${n}`,
        name: "Press",
        purchase_cost: 1000.5 + n,
      }),
      state("work_order", mine(`wo-${site}`), {
        site_id: site,
        number: `WO-${n}`,
        title: "T",
        status: "open",
        created_at: T0,
      }),
      row("labor_entry", mine(`labor-${site}`), {
        site_id: site,
        work_order_id: `wo-${site}`,
        person_id: "p1",
        minutes: 60,
        rate_at: 10 * n,
        worked_on: T0,
        at: T0,
      }),
      row("additional_cost", mine(`cost-${site}`), {
        site_id: site,
        work_order_id: `wo-${site}`,
        amount: 100 * n,
        label: "Crane",
        at: T0,
      }),
      row("inventory_movement", mine(`use-${site}`), {
        site_id: site,
        part_id: `part-${site}`,
        storeroom_id: "room1",
        delta: -2,
        reason: "consumption",
        unit_cost_at: 3.25 * n,
        work_order_id: `wo-${site}`,
        at: T0,
      }),
      row("inventory_movement", mine(`move-${site}`), {
        site_id: site,
        part_id: `part-${site}`,
        storeroom_id: "room1",
        delta: 5,
        reason: "receipt",
        unit_cost_at: 5 * n,
        at: T0,
      }),
      row("inventory_movement", mine(`count-${site}`), {
        site_id: site,
        part_id: `part-${site}`,
        storeroom_id: "room1",
        delta: 3,
        reason: "count",
        count_id: `sc-${site}`,
        unit_cost_at: 7.5 * n,
        at: T0,
      }),
      state("part", mine(`part-${site}`), {
        site_id: site,
        code: `P-${n}`,
        name: "Bearing",
        unit: "pc",
        unit_cost: 11.1111 * n,
      }),
      state("vendor_part", mine(`vp-${site}`), {
        site_id: site,
        part_id: `part-${site}`,
        vendor_id: "v1",
        unit_price: 4.4444 * n,
      }),
      state("stock_count", mine(`sc-${site}`), {
        site_id: site,
        storeroom_id: "room1",
        status: "closed",
        created_at: T0,
        closed_at: T0,
      }),
    );
  });
  siteOf.set("part-org", null);
  siteOf.set("vp-org", null);
  states.push(
    state("part", "part-org", {
      site_id: null,
      code: "P-0",
      name: "Seal",
      unit: "pc",
      unit_cost: 9.99,
    }),
    state("vendor_part", "vp-org", {
      site_id: null,
      part_id: "part-org",
      vendor_id: "v1",
      unit_price: 2.5,
    }),
  );
  return { view: new ExportView(states), siteOf };
}

const FIXTURE = fixture();
const filtersFor = (moneyAt: (site: unknown) => boolean) => ({
  siteIds: [...SITES],
  from: null,
  to: null,
  deleted: false,
  moneyAt,
});
/** What a person who sees money everywhere gets: the unmasked file. */
const unmasked = (dataset: ExportDataset) =>
  buildDataset(
    FIXTURE.view,
    dataset,
    filtersFor(() => true),
    T0,
  );

/** The oracle, by `roleAt` and not by `seesCosts`: a role that reads like a technician at the site. */
const seesAt = (actor: Actor, site: string): boolean => {
  const role = roleAt(actor, site);
  return role !== null && role !== "operator";
};
const mayShow = (actor: Actor, site: string | null | undefined): boolean =>
  site == null ? actor.site_ids.some((s) => seesAt(actor, s)) : seesAt(actor, site);

/** Compares a masked build with the unmasked one, row by row: only the money of hidden rows differs. */
function expectMasked(dataset: ExportDataset, actor: Actor, label: string): void {
  const plain = unmasked(dataset);
  const masked = buildDataset(FIXTURE.view, dataset, filtersFor(moneyAtOf(actor)), T0);
  const idAt = plain.header.indexOf("id");
  const money = EXPORT_MONEY[dataset];
  expect(masked.header, label).toEqual(plain.header);
  expect(masked.records.length, label).toBe(plain.records.length);
  expect(masked.rows.length, label).toBe(plain.rows.length);
  const moneyAt = money.columns.map((c) => plain.header.indexOf(c));
  plain.records.forEach((record, i) => {
    const got = masked.records[i] ?? [];
    const id = record[idAt] ?? "";
    expect(siteOfKnown(id), `${label} ${dataset} ${id}: the fixture knows its site`).toBe(true);
    const hidden = !mayShow(actor, FIXTURE.siteOf.get(id));
    got.forEach((cell, c) => {
      const isMoney = moneyAt.includes(c);
      const want = isMoney && hidden ? "" : (record[c] ?? "");
      expect(cell, `${label} ${dataset} ${id} column ${plain.header[c]}`).toBe(want);
    });
    // the unmasked file really has money in this row, or the test proves nothing
    for (const c of moneyAt) {
      expect(record[c], `${dataset} ${id} ${plain.header[c]} has a value in the fixture`).not.toBe(
        "",
      );
    }
    // JSON: the same rows, the stored money fields dropped from the hidden ones
    const wantRow: Record<string, unknown> = { ...(plain.rows[i] ?? {}) };
    if (hidden) for (const f of money.fields) delete wantRow[f];
    expect(masked.rows[i], `${label} ${dataset} ${id} json`).toEqual(wantRow);
  });
}
function siteOfKnown(id: string): boolean {
  return FIXTURE.siteOf.has(id);
}

describe("buildDataset hides the money of the sites without the right (contracts §126.1)", () => {
  const managerAtAOperatorAtB: Actor = {
    person_id: "me",
    role: "manager",
    site_ids: ["siteA", "siteB"],
    site_roles: { siteA: "manager", siteB: "operator" },
  };

  for (const dataset of WITH_MONEY) {
    it(`${dataset}: the manager at A who is an operator at B keeps A's money and loses B's; C is not theirs`, () => {
      expectMasked(dataset, managerAtAOperatorAtB, "manager A / operator B");
      const masked = buildDataset(
        FIXTURE.view,
        dataset,
        filtersFor(moneyAtOf(managerAtAOperatorAtB)),
        T0,
      );
      const plain = unmasked(dataset);
      const idAt = plain.header.indexOf("id");
      const cols = EXPORT_MONEY[dataset].columns.map((c) => plain.header.indexOf(c));
      const cell = (table: typeof masked, site: string) => {
        const i = table.records.findIndex((r) => FIXTURE.siteOf.get(r[idAt] ?? "") === site);
        expect(i, `${dataset} has a row at ${site}`).toBeGreaterThanOrEqual(0);
        return cols.map((c) => table.records[i]?.[c] ?? "?");
      };
      expect(cell(masked, "siteA")).toEqual(cell(plain, "siteA"));
      expect(cell(masked, "siteA").every((v) => v !== "")).toBe(true);
      expect(cell(masked, "siteB").every((v) => v === "")).toBe(true);
      expect(cell(masked, "siteC").every((v) => v === "")).toBe(true);
    });
  }

  it("an org-wide row shows money when the caller sees money at any site, and hides it when at none", () => {
    const onlyOperator: Actor = {
      person_id: "me",
      role: "operator",
      site_ids: ["siteA", "siteB"],
      site_roles: { siteA: "operator", siteB: "operator" },
    };
    for (const dataset of ["parts", "vendor-parts"] as const) {
      const org = (actor: Actor) => {
        const t = buildDataset(FIXTURE.view, dataset, filtersFor(moneyAtOf(actor)), T0);
        const idAt = t.header.indexOf("id");
        const col = t.header.indexOf(EXPORT_MONEY[dataset].columns[0] ?? "");
        const i = t.records.findIndex((r) => FIXTURE.siteOf.get(r[idAt] ?? "") === null);
        return t.records[i]?.[col];
      };
      expect(org(managerAtAOperatorAtB), dataset).not.toBe("");
      expect(org(onlyOperator), dataset).toBe("");
    }
  });

  it("an actor without sites sees no money at all", () => {
    const nobody: Actor = { person_id: "me", role: "viewer", site_ids: [], site_roles: {} };
    for (const dataset of WITH_MONEY) expectMasked(dataset, nobody, "no sites");
  });

  it("a person who sees money everywhere gets the unmasked file, cell for cell", () => {
    const everywhere: Actor = {
      person_id: "me",
      role: "admin",
      site_ids: [...SITES],
      site_roles: {},
    };
    for (const dataset of EXPORT_DATASETS) {
      expect(
        buildDataset(FIXTURE.view, dataset, filtersFor(moneyAtOf(everywhere)), T0),
        dataset,
      ).toEqual(unmasked(dataset));
    }
  });

  it("the datasets with no money are never touched, whoever asks", () => {
    const operator: Actor = {
      person_id: "me",
      role: "operator",
      site_ids: ["siteA"],
      site_roles: {},
    };
    for (const dataset of EXPORT_DATASETS.filter((d) => EXPORT_MONEY[d].columns.length === 0)) {
      expect(
        buildDataset(FIXTURE.view, dataset, filtersFor(moneyAtOf(operator)), T0),
        dataset,
      ).toEqual(unmasked(dataset));
    }
  });

  const actorArb: fc.Arbitrary<Actor> = fc
    .record({
      memberships: fc.array(
        fc.record({ site: fc.constantFrom(...SITES), role: fc.constantFrom<Role>(...ROLES) }),
        { maxLength: 6 },
      ),
      lone: fc.constantFrom<Role>(...ROLES),
    })
    .map(({ memberships, lone }): Actor => {
      // one membership per site: the first drawn for it wins
      const byRole = new Map<string, Role>();
      for (const m of memberships) if (!byRole.has(m.site)) byRole.set(m.site, m.role);
      const site_ids = [...byRole.keys()];
      const highest = site_ids.reduce<Role>(
        (top, s) => {
          const r = byRole.get(s) ?? "viewer";
          return ROLES.indexOf(r) > ROLES.indexOf(top) ? r : top;
        },
        site_ids.length === 0 ? lone : "viewer",
      );
      return {
        person_id: "me",
        role: highest,
        site_ids,
        site_roles: Object.fromEntries(byRole),
      };
    });

  it("property: no money cell of a site without the right is ever non-empty, every other cell is unchanged (several sites, mixed roles, none)", () => {
    fc.assert(
      fc.property(actorArb, (actor) => {
        for (const dataset of WITH_MONEY) expectMasked(dataset, actor, JSON.stringify(actor));
      }),
      { numRuns: 200 },
    );
  });
});

// ----- the review's scenario, over HTTP, for each file -----

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

const create = (entity: string, payload: Record<string, unknown>, at: number): InstanceWrite => ({
  entity,
  entity_id: ulid(at),
  kind: "create",
  payload: { created_at: at, updated_at: at, ...payload },
});
const append = (entity: string, payload: Record<string, unknown>, at: number): InstanceWrite => ({
  entity,
  entity_id: ulid(at),
  kind: "append",
  payload: { by: SYSTEM_ACTOR_ID, at, ...payload },
});

/** One row per file at A and at B (and org-wide ones), the figures of B easy to find in a file. */
async function scenario() {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  // Mia: manager at A, an operator at B who helps on a work order there.
  const miaInvite = await inviteFor(admin, "Mia Manager", "manager");
  const mia = await pairClient(s, miaInvite.code, "browser", "mia browser");
  // Nick: manager at A and at B, but a manager whose «See costs» is off at B (a stored custom role).
  const nickInvite = await inviteFor(admin, "Nick Nocosts", "manager");
  const nick = await pairClient(s, nickInvite.code, "browser", "nick browser");
  const siteA = mainSiteId(s);
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  let n = 0;
  const at = () => s.clock.now() + n++;
  const seed = async (writes: InstanceWrite[]) => {
    const res = await s.runtime.instanceOps(writes);
    expect(res.rejected).toEqual([]);
    s.clock.advance(1000);
    n = 0;
  };

  const siteBw = create(
    "site",
    { org_id: org, name: "Plant B", timezone: "UTC", locale: "en-US", currency: "USD" },
    at(),
  );
  const siteB = siteBw.entity_id;
  const nocosts = create(
    "custom_role",
    { name: "Manager without costs", base_role: "manager", switches: ["see_costs"] },
    at(),
  );
  await seed([
    siteBw,
    nocosts,
    create(
      "membership",
      { person_id: miaInvite.person_id, site_id: siteB, role: "operator" },
      at(),
    ),
    create(
      "membership",
      {
        person_id: nickInvite.person_id,
        site_id: siteB,
        role: "manager",
        custom_role_id: nocosts.entity_id,
      },
      at(),
    ),
    create("membership", { person_id: admin.person_id, site_id: siteB, role: "admin" }, at()),
  ]);
  await s.runtime.storerooms.settled();
  const roomA = storeroomIdOf(siteA);
  const roomB = storeroomIdOf(siteB);

  const vendor = create("vendor", { site_id: null, name: "Valley Supply" }, at());
  const partA = create(
    "part",
    { site_id: siteA, code: "PA-1", name: "Belt A", unit: "pc", unit_cost: 11.1111 },
    at(),
  );
  const partB = create(
    "part",
    { site_id: siteB, code: "PB-1", name: "Belt B", unit: "pc", unit_cost: 33.3333 },
    at(),
  );
  const partOrg = create(
    "part",
    { site_id: null, code: "PO-1", name: "Seal org", unit: "pc", unit_cost: 22.2222 },
    at(),
  );
  const assetA = create(
    "asset",
    { site_id: siteA, code: "AS-A", name: "Press A", purchase_cost: 4321.09 },
    at(),
  );
  const assetB = create(
    "asset",
    { site_id: siteB, code: "AS-B", name: "Press B", purchase_cost: 9876.54 },
    at(),
  );
  const woA = create(
    "work_order",
    {
      site_id: siteA,
      title: "Grease line 1",
      type: "corrective",
      status: "open",
      priority: "medium",
    },
    at(),
  );
  const woB = create(
    "work_order",
    {
      site_id: siteB,
      title: "Help on line 2",
      type: "corrective",
      status: "open",
      priority: "medium",
      assignee_id: miaInvite.person_id,
    },
    at(),
  );
  const countA = create(
    "stock_count",
    {
      site_id: siteA,
      storeroom_id: roomA,
      status: "open",
      blind: false,
      started_by: admin.person_id,
    },
    at(),
  );
  const countB = create(
    "stock_count",
    {
      site_id: siteB,
      storeroom_id: roomB,
      status: "open",
      blind: false,
      started_by: admin.person_id,
    },
    at(),
  );
  await seed([vendor, partA, partB, partOrg, assetA, assetB, woA, woB, countA, countB]);

  const move = (
    site: string,
    room: string,
    part: InstanceWrite,
    payload: Record<string, unknown>,
  ) =>
    append(
      "inventory_movement",
      {
        site_id: site,
        storeroom_id: room,
        part_id: part.entity_id,
        by: admin.person_id,
        ...payload,
      },
      at(),
    );
  const moveA = move(siteA, roomA, partA, { delta: 10, reason: "receipt", unit_cost_at: 5.5555 });
  const moveB = move(siteB, roomB, partB, { delta: 10, reason: "receipt", unit_cost_at: 66.6666 });
  const useB = move(siteB, roomB, partB, {
    delta: -2,
    reason: "consumption",
    unit_cost_at: 33.33,
    work_order_id: woB.entity_id,
  });
  const countMoveA = move(siteA, roomA, partA, {
    delta: 3,
    reason: "count",
    count_id: countA.entity_id,
    unit_cost_at: 41.17,
  });
  const countMoveB = move(siteB, roomB, partB, {
    delta: 3,
    reason: "count",
    count_id: countB.entity_id,
    unit_cost_at: 77.77,
  });
  const offer = (site: string | null, part: InstanceWrite, price: number) =>
    create(
      "vendor_part",
      { site_id: site, part_id: part.entity_id, vendor_id: vendor.entity_id, unit_price: price },
      at(),
    );
  const offerA = offer(siteA, partA, 7.7777);
  const offerB = offer(siteB, partB, 88.8888);
  const offerOrg = offer(null, partOrg, 55.5555);
  const labor = (site: string, wo: InstanceWrite, minutes: number, rate: number) =>
    append(
      "labor_entry",
      {
        site_id: site,
        work_order_id: wo.entity_id,
        person_id: admin.person_id,
        minutes,
        rate_at: rate,
        worked_on: s.clock.now(),
      },
      at(),
    );
  const laborA = labor(siteA, woA, 60, 41.37);
  const laborB = labor(siteB, woB, 600, 95.19);
  const cost = (site: string, wo: InstanceWrite, amount: number) =>
    append(
      "additional_cost",
      { site_id: site, work_order_id: wo.entity_id, amount, label: "Contractor" },
      at(),
    );
  const costA = cost(siteA, woA, 777.77);
  const costB = cost(siteB, woB, 12500.45);
  await seed([moveA, moveB, useB, countMoveA, countMoveB, offerA, offerB, offerOrg]);
  await seed([laborA, laborB, costA, costB]);
  for (const [count, closedBy] of [
    [countA, admin.person_id],
    [countB, admin.person_id],
  ] as const) {
    await seed([
      {
        entity: "stock_count",
        entity_id: count.entity_id,
        kind: "update",
        payload: {
          status: "closed",
          closed_at: s.clock.now(),
          closed_by: closedBy,
          updated_at: s.clock.now(),
        },
      },
    ]);
  }

  const id = (w: InstanceWrite) => w.entity_id;
  /** Per file: the id of the row at A, the row at B, an org-wide row, and the figures of B in the file. */
  const rows: Record<
    (typeof MIXED)[number],
    { a: string; b: string; org?: string; bFigures: string[] }
  > = {
    "work-orders": {
      a: id(woA),
      b: id(woB),
      bFigures: ["951.9", "12500.45", "66.66", "13519.01"],
    },
    assets: { a: id(assetA), b: id(assetB), bFigures: ["9876.54"] },
    parts: { a: id(partA), b: id(partB), org: id(partOrg), bFigures: ["33.3333"] },
    movements: { a: id(moveA), b: id(moveB), bFigures: ["66.6666"] },
    "vendor-parts": { a: id(offerA), b: id(offerB), org: id(offerOrg), bFigures: ["88.8888"] },
    "stock-counts": { a: id(countA), b: id(countB), bFigures: ["233.31"] },
  };
  return { s, admin, mia, nick, siteA, siteB, rows };
}

/** A CSV as rows of cells (the fixtures have no comma or quote in a name). */
function cellsOf(csv: string): string[][] {
  return csv
    .replace(/^﻿/, "")
    .trimEnd()
    .split("\r\n")
    .map((line) => line.split(","));
}

async function xlsxText(res: Response): Promise<string> {
  const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
  return Object.values(files)
    .map((f) => strFromU8(f))
    .join("\n");
}

/** The money cells of the row with that id in a CSV (header-driven), or null when the file lacks the row. */
function moneyCells(dataset: ExportDataset, csv: string, id: string): string[] | null {
  const [header, ...rest] = cellsOf(csv);
  const idAt = header?.indexOf("id") ?? -1;
  // a custom field label may add columns before `id`: count from the right for the trailing ones
  const fromEnd = (header?.length ?? 0) - idAt;
  const record = rest.find((r) => r[r.length - fromEnd] === id);
  if (!record || !header) return null;
  return EXPORT_MONEY[dataset].columns.map((c) => record[header.indexOf(c)] ?? "?");
}

async function body(client: TestClient, path: string): Promise<string> {
  const res = await client.fetch(path);
  expect(res.status, path).toBe(200);
  return path.includes(".xlsx") ? xlsxText(res) : res.text();
}

describe("the manager at A, operator at B, over HTTP (contracts §126.1)", () => {
  it("assets and work orders — the files an operator reads at B — keep B's row and lose its money, in csv, json and xlsx", async () => {
    const { mia, rows } = await scenario();
    for (const dataset of ["assets", "work-orders"] as const) {
      const r = rows[dataset];
      const csv = await body(mia, `/api/export/${dataset}.csv`);
      const a = moneyCells(dataset, csv, r.a);
      const b = moneyCells(dataset, csv, r.b);
      expect(a, `${dataset}: A's row`).not.toBeNull();
      expect(b, `${dataset}: B's row stays`).not.toBeNull();
      // A: money (the totals of a work order that has no parts use stay empty where they were)
      expect(
        a?.some((v) => v !== ""),
        `${dataset} A has money`,
      ).toBe(true);
      expect(
        b?.every((v) => v === ""),
        `${dataset} B: ${JSON.stringify(b)}`,
      ).toBe(true);
      // the other cells of B's row are there
      expect(csv).toContain(dataset === "assets" ? "Press B" : "Help on line 2");

      const json = JSON.parse(await body(mia, `/api/export/${dataset}.json`)) as {
        rows: Array<Record<string, unknown>>;
      };
      const jb = json.rows.find((x) => x.id === r.b);
      const ja = json.rows.find((x) => x.id === r.a);
      expect(jb, `${dataset}.json holds B's row`).toBeDefined();
      for (const f of EXPORT_MONEY[dataset].fields) {
        expect(jb?.[f], `${dataset}.json B ${f}`).toBeUndefined();
        expect(ja?.[f], `${dataset}.json A ${f}`).toBeDefined();
      }
      expect(JSON.stringify(jb)).not.toMatch(/9876\.54/);

      const sheet = await body(mia, `/api/export/${dataset}.xlsx`);
      for (const figure of r.bFigures) {
        expect(sheet, `${dataset}.xlsx must not hold B's ${figure}`).not.toContain(figure);
      }
      expect(sheet).toContain(dataset === "assets" ? "Press B" : "Help on line 2");
    }
  });

  it("the other mixed files do not hold B's rows for an operator there (no inventory); A's keep their money", async () => {
    const { mia, rows } = await scenario();
    for (const dataset of ["parts", "movements", "vendor-parts", "stock-counts"] as const) {
      const r = rows[dataset];
      const csv = await body(mia, `/api/export/${dataset}.csv`);
      expect(
        moneyCells(dataset, csv, r.b),
        `${dataset}: B's row is not in the projection`,
      ).toBeNull();
      const a = moneyCells(dataset, csv, r.a);
      expect(
        a?.every((v) => v !== ""),
        `${dataset}: A's money ${JSON.stringify(a)}`,
      ).toBe(true);
      if (r.org) {
        const org = moneyCells(dataset, csv, r.org);
        expect(
          org?.every((v) => v !== ""),
          `${dataset}: an org-wide row shows money`,
        ).toBe(true);
      }
      for (const figure of r.bFigures) expect(csv).not.toContain(figure);
    }
  });
});

describe("a manager whose «See costs» is off at B, over HTTP (contracts §126.1)", () => {
  it("every mixed file keeps B's rows and cells, with the money of B empty and A's and the org-wide rows' kept", async () => {
    const { nick, rows, siteA, siteB } = await scenario();
    for (const dataset of MIXED) {
      const r = rows[dataset];
      for (const format of ["csv", "json", "xlsx"] as const) {
        const path = `/api/export/${dataset}.${format}`;
        const text = await body(nick, path);
        for (const figure of r.bFigures) {
          expect(text, `${path} must not hold B's ${figure}`).not.toContain(figure);
        }
        expect(text, `${path} holds B's row`).toContain(r.b);
      }
      const csv = await body(nick, `/api/export/${dataset}.csv`);
      const a = moneyCells(dataset, csv, r.a);
      const b = moneyCells(dataset, csv, r.b);
      expect(
        a?.some((v) => v !== ""),
        `${dataset} A`,
      ).toBe(true);
      expect(
        b?.every((v) => v === ""),
        `${dataset} B ${JSON.stringify(b)}`,
      ).toBe(true);
      if (r.org) {
        const org = moneyCells(dataset, csv, r.org);
        expect(
          org?.every((v) => v !== ""),
          `${dataset} org-wide`,
        ).toBe(true);
      }
      // the same figures are in the file when one site is asked for: A's
      const onlyA = await body(nick, `/api/export/${dataset}.csv?site=${siteA}`);
      expect(moneyCells(dataset, onlyA, r.a)?.some((v) => v !== "")).toBe(true);
      // and B alone: the row, no money
      const onlyB = await body(nick, `/api/export/${dataset}.csv?site=${siteB}`);
      expect(moneyCells(dataset, onlyB, r.b)?.every((v) => v === "")).toBe(true);
    }
  });

  it("the money files refuse B (403, costs) and answer for A", async () => {
    const { nick, siteA, siteB } = await scenario();
    for (const dataset of COST_FILES) {
      const refused = await nick.fetch(`/api/export/${dataset}.csv?site=${siteB}`);
      expect(refused.status, dataset).toBe(403);
      expect(await refused.json()).toMatchObject({ error: "forbidden", detail: "costs" });
      expect((await nick.fetch(`/api/export/${dataset}.csv?site=${siteA}`)).status).toBe(200);
    }
  });
});

describe("what else carries the money of a site, for the same person (contracts §126.1)", () => {
  it("everything.json is the administrators' file and is not cut: an administrator is admin at every site", async () => {
    const { admin, mia, nick, rows } = await scenario();
    for (const person of [mia, nick]) {
      expect((await person.fetch("/api/export/everything.json")).status).toBe(403);
    }
    const everything = (await (await admin.fetch("/api/export/everything.json")).json()) as {
      entities: Record<string, Array<Record<string, unknown>>>;
    };
    const asset = everything.entities.asset?.find((x) => x.id === rows.assets.b);
    expect(asset?.purchase_cost).toBe(9876.54);
    // and the administrator's csv keeps B's money too
    for (const dataset of MIXED) {
      const csv = await body(admin, `/api/export/${dataset}.csv`);
      expect(
        moneyCells(dataset, csv, rows[dataset].b)?.some((v) => v !== ""),
        dataset,
      ).toBe(true);
    }
  });

  it("the work order PDF and the purchase order PDF and CSV refuse an operator's site: no hole", async () => {
    const { s, mia, rows, siteB, admin } = await scenario();
    const woB = rows["work-orders"].b;
    const pdf = await mia.fetch(`/api/work-orders/${woB}/pdf`);
    expect(pdf.status).toBe(403);
    const zip = await mia.fetch("/api/work-orders/pdf.zip", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [woB, rows["work-orders"].a] }),
    });
    expect(zip.status).toBe(200);
    const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
    expect(Object.keys(files)).toHaveLength(2);
    expect(Object.keys(files)).toContain("skipped.txt");
    expect(strFromU8(files["skipped.txt"] ?? new Uint8Array())).toContain(woB);
    // a purchase order at B: not in the operator's projection (404), never an answer with prices
    const vendor = [...s.runtime.authority.store.scan("vendor")][0]?.entity_id ?? "";
    const po = create(
      "purchase_order",
      { site_id: siteB, vendor_id: vendor, status: "draft" },
      s.clock.now(),
    );
    const res = await s.runtime.instanceOps([po]);
    expect(res.rejected).toEqual([]);
    for (const tail of ["pdf", "csv"]) {
      const answer = await mia.fetch(`/api/purchase-orders/${po.entity_id}/${tail}`);
      expect([403, 404], `po ${tail}`).toContain(answer.status);
    }
    expect((await admin.fetch(`/api/purchase-orders/${po.entity_id}/csv`)).status).toBe(200);
  });
});
