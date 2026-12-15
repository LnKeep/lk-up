// Contracts §84.3: the warranty reminder — who is told (the role at the asset's site, `roleAt`),
// when (within 30 days of `warranty_until`, not after), the derived ids (a replay or a second run
// proposes nothing new, a moved date is a new reminder) on a store built by hand; then the sweep
// through the real runtime: 07:00 site time, once a day, a restart and a muted import silent, a
// restore with the journal telling nobody again.

import { type Actor, ROLES, type Role, roleAt, ulid } from "@lkup/schema";
import { ClientNode, type EditableState, type EntityState, generateKeyPair } from "@lkup/sync";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { actorOf, type RuleContext, siteClock } from "./notify-rules.ts";
import { serverPolicies } from "./policies.ts";
import {
  clientFor,
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  type TestClient,
  type TestServer,
} from "./testkit.ts";
import {
  WARRANTY_REMIND_DAYS,
  warrantiesEnding,
  warrantyDrafts,
  warrantyEndingSoon,
  warrantyIds,
} from "./warranty.ts";

const ZONE = "America/Los_Angeles";
/** 2026-10-02 08:00 in Los Angeles (PDT, UTC−7). */
const NOW = Date.UTC(2026, 9, 2, 15, 0);
const DAY = 86_400_000;

class Store {
  private readonly rows = new Map<string, Map<string, EntityState>>();
  private n = 0;

  editable(entity: string, fields: Record<string, unknown>, id = `${entity}-${++this.n}`): string {
    let t = this.rows.get(entity);
    if (!t) {
      t = new Map();
      this.rows.set(entity, t);
    }
    t.set(id, { cls: "editable", entity, entity_id: id, fields, _clocks: {} });
    return id;
  }

  ctx(): RuleContext {
    return {
      get: (entity, id) => this.rows.get(entity)?.get(id),
      scan: (entity) => this.rows.get(entity)?.values() ?? [],
      creatorOf: () => null,
      systemActorId: "SYSTEM",
    };
  }
}

function plant() {
  const store = new Store();
  const site = store.editable("site", { name: "Plant 1", timezone: ZONE });
  const other = store.editable("site", { name: "Warehouse", timezone: "Asia/Tokyo" });
  return { store, site, other };
}

function person(store: Store, name: string, roles: Record<string, Role>): string {
  const id = store.editable("person", { name });
  for (const [site_id, role] of Object.entries(roles)) {
    store.editable("membership", { person_id: id, site_id, role });
  }
  return id;
}

