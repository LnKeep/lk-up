// Contracts §123.5: what REST v1 gained so that an assistant's tool is one REST call — column filters
// (`?status=open,on_hold`), `q`, `order=desc`, the scan budget of a filtered page, and the two
// read-only cost resources (`labor-entries`, `additional-costs`) with the per-site money rule. The
// reader's own contract (a list is the person's bootstrap, an operator never reads another's
// request) is proved for the filtered lists by `api-v1.property.test.ts`; here the shapes, the
// refusals, the cursors, the budget and the money rule, case by case.

import { createHash } from "node:crypto";
import { roleAt, TABLES, ulid } from "@lkup/schema";
import { canonicalJson, testkit } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { filterValueSchema } from "./api-bodies.ts";
import { cursorSealerOf } from "./api-cursor.ts";
import { LIST_SCAN_MAX, listFilterHash, listRecords, parseListQuery } from "./api-read.ts";
import { API_RESOURCES, type ApiResource } from "./api-resources.ts";
import { api, listAll, rec, seed, T0, tokenFor } from "./api-testkit.ts";
import { matrixActor } from "./session-actor.ts";
import { createTestServer, mainSiteId, type TestServer } from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

type Role = "viewer" | "operator" | "technician" | "manager";

interface Plant {
  s: TestServer;
  site: string;
  siteB: string;
  mia: string;
  tom: string;
  olga: string;
  /** A manager at the first site and an operator at the second (assigned to the second site's order). */
  zed: string;
  bea: string;
  ids: Record<string, string>;
}

/** Two sites, five people, work orders and requests of every priority, costs at both sites. */
async function plant(): Promise<Plant> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const site = mainSiteId(s);
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  const siteBw = rec(
    "site",
    { org_id: org, name: "Plant B", timezone: "UTC", locale: "en-US", currency: "USD" },
    s.clock.now(),
  );
  await seed(s, [siteBw]);
  const siteB = siteBw.entity_id;
  const person = async (name: string, role: Role, at: string): Promise<string> => {
    const res = await s.runtime.createPerson({ name, role, site_id: at });
    if ("ok" in res) throw new Error(res.error);
    return res.person_id;
  };
  const mia = await person("Mia Manager", "manager", site);
  const tom = await person("Tom Tech", "technician", site);
  const olga = await person("Olga Operator", "operator", site);
  const zed = await person("Zed Split", "manager", site);
  const bea = await person("Bea Manager", "manager", siteB);
  await seed(s, [rec("membership", { person_id: zed, site_id: siteB, role: "operator" }, T0)]);
  await s.runtime.storerooms.runNow();
  await s.runtime.storerooms.settled();
  const at = s.clock.now();
  const ids: Record<string, string> = {};
  const add = async (key: string, w: ReturnType<typeof rec>): Promise<void> => {
    ids[key] = w.entity_id;
    await seed(s, [w]);
  };
  await add("asset", rec("asset", { site_id: site, name: "Press" }, at));
  await add("asset2", rec("asset", { site_id: site, name: "Lathe", criticality: "high" }, at));
  const wo = (key: string, fields: Record<string, unknown>): Promise<void> =>
    add(key, rec("work_order", { site_id: site, ...fields }, at));
  await wo("wo1", { title: "Grease the Press", priority: "low", assignee_id: tom });
  await wo("wo2", {
    title: "Replace BELT",
    priority: "high",
    assignee_id: olga,
    type: "preventive",
  });
  await wo("wo3", { title: "Inspect hoses", priority: "high", asset_id: ids.asset });
  await wo("wo4", { title: "Calibrate", priority: "critical", asset_id: ids.asset2 });
  await add("woB", rec("work_order", { site_id: siteB, title: "Belt at B", assignee_id: zed }, at));
  await add("woB2", rec("work_order", { site_id: siteB, title: "Other at B" }, at));
  await add(
    "req1",
    rec(
      "request",
      { site_id: site, title: "Olga's leak", reporter_id: olga, priority: "high" },
      at,
    ),
  );
  await add(
    "req2",
    rec("request", { site_id: site, title: "Tom's noise", reporter_id: tom, priority: "low" }, at),
  );
  await add(
    "req3",
    rec("request", { site_id: site, title: "Secret leak", reporter_name: "X" }, at),
  );
  // costs: two labour entries at the first site, one at the second (on an order zed is assigned to),
  // other costs at both, and one other cost retracted
  const labor = (key: string, woKey: string, siteId: string, minutes: number) =>
    add(
      key,
      rec(
        "labor_entry",
        {
          site_id: siteId,
          work_order_id: ids[woKey],
          person_id: mia,
          minutes,
          rate_at: 30,
          worked_on: at,
          by: mia,
        },
        at,
        "append",
      ),
    );
  await labor("labA1", "wo1", site, 60);
  await labor("labA2", "wo2", site, 30);
  await labor("labB", "woB", siteB, 45);
  const cost = (key: string, woKey: string, siteId: string, amount: number, label: string) =>
    add(
      key,
      rec(
        "additional_cost",
        { site_id: siteId, work_order_id: ids[woKey], amount, label, by: mia },
        at,
        "append",
      ),
    );
  await cost("costA", "wo1", site, 120, "Crane hire");
  await cost("costB", "woB", siteB, 80, "Courier");
  await cost("costGone", "wo1", site, 5, "Mistake");
  await seed(s, [
    rec(
      "additional_cost",
      {
        site_id: site,
        work_order_id: ids.wo1,
        amount: 5,
        label: "Mistake",
        by: mia,
        retracts: ids.costGone,
      },
      at + 1,
      "retract",
    ),
  ]);
  return { s, site, siteB, mia, tom, olga, zed, bea, ids };
}

const idsOf = (rows: unknown): string[] => (rows as Array<{ id: string }>).map((r) => r.id).sort();
const sortedIds =
  (...keys: string[]) =>
  (p: Plant): string[] =>
    keys.map((k) => p.ids[k] as string).sort();

async function list(
  p: Plant,
  secret: string,
  path: string,
  query: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return api(p.s, secret, `${path}${query ? `?${query}` : ""}`);
}

describe("column filters (contracts §123.5)", () => {
  it("an enum column takes values of its enum, «any of» a comma list", async () => {
    const p = await plant();
    const mia = await tokenFor(p.s, p.mia);
    const high = await list(p, mia.secret, "work-orders", "priority=high");
    expect(idsOf(high.body.data)).toEqual(sortedIds("wo2", "wo3")(p));
    const either = await list(p, mia.secret, "work-orders", "priority=low,critical");
    expect(idsOf(either.body.data)).toEqual(sortedIds("wo1", "wo4")(p));
    // a repeated value is the same value
    const twice = await list(p, mia.secret, "work-orders", "priority=low,low");
    expect(idsOf(twice.body.data)).toEqual(sortedIds("wo1")(p));
    // two filters are both required
    const both = await list(p, mia.secret, "work-orders", "priority=high&type=preventive");
    expect(idsOf(both.body.data)).toEqual(sortedIds("wo2")(p));
    // the filter goes with the other parameters
    const sited = await list(p, mia.secret, "work-orders", `priority=high&site_id=${p.siteB}`);
    expect(sited.body.data).toEqual([]);
    // a row whose column is null never passes (`team_id` is on no order)
    const team = await list(p, mia.secret, "work-orders", `team_id=${ulid(T0)}`);
    expect(team.body.data).toEqual([]);
  });

  it("a column named *_id takes ULIDs", async () => {
    const p = await plant();
    const mia = await tokenFor(p.s, p.mia);
    const byAsset = await list(p, mia.secret, "work-orders", `asset_id=${p.ids.asset}`);
    expect(idsOf(byAsset.body.data)).toEqual(sortedIds("wo3")(p));
    const byAssignee = await list(p, mia.secret, "work-orders", `assignee_id=${p.tom},${p.olga}`);
    expect(idsOf(byAssignee.body.data)).toEqual(sortedIds("wo1", "wo2")(p));
    const reporter = await list(p, mia.secret, "requests", `reporter_id=${p.olga}`);
    expect(idsOf(reporter.body.data)).toEqual(sortedIds("req1")(p));
  });

  it("a bad value of each kind, too many values, an empty one, an unknown or a repeated name are invalid_query", async () => {
    const p = await plant();
    const mia = await tokenFor(p.s, p.mia);
    const bad = async (path: string, query: string, parameter: string): Promise<void> => {
      const a = await list(p, mia.secret, path, query);
      expect(a.status, `${path}?${query}`).toBe(400);
      expect(a.body.error, `${path}?${query}`).toBe("invalid_query");
      expect((a.body.detail as { parameter: string }).parameter).toBe(parameter);
    };
    await bad("work-orders", "priority=urgent", "priority");
    await bad("work-orders", "priority=high,urgent", "priority");
    await bad("work-orders", "priority=", "priority");
    await bad("work-orders", "priority=high,,low", "priority");
    await bad("work-orders", "asset_id=not-a-ulid", "asset_id");
    await bad("work-orders", `asset_id=${p.ids.asset},nope`, "asset_id");
    const twenty = Array.from({ length: 20 }, (_, i) => ulid(T0 + i)).join(",");
    const twentyOne = `${twenty},${ulid(T0 + 20)}`;
    expect((await list(p, mia.secret, "work-orders", `asset_id=${twenty}`)).status).toBe(200);
    await bad("work-orders", `asset_id=${twentyOne}`, "asset_id");
    // a column that is not a filter of the resource, a filter of another resource
    await bad("work-orders", "title=x", "title");
    await bad("requests", `assignee_id=${p.tom}`, "assignee_id");
    await bad("people", "status=open", "status");
    await bad("work-orders", "priority=high&priority=low", "priority");
  });

  it("a free-text column takes 1–200 characters (the third kind of value)", () => {
    const fake = { ...(API_RESOURCES[0] as ApiResource), path: "fake-orders" };
    const text = filterValueSchema(fake, "external_ref");
    expect(text.safeParse("PO-1").success).toBe(true);
    expect(text.safeParse("").success).toBe(false);
    expect(text.safeParse("x".repeat(200)).success).toBe(true);
    expect(text.safeParse("x".repeat(201)).success).toBe(false);
    expect(filterValueSchema(fake, "asset_id").safeParse("nope").success).toBe(false);
    expect(filterValueSchema(fake, "priority").safeParse("high").success).toBe(true);
    expect(() => filterValueSchema(fake, "no_such_column")).toThrow();
  });

  it("every filter and search column exists on its table", () => {
    for (const r of API_RESOURCES) {
      const table = TABLES[r.entity].table as unknown as Record<string, unknown>;
      for (const column of [...(r.filters ?? []), ...(r.search ?? [])]) {
        expect(table[column], `${r.path}.${column} is no column`).toBeDefined();
      }
      // a filter has a value schema, and a search column is text
      for (const column of r.filters ?? []) {
        expect(() => filterValueSchema(r, column)).not.toThrow();
      }
      for (const column of r.search ?? []) {
        expect((table[column] as { dataType?: string }).dataType, `${r.path}.${column}`).toBe(
          "string",
        );
      }
    }
  });

  it("filters work in changes mode too", async () => {
    const p = await plant();
    const mia = await tokenFor(p.s, p.mia);
    const first = await list(p, mia.secret, "work-orders", "limit=1");
    const since = first.body.sync_token as string;
    p.s.clock.advance(10);
    await seed(p.s, [
      rec("work_order", { site_id: p.site, title: "New high", priority: "high" }, p.s.clock.now()),
      rec("work_order", { site_id: p.site, title: "New low", priority: "low" }, p.s.clock.now()),
      rec("work_order", {}, p.s.clock.now() + 1, "update", p.ids.wo4),
    ]);
    const all = await list(p, mia.secret, "work-orders", `changed_since=${since}`);
    expect((all.body.data as unknown[]).length).toBe(3);
    const high = await list(p, mia.secret, "work-orders", `changed_since=${since}&priority=high`);
    expect((high.body.data as Array<{ title: string }>).map((r) => r.title)).toEqual(["New high"]);
    const text = await list(p, mia.secret, "work-orders", `changed_since=${since}&q=NEW`);
    expect((text.body.data as unknown[]).length).toBe(2);
  });
});