describe("the warranty reminder's drafts (contracts §84.3)", () => {
  it("within 30 days of the end and not after; once per asset, date and person; a moved date is a new one", () => {
    const { store, site, other } = plant();
    const mia = person(store, "Mia", { [site]: "manager" });
    person(store, "Tom", { [site]: "technician" });
    const until = NOW + 12 * DAY;
    const press = store.editable("asset", {
      site_id: site,
      name: "Press",
      code: "A-0007",
      warranty_until: until,
    });
    store.editable("asset", { site_id: site, name: "Far", warranty_until: NOW + 31 * DAY });
    store.editable("asset", { site_id: site, name: "Ended", warranty_until: NOW - 1 });
    store.editable("asset", { site_id: site, name: "None" });
    store.editable("asset", {
      site_id: site,
      name: "Gone",
      warranty_until: until,
      deleted_at: NOW,
    });
    store.editable("asset", { site_id: other, name: "Elsewhere", warranty_until: until });

    const ids = warrantyIds(press, until, mia);
    expect(warrantyDrafts(site, NOW, store.ctx())).toEqual([
      {
        id: ids.notification,
        op_id: ids.op,
        person_id: mia,
        kind: "warranty_ending",
        entity: "asset",
        entity_id: press,
        params: { asset: "Press", number: "A-0007", until: siteClock(until, ZONE).date },
      },
    ]);
    expect(warrantiesEnding(site, NOW, store.ctx())).toBe(1);
    // the same ids every time; a written one is left out
    expect(warrantyIds(press, until, mia)).toEqual(ids);
    expect(ids.notification).not.toBe(ids.op);
    store.editable("notification", { person_id: mia, kind: "warranty_ending" }, ids.notification);
    expect(warrantyDrafts(site, NOW, store.ctx())).toEqual([]);
    // a moved date is another reminder
    const a = store.ctx().get("asset", press);
    if (a?.cls === "editable") a.fields.warranty_until = until + DAY;
    const moved = warrantyDrafts(site, NOW, store.ctx());
    expect(moved.map((d) => d.id)).toEqual([warrantyIds(press, until + DAY, mia).notification]);
  });

  it("the window: exactly 30 days ahead counts, a millisecond more does not, the end itself does", () => {
    expect(warrantyEndingSoon(NOW + WARRANTY_REMIND_DAYS * DAY, NOW)).toBe(true);
    expect(warrantyEndingSoon(NOW + WARRANTY_REMIND_DAYS * DAY + 1, NOW)).toBe(false);
    expect(warrantyEndingSoon(NOW, NOW)).toBe(true);
    expect(warrantyEndingSoon(NOW - 1, NOW)).toBe(false);
  });

  it("goes to the people whose role at the asset's site is manager or admin (property, roleAt)", () => {
    const roleOrNone = fc.option(fc.constantFrom(...ROLES), { nil: undefined });
    fc.assert(
      fc.property(
        fc.array(fc.tuple(roleOrNone, roleOrNone, fc.boolean()), { minLength: 1, maxLength: 6 }),
        fc.integer({ min: -2, max: 40 }),
        (people, days) => {
          const { store, site, other } = plant();
          const until = NOW + days * DAY;
          store.editable("asset", { site_id: site, name: "A", warranty_until: until });
          store.editable("asset", { site_id: other, name: "B", warranty_until: until });
          const ids: string[] = [];
          people.forEach(([atSite, atOther, deleted], i) => {
            const roles: Record<string, Role> = {};
            if (atSite) roles[site] = atSite;
            if (atOther) roles[other] = atOther;
            const id = person(store, `P${i}`, roles);
            if (deleted) {
              const p = store.ctx().get("person", id);
              if (p?.cls === "editable") p.fields.deleted_at = 1;
            }
            ids.push(id);
          });
          const ctx = store.ctx();
          const soon = days >= 0 && days <= WARRANTY_REMIND_DAYS;
          for (const s of [site, other]) {
            const got = warrantyDrafts(s, NOW, ctx)
              .map((d) => d.person_id)
              .sort();
            const expected = soon
              ? ids
                  .filter((id) => {
                    const p = ctx.get("person", id);
                    if (p?.cls !== "editable" || p.fields.deleted_at) return false;
                    const actor: Actor | null = actorOf(ctx, id);
                    const role = actor ? roleAt(actor, s) : null;
                    return role === "manager" || role === "admin";
                  })
                  .sort()
              : [];
            expect(got).toEqual(expected);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});

// ----- through the runtime -----

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

async function phone(s: TestServer, code: string): Promise<TestClient> {
  const keys = await generateKeyPair();
  const node = new ClientNode({
    node_id: ulid(),
    keys,
    policies: serverPolicies().policies,
    clock: s.clock,
  });
  const res = await s.app.request("/api/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      node: { node_id: node.node_id, public_key: keys.publicKeyB64, kind: "phone" },
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    token: string;
    person_id: string;
    role: Role;
    site_ids: string[];
  };
  node.signIn(body.person_id);
  return clientFor(s, node, body);
}

async function write(
  s: TestServer,
  client: TestClient,
  input: Parameters<ClientNode["localWrite"]>[0],
): Promise<string> {
  s.clock.advance(1000);
  const op = await client.node.localWrite(input);
  const out = await client.sync();
  expect(out.push?.rejected ?? []).toEqual([]);
  await s.runtime.notifier.idle();
  return op.entity_id;
}

function reminders(s: TestServer): EditableState[] {
  const out: EditableState[] = [];
  for (const st of s.runtime.authority.store.scan("notification")) {
    if (st.cls === "editable" && st.fields.kind === "warranty_ending") out.push(st);
  }
  return out.sort((a, b) => a.entity_id.localeCompare(b.entity_id));
}

/** The first instant after `from` at `hh:mm` in `zone` (minute steps). */
function nextLocal(from: number, zone: string, hh: number, mm: number): number {
  let t = Math.ceil(from / 60_000) * 60_000;
  for (let i = 0; i < 2 * 24 * 60; i++, t += 60_000) {
    if (siteClock(t, zone).minutes === hh * 60 + mm) return t;
  }
  throw new Error("no such minute");
}

describe("the warranty sweep (contracts §84.3)", () => {
  it("at 07:00 site time to the site's managers and admins, once; a restart and a second run add nothing; a moved date reminds again", async () => {
    const s = await createTestServer();
    servers.push(s);
    const admin = await phone(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const manager = await phone(s, (await inviteFor(admin, "Mia Manager", "manager", site)).code);
    const tom = await phone(s, (await inviteFor(admin, "Tom Tech", "technician", site)).code);
    for (const c of [admin, manager, tom]) await c.sync();

    // before 07:00 the next day nothing is swept
    s.clock.set(nextLocal(s.clock.now() + 3_600_000, ZONE, 6, 0));
    const vendor = await write(s, manager, {
      entity: "vendor",
      kind: "create",
      payload: { site_id: site, name: "Acme", phone: "+1 555 0100" },
    });
    const asset = await write(s, manager, {
      entity: "asset",
      kind: "create",
      payload: {
        site_id: site,
        name: "Press",
        vendor_id: vendor,
        warranty_until: s.clock.now() + 20 * DAY,
      },
    });
    expect(await s.runtime.notifier.runWarranty()).toBe(0);

    s.clock.set(nextLocal(s.clock.now(), ZONE, 7, 30));
    expect(await s.runtime.notifier.runWarranty()).toBe(2);
    await s.runtime.notifier.idle();
    expect(
      reminders(s)
        .map((n) => n.fields.person_id)
        .sort(),
    ).toEqual([admin.person_id, manager.person_id].sort());
    expect(reminders(s)[0]?.fields).toMatchObject({ entity: "asset", entity_id: asset });
    expect(await s.runtime.notifier.runWarranty()).toBe(0);

    // the next day: the same reminders' ids, nothing new
    s.clock.set(nextLocal(s.clock.now() + 3_600_000, ZONE, 7, 30));
    expect(await s.runtime.notifier.runWarranty()).toBe(0);

    // the manager moves the date: a new reminder the next morning
    await write(s, manager, {
      entity: "asset",
      entity_id: asset,
      kind: "update",
      payload: { warranty_until: s.clock.now() + 25 * DAY },
    });
    s.clock.set(nextLocal(s.clock.now() + 3_600_000, ZONE, 7, 30));
    expect(await s.runtime.notifier.runWarranty()).toBe(2);
    await s.runtime.notifier.idle();
    expect(reminders(s)).toHaveLength(4);

    // a restart the same day writes nothing new
    const again = await s.reopen();
    servers.push(again);
    expect(await again.runtime.notifier.runWarranty()).toBe(0);
    expect(reminders(again)).toHaveLength(4);
    expect(tom.person_id).not.toBe(manager.person_id);
  });

  it("muted says nothing and keeps the day; a restore with the journal tells nobody again", async () => {
    const s = await createTestServer();
    servers.push(s);
    const admin = await phone(s, FIRST_INVITE);
    const site = mainSiteId(s);
    await admin.sync();
    const snapshot = s.runtime.snapshot();
    await write(s, admin, {
      entity: "asset",
      kind: "create",
      payload: { site_id: site, name: "Oven", warranty_until: s.clock.now() + 3 * DAY },
    });
    s.clock.set(nextLocal(s.clock.now() + 3_600_000, ZONE, 7, 30));
    s.runtime.notifier.mute(true);
    expect(await s.runtime.notifier.runWarranty()).toBe(0);
    s.runtime.notifier.mute(false);
    expect(await s.runtime.notifier.runWarranty()).toBe(1);
    await s.runtime.notifier.idle();
    expect(reminders(s)).toHaveLength(1);

    // contracts §1: a restore re-commits the journal through recovery, silently
    s.runtime.journal.exportNow();
    const restored = await s.runtime.restore({ file: snapshot.file, journal: true });
    expect("epoch" in restored).toBe(true);
    await s.runtime.notifier.idle();
    expect(reminders(s)).toHaveLength(1);
    expect(await s.runtime.notifier.runWarranty()).toBe(0);
    expect(reminders(s)).toHaveLength(1);
  });
});