describe("q (contracts §123.5)", () => {
  it("is a case-insensitive «contains» on the listed text columns", async () => {
    const p = await plant();
    const mia = await tokenFor(p.s, p.mia);
    const belt = await list(p, mia.secret, "work-orders", "q=belt");
    // "Replace BELT" at the first site (the other "Belt at B" is at a site Mia has no role at)
    expect(idsOf(belt.body.data)).toEqual(sortedIds("wo2")(p));
    // the uppercase text of the title is found by lower case, and the other way round
    expect(idsOf((await list(p, mia.secret, "work-orders", "q=BELT")).body.data)).toEqual(
      idsOf(belt.body.data),
    );
    // the number column is searched too
    const number = await list(p, mia.secret, "work-orders", "q=wo-");
    expect((number.body.data as unknown[]).length).toBeGreaterThanOrEqual(4);
    // `q` is trimmed, and goes with a filter
    const padded = await list(p, mia.secret, "work-orders", "q=%20%20hoses%20&priority=high");
    expect(idsOf(padded.body.data)).toEqual(sortedIds("wo3")(p));
    const wrongFilter = await list(p, mia.secret, "work-orders", "q=hoses&priority=low");
    expect(wrongFilter.body.data).toEqual([]);
    // a person's name
    const people = await list(p, mia.secret, "people", "q=zed");
    expect(idsOf(people.body.data)).toEqual([p.zed]);
    // a cost's label
    const costs = await list(p, mia.secret, "additional-costs", "q=CRANE");
    expect(idsOf(costs.body.data)).toEqual(sortedIds("costA")(p));
  });

  it("is invalid_query on a resource without search columns, blank, or over 100 characters", async () => {
    const p = await plant();
    const mia = await tokenFor(p.s, p.mia);
    for (const query of ["q=x", "q=", "q=%20%20", `q=${"x".repeat(101)}`]) {
      const path = query === "q=x" ? "stock-movements" : "work-orders";
      const a = await list(p, mia.secret, path, query);
      expect(a.status, query).toBe(400);
      expect(a.body.error, query).toBe("invalid_query");
      expect((a.body.detail as { parameter: string }).parameter).toBe("q");
    }
    expect((await list(p, mia.secret, "work-orders", `q=${"x".repeat(100)}`)).status).toBe(200);
    for (const r of API_RESOURCES) {
      const a = await list(p, mia.secret, r.path, "q=zzzz");
      expect(a.status, r.path).toBe(r.search ? 200 : 400);
    }
  });
});

describe("order=desc (contracts §123.5)", () => {
  it("walks the ids downwards, page by page, and is the ascending list reversed", async () => {
    const p = await plant();
    const mia = await tokenFor(p.s, p.mia);
    const asc = await listAll(p.s, mia.secret, "work-orders", {}, 2);
    const desc = await listAll(p.s, mia.secret, "work-orders", { order: "desc" }, 2);
    expect(desc.data.map((r) => r.id)).toEqual(asc.data.map((r) => r.id).reverse());
    expect(desc.pages).toBe(asc.pages);
    expect(desc.pages).toBeGreaterThan(1);
    // the first page of a descending listing holds the newest
    const first = await list(p, mia.secret, "work-orders", "order=desc&limit=1");
    expect((first.body.data as Array<{ id: string }>)[0]?.id).toBe(asc.data.at(-1)?.id);
    // with a filter; and an explicit asc is the default
    const filtered = await listAll(
      p.s,
      mia.secret,
      "work-orders",
      { order: "desc", priority: "high" },
      1,
    );
    expect(filtered.data.map((r) => r.id)).toEqual(sortedIds("wo2", "wo3")(p).reverse());
    const explicit = await listAll(p.s, mia.secret, "work-orders", { order: "asc" }, 2);
    expect(explicit.data).toEqual(asc.data);
  });

  it("a record written meanwhile does not disturb a descending cursor", async () => {
    const p = await plant();
    const mia = await tokenFor(p.s, p.mia);
    const page1 = await list(p, mia.secret, "work-orders", "order=desc&limit=2");
    const seen = idsOf(page1.body.data);
    p.s.clock.advance(5);
    await seed(p.s, [rec("work_order", { site_id: p.site, title: "Later" }, p.s.clock.now())]);
    const page2 = await list(
      p,
      mia.secret,
      "work-orders",
      `order=desc&limit=100&cursor=${page1.body.next_cursor as string}`,
    );
    // the order made after the first page is newer than the cursor: not in the next page
    expect(idsOf(page2.body.data).some((id) => seen.includes(id))).toBe(false);
    expect((page2.body.data as unknown[]).length).toBe(2);
  });

  it("is invalid_query with changed_since, or with another word", async () => {
    const p = await plant();
    const mia = await tokenFor(p.s, p.mia);
    const since = (await list(p, mia.secret, "work-orders", "limit=1")).body.sync_token as string;
    for (const query of [
      `order=desc&changed_since=${since}`,
      `order=asc&changed_since=${since}`,
      "order=newest",
      "order=",
    ]) {
      const a = await list(p, mia.secret, "work-orders", query);
      expect(a.status, query).toBe(400);
      expect(a.body.error, query).toBe("invalid_query");
      expect((a.body.detail as { parameter: string }).parameter).toBe("order");
    }
  });
});

describe("cursors with filters (contracts §123.5)", () => {
  it("a cursor reused with another filter, order or text is invalid_cursor", async () => {
    const p = await plant();
    const mia = await tokenFor(p.s, p.mia);
    const a = await list(p, mia.secret, "work-orders", "priority=high,low&limit=1");
    const cursor = a.body.next_cursor as string;
    expect(cursor).toBeTruthy();
    const same = await list(
      p,
      mia.secret,
      "work-orders",
      `priority=high,low&limit=1&cursor=${cursor}`,
    );
    expect(same.status).toBe(200);
    // the values are a set: another order of them is the same listing
    const reordered = await list(
      p,
      mia.secret,
      "work-orders",
      `priority=low,high&limit=1&cursor=${cursor}`,
    );
    expect(reordered.status).toBe(200);
    for (const other of [
      "priority=high",
      "priority=high,low,critical",
      "type=corrective",
      "q=a",
      "order=desc",
      "",
    ]) {
      const b = await list(p, mia.secret, "work-orders", `${other}&limit=1&cursor=${cursor}`);
      expect(b.status, other).toBe(400);
      expect(b.body.error, other).toBe("invalid_cursor");
    }
    // and a descending cursor on an ascending query
    const d = await list(p, mia.secret, "work-orders", "order=desc&limit=1");
    const asc = await list(
      p,
      mia.secret,
      "work-orders",
      `limit=1&cursor=${d.body.next_cursor as string}`,
    );
    expect(asc.body.error).toBe("invalid_cursor");
  });

  it("the hash a cursor is bound to is the whole sha256 digest, and for a query without the new keys it starts with §115's value (the fixed vectors; review 2, N6)", async () => {
    const p = await plant();
    const wo = API_RESOURCES.find((r) => r.path === "work-orders") as ApiResource;
    const hashOf = (query: string): string =>
      listFilterHash(wo, parseListQuery(wo, new URLSearchParams(query)) as never);
    // §115's `filterHash` kept the first 16 hex of sha256 of canonicalJson of exactly these four keys;
    // a cursor is now bound to the whole digest, which begins with that value
    const vector = (body: object): string =>
      createHash("sha256").update(canonicalJson(body), "utf8").digest("hex");
    const fixed = "ac27a853b5be70b3d22f95532d69aa4e3203411ff6c84c00b3732cb69d7851cb";
    expect(
      vector({ path: "work-orders", site_id: null, include_deleted: false, changed_since: null }),
    ).toBe(fixed);
    expect(hashOf("limit=1")).toBe(fixed);
    expect(hashOf("limit=1").slice(0, 16)).toBe("ac27a853b5be70b3");
    expect(hashOf(`limit=1&site_id=${p.site}&include_deleted=true`)).toBe(
      vector({ path: "work-orders", site_id: p.site, include_deleted: true, changed_since: null }),
    );
    // the new keys change it, the values are a set
    expect(hashOf("priority=high,low")).toBe(hashOf("priority=low,high"));
    expect(hashOf("priority=high")).not.toBe(hashOf("limit=1"));
    expect(hashOf("order=desc")).not.toBe(hashOf("limit=1"));
    expect(hashOf("q=a")).not.toBe(hashOf("limit=1"));
  });

  it("a cursor of the older, plain format (v1, JSON) is invalid_cursor now: cursors live from page to page", async () => {
    const p = await plant();
    const mia = await tokenFor(p.s, p.mia);
    const old = Buffer.from(
      JSON.stringify({
        v: 1,
        m: "all",
        e: p.s.runtime.epoch,
        s: p.s.runtime.authority.seq_high,
        k: "00000000000000000000000000",
        f: "ac27a853b5be70b3",
      }),
      "utf8",
    ).toString("base64url");
    const resumed = await list(p, mia.secret, "work-orders", `limit=100&cursor=${old}`);
    expect(resumed.status).toBe(400);
    expect(resumed.body.error).toBe("invalid_cursor");
  });
});

describe("the scan budget (contracts §123.5)", () => {
  /** `n` work orders at the first site straight into the store, ascending ids, the last one a needle. */
  async function bigPlant(n: number) {
    const p = await plant();
    const store = p.s.runtime.authority.store;
    for (let i = 0; i < n; i++) {
      store.put({
        cls: "editable",
        entity: "work_order",
        entity_id: ulid(T0 + 1e7 + i),
        fields: {
          site_id: p.site,
          title: i === n - 1 ? "the needle" : `wo ${i}`,
          status: "open",
          priority: i === n - 1 ? "critical" : "low",
          created_at: T0,
          updated_at: T0,
        },
        _clocks: {},
      });
    }
    return p;
  }

  it(`${LIST_SCAN_MAX + 1} rows that do not match: the first page is empty with a cursor, the next one finds the match`, async () => {
    const p = await bigPlant(LIST_SCAN_MAX + 1);
    const mia = await tokenFor(p.s, p.mia);
    const first = await list(p, mia.secret, "work-orders", "q=needle");
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual([]);
    expect(first.body.next_cursor).toBeTruthy();
    const second = await list(
      p,
      mia.secret,
      "work-orders",
      `q=needle&cursor=${first.body.next_cursor as string}`,
    );
    expect((second.body.data as Array<{ title: string }>).map((r) => r.title)).toEqual([
      "the needle",
    ]);
    expect(second.body.next_cursor).toBeNull();
    // descending, the needle (the newest) is on the first page
    const desc = await list(p, mia.secret, "work-orders", "priority=critical&order=desc");
    expect((desc.body.data as Array<{ title: string }>).map((r) => r.title)).toContain(
      "the needle",
    );
    // no budget without q or a filter: a plain page is a full page
    const plain = await list(p, mia.secret, "work-orders", "limit=500");
    expect((plain.body.data as unknown[]).length).toBe(500);
    expect(plain.body.next_cursor).toBeTruthy();
  }, 120_000);

  it("exactly the budget's worth of non-matching rows ends the list (no cursor to nowhere)", async () => {
    const p = await plant();
    const actor = p.s.runtime.authority.getActor(p.mia);
    const wo = API_RESOURCES.find((r) => r.path === "work-orders") as ApiResource;
    const q = parseListQuery(wo, new URLSearchParams("q=zzzz"));
    expect("ok" in q).toBe(false);
    const total = [...p.s.runtime.authority.store.scan("work_order")].length;
    const sealer = await cursorSealerOf(p.s.runtime);
    // a budget of the exact number of ids: nothing is left after it, so no cursor
    const exact = listRecords(p.s.runtime, actor as never, wo, q as never, {
      sealer,
      scanMax: total,
    });
    expect(exact.ok && exact.next_cursor).toBeNull();
    const short = listRecords(p.s.runtime, actor as never, wo, q as never, {
      sealer,
      scanMax: total - 1,
    });
    expect(short.ok && short.next_cursor).toBeTruthy();
  });

  it("changes mode walks under the budget too, naming the last entry walked", async () => {
    const p = await plant();
    const mia = await tokenFor(p.s, p.mia);
    const since = (await list(p, mia.secret, "work-orders", "limit=1")).body.sync_token as string;
    p.s.clock.advance(5);
    await seed(p.s, [
      rec("work_order", { site_id: p.site, title: "a1" }, p.s.clock.now()),
      rec("work_order", { site_id: p.site, title: "a2" }, p.s.clock.now()),
      rec("work_order", { site_id: p.site, title: "needle" }, p.s.clock.now()),
    ]);
    const actor = p.s.runtime.authority.getActor(p.mia);
    const wo = API_RESOURCES.find((r) => r.path === "work-orders") as ApiResource;
    const q = parseListQuery(wo, new URLSearchParams(`q=needle&changed_since=${since}`));
    expect("ok" in q).toBe(false);
    const sealer = await cursorSealerOf(p.s.runtime);
    const page1 = listRecords(p.s.runtime, actor as never, wo, q as never, { sealer, scanMax: 2 });
    expect(page1.ok && page1.data).toEqual([]);
    const cursor = page1.ok ? page1.next_cursor : null;
    expect(cursor).toBeTruthy();
    const q2 = parseListQuery(
      wo,
      new URLSearchParams(`q=needle&changed_since=${since}&cursor=${cursor as string}`),
    );
    const page2 = listRecords(p.s.runtime, actor as never, wo, q2 as never, { sealer, scanMax: 2 });
    expect(page2.ok && (page2.data as Array<{ title: string }>).map((r) => r.title)).toEqual([
      "needle",
    ]);
  });
});

describe("no existence oracle through q, filters or order (contracts §123.5, §115.12 (6))", () => {
  it("an operator's answer is the same whether or not a request they cannot read matches", async () => {
    const p = await plant();
    const olga = await tokenFor(p.s, p.olga);
    // "Secret leak" is req3, nobody's (no reporter): Olga cannot read it. "Olga's leak" is hers.
    const hidden = await list(p, olga.secret, "requests", "q=secret");
    const nothing = await list(p, olga.secret, "requests", "q=zzzzzz");
    expect(hidden.status).toBe(200);
    expect(hidden.body.data).toEqual([]);
    expect(hidden.body.next_cursor).toBeNull();
    expect({ ...hidden.body, sync_token: 0 }).toEqual({ ...nothing.body, sync_token: 0 });
    // the same through a filter on a value only hidden rows have, and descending
    for (const query of [
      `reporter_id=${p.tom}`,
      "priority=low",
      "priority=low&order=desc",
      "q=noise",
      "q=leak&order=desc",
    ]) {
      const a = await list(p, olga.secret, "requests", query);
      for (const r of a.body.data as Array<{ id: string }>) expect(r.id, query).toBe(p.ids.req1);
    }
    expect(idsOf((await list(p, olga.secret, "requests", "q=leak&order=desc")).body.data)).toEqual([
      p.ids.req1,
    ]);
    // a work order they are not on
    const wo = await list(p, olga.secret, "work-orders", "q=hoses");
    expect(wo.body.data).toEqual([]);
    expect(wo.body.next_cursor).toBeNull();
  });

  it("pages that end on the budget are the same in two worlds that differ only in the text of the rows the operator cannot read", async () => {
    // The cursor is sealed now, so the position it names cannot be read; what is compared is what the
    // caller sees: the data of every page and the length of the chain of cursors, which is the
    // position of each page's end (review of §123, M1: the test that named the id walked is gone).
    const answer = async (hiddenTitle: string) => {
      const p = await plant();
      const store = p.s.runtime.authority.store;
      for (let i = 0; i < 12; i++) {
        store.put({
          cls: "editable",
          entity: "request",
          entity_id: ulid(T0 + 5e6 + i),
          fields: {
            site_id: p.site,
            // Olga's own rows say the same in both worlds; the others' text is what differs
            title: i % 3 === 0 ? "hello" : hiddenTitle,
            status: "new",
            reporter_id: i % 3 === 0 ? p.olga : p.tom,
            created_at: T0,
            updated_at: T0,
          },
          _clocks: {},
        });
      }
      const olga = p.s.runtime.authority.getActor(p.olga);
      const reqs = API_RESOURCES.find((r) => r.path === "requests") as ApiResource;
      const sealer = await cursorSealerOf(p.s.runtime);
      const pages: string[][] = [];
      let cursor: string | null = null;
      do {
        const params = new URLSearchParams("q=hello&limit=2");
        if (cursor !== null) params.set("cursor", cursor);
        const q = parseListQuery(reqs, params);
        const page = listRecords(p.s.runtime, olga as never, reqs, q as never, {
          sealer,
          scanMax: 4,
        });
        if (!page.ok) throw new Error("page");
        pages.push(page.data.map((r) => r.title as string));
        cursor = page.next_cursor;
        expect(pages.length).toBeLessThan(50);
      } while (cursor !== null);
      return pages;
    };
    const withNeedle = await answer("hello in a hidden title");
    const without = await answer("plain hidden title");
    expect(withNeedle).toEqual(without);
    // Olga's four own rows, found across pages that each walked at most four ids
    expect(withNeedle.flat()).toEqual(["hello", "hello", "hello", "hello"]);
    expect(withNeedle.length).toBeGreaterThan(1);
  });
});

describe("labor-entries and additional-costs (contracts §123.5)", () => {
  it("list and get with their retracted rows, read only", async () => {
    const p = await plant();
    const mia = await tokenFor(p.s, p.mia, "write");
    const labor = await list(p, mia.secret, "labor-entries", "");
    expect(idsOf(labor.body.data)).toEqual(sortedIds("labA1", "labA2")(p));
    const first = (labor.body.data as Array<Record<string, unknown>>).find(
      (r) => r.id === p.ids.labA1,
    ) as Record<string, unknown>;
    expect(first).toMatchObject({
      site_id: p.site,
      work_order_id: p.ids.wo1,
      person_id: p.mia,
      minutes: 60,
      rate_at: 30,
    });
    // the retracted row and the retract are both listed, the cancelled one says by whom
    const costs = await list(p, mia.secret, "additional-costs", "");
    const rows = costs.body.data as Array<Record<string, unknown>>;
    const gone = rows.find((r) => r.id === p.ids.costGone) as Record<string, unknown>;
    expect(gone.retracted_by).toBeTruthy();
    expect(rows.some((r) => r.retracts === p.ids.costGone)).toBe(true);
    expect(rows.length).toBe(3);
    // get, and the filters of the section
    const got = await api(p.s, mia.secret, `additional-costs/${p.ids.costA}`);
    expect(got.status).toBe(200);
    expect((got.body.data as { label: string }).label).toBe("Crane hire");
    expect(
      idsOf((await list(p, mia.secret, "labor-entries", `work_order_id=${p.ids.wo2}`)).body.data),
    ).toEqual(sortedIds("labA2")(p));
    expect(
      idsOf((await list(p, mia.secret, "labor-entries", `person_id=${p.mia}`)).body.data),
    ).toEqual(sortedIds("labA1", "labA2")(p));
    // read only: no POST, PATCH or status, with a write token too
    for (const path of ["labor-entries", "additional-costs"]) {
      const post = await api(p.s, mia.secret, path, { method: "POST", body: { minutes: 5 } });
      expect(post.status, path).toBe(404);
      const patch = await api(p.s, mia.secret, `${path}/${p.ids.costA}`, {
        method: "PATCH",
        body: { label: "x" },
      });
      expect(patch.status, path).toBe(404);
    }
  });

  it("a manager at one site and an operator at another reads the first one's costs only", async () => {
    const p = await plant();
    const zed = await tokenFor(p.s, p.zed);
    const ctx = p.s.runtime.authority.getActor(p.zed);
    expect(ctx).toBeTruthy();
    const matrix = matrixActor(ctx as never);
    expect(roleAt(matrix, p.site)).toBe("manager");
    expect(roleAt(matrix, p.siteB)).toBe("operator");
    // control: the read predicate alone lets zed read the second site's cost rows (they sit on the
    // order zed is assigned to) — it is the money rule that keeps them back
    for (const key of ["labB", "costB"]) {
      const state = p.s.runtime.authority.store.get(
        key === "labB" ? "labor_entry" : "additional_cost",
        p.ids[key] as string,
      );
      expect(state && p.s.runtime.canReadState(ctx as never, state), key).toBe(true);
    }
    const labor = await list(p, zed.secret, "labor-entries", "");
    expect(idsOf(labor.body.data)).toEqual(sortedIds("labA1", "labA2")(p));
    const costs = await list(p, zed.secret, "additional-costs", "");
    expect(idsOf(costs.body.data).includes(p.ids.costB as string)).toBe(false);
    expect(idsOf(costs.body.data).includes(p.ids.costA as string)).toBe(true);
    // the second site's rows are not found, not forbidden: no oracle
    for (const [path, key] of [
      ["labor-entries", "labB"],
      ["additional-costs", "costB"],
    ] as const) {
      expect((await api(p.s, zed.secret, `${path}/${p.ids[key]}`)).status, key).toBe(404);
    }
    // and no filter reaches them
    expect((await list(p, zed.secret, "labor-entries", `site_id=${p.siteB}`)).body.data).toEqual(
      [],
    );
    expect(
      (await list(p, zed.secret, "labor-entries", `work_order_id=${p.ids.woB}`)).body.data,
    ).toEqual([]);
    expect((await list(p, zed.secret, "additional-costs", "q=courier")).body.data).toEqual([]);
    // the work order itself is still zed's (the money rule is about the cost rows)
    expect((await api(p.s, zed.secret, `work-orders/${p.ids.woB}`)).status).toBe(200);
  });

  it("an operator sees no costs at all, a technician those of their site, a manager of the other site only theirs", async () => {
    const p = await plant();
    const olga = await tokenFor(p.s, p.olga);
    const tom = await tokenFor(p.s, p.tom);
    const bea = await tokenFor(p.s, p.bea);
    // Olga is assigned to wo2 and reads its labour row under the read predicate; the money rule keeps it
    const olgaState = p.s.runtime.authority.store.get("labor_entry", p.ids.labA2 as string);
    expect(
      olgaState &&
        p.s.runtime.canReadState(p.s.runtime.authority.getActor(p.olga) as never, olgaState),
    ).toBe(true);
    expect((await list(p, olga.secret, "labor-entries", "")).body.data).toEqual([]);
    expect((await list(p, olga.secret, "additional-costs", "")).body.data).toEqual([]);
    expect((await api(p.s, olga.secret, `labor-entries/${p.ids.labA2}`)).status).toBe(404);
    expect(idsOf((await list(p, tom.secret, "labor-entries", "")).body.data)).toEqual(
      sortedIds("labA1", "labA2")(p),
    );
    expect(idsOf((await list(p, bea.secret, "labor-entries", "")).body.data)).toEqual(
      sortedIds("labB")(p),
    );
    expect(idsOf((await list(p, bea.secret, "additional-costs", "")).body.data)).toEqual(
      sortedIds("costB")(p),
    );
  });

  it("changes mode lists a new cost once, a hidden one never", async () => {
    const p = await plant();
    const zed = await tokenFor(p.s, p.zed);
    const since = (await list(p, zed.secret, "labor-entries", "limit=1")).body.sync_token as string;
    p.s.clock.advance(5);
    const at = p.s.clock.now();
    const fresh = (siteId: string, woKey: string) =>
      rec(
        "labor_entry",
        {
          site_id: siteId,
          work_order_id: p.ids[woKey],
          person_id: p.mia,
          minutes: 10,
          rate_at: 30,
          worked_on: at,
          by: p.mia,
        },
        at,
        "append",
      );
    const visible = fresh(p.site, "wo3");
    const hiddenRow = fresh(p.siteB, "woB");
    await seed(p.s, [visible, hiddenRow]);
    const changes = await list(p, zed.secret, "labor-entries", `changed_since=${since}`);
    expect(idsOf(changes.body.data)).toEqual([visible.entity_id]);
  });
});
