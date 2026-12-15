// Contracts §101.7: the vendor document reminder's window, recipients and ids, on a store built by
// hand. The sweep itself (07:00 per site, once a day, restarts, muted, restores) is in
// notify.test.ts.

import type { EntityState } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { RuleContext } from "./notify-rules.ts";
import { vendorDocDrafts, vendorDocIds } from "./vendor-docs.ts";

const DATE = "2026-10-02";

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

/**
 * A plant: site A (Ann the technician, Mia the manager who is a technician at B, Al the admin) and
 * site B (Bo the manager); a vendor of A, one of B and an org-wide one.
 */
function plant() {
  const store = new Store();
  const site = store.editable("site", { name: "Plant 1", timezone: "America/Los_Angeles" });
  const other = store.editable("site", { name: "Warehouse", timezone: "Asia/Tokyo" });
  const person = (name: string, roles: Record<string, string>) => {
    const id = store.editable("person", { name });
    for (const [site_id, role] of Object.entries(roles)) {
      store.editable("membership", { person_id: id, site_id, role });
    }
    return id;
  };
  const ann = person("Ann", { [site]: "technician" });
  const mia = person("Mia", { [site]: "manager", [other]: "technician" });
  const al = person("Al", { [site]: "admin" });
  const bo = person("Bo", { [other]: "manager" });
  const acme = store.editable("vendor", { site_id: site, name: "Acme Electric" });
  const boltB = store.editable("vendor", { site_id: other, name: "Bolt Co" });
  const global = store.editable("vendor", { site_id: null, name: "Global Bearings" });
  const doc = (
    vendor_id: string,
    valid_until: string | null,
    extra: Record<string, unknown> = {},
  ) => {
    const v = store.ctx().get("vendor", vendor_id);
    return store.editable("vendor_document", {
      vendor_id,
      site_id: v?.cls === "editable" ? (v.fields.site_id ?? null) : null,
      kind: "insurance",
      title: "Certificate of insurance",
      valid_until,
      ...extra,
    });
  };
  return { store, site, other, ann, mia, al, bo, acme, boltB, global, doc };
}

describe("vendor document reminders (contracts §101.7)", () => {
  it("30 days before valid_until: the managers and admins at the vendor's site, opening the vendor", () => {
    const p = plant();
    const d = p.doc(p.acme, "2026-10-20");
    const drafts = vendorDocDrafts(p.site, DATE, p.store.ctx());
    expect(drafts.map((x) => x.person_id).sort()).toEqual([p.al, p.mia].sort());
    for (const x of drafts) {
      expect(x).toMatchObject({
        kind: "vendor_document_expiring",
        entity: "vendor",
        entity_id: p.acme,
        params: {
          vendor: "Acme Electric",
          document: "Certificate of insurance",
          until: "2026-10-20",
        },
      });
      expect(x.id).toBe(vendorDocIds(d, "2026-10-20", x.person_id).notification);
      expect(x.op_id).toBe(vendorDocIds(d, "2026-10-20", x.person_id).op);
    }
    // site B's sweep says nothing about A's vendor (Mia is only a technician there anyway)
    expect(vendorDocDrafts(p.other, DATE, p.store.ctx())).toEqual([]);
  });

  it("an org-wide vendor's document reaches every site's managers; the ids carry no site", () => {
    const p = plant();
    p.doc(p.global, "2026-10-10");
    const a = vendorDocDrafts(p.site, DATE, p.store.ctx());
    const b = vendorDocDrafts(p.other, DATE, p.store.ctx());
    expect(a.map((x) => x.person_id).sort()).toEqual([p.al, p.mia].sort());
    expect(b.map((x) => x.person_id)).toEqual([p.bo]);
    // B's vendor: B's manager only
    const q = plant();
    q.doc(q.boltB, "2026-10-10");
    expect(vendorDocDrafts(q.site, DATE, q.store.ctx())).toEqual([]);
    expect(vendorDocDrafts(q.other, DATE, q.store.ctx()).map((x) => x.person_id)).toEqual([q.bo]);
  });

  it("the window: today up to 30 days ahead; an expired, open-ended or later document says nothing", () => {
    const p = plant();
    p.doc(p.acme, "2026-11-01"); // 30 days: yes
    expect(vendorDocDrafts(p.site, DATE, p.store.ctx())).toHaveLength(2);
    const q = plant();
    q.doc(q.acme, "2026-11-02"); // 31 days
    q.doc(q.acme, "2026-10-01", { kind: "license" }); // expired yesterday
    q.doc(q.acme, null, { kind: "tax_form" }); // does not expire
    expect(vendorDocDrafts(q.site, DATE, q.store.ctx())).toEqual([]);
    const today = plant();
    today.doc(today.acme, DATE); // the last valid day is today: still a reminder
    expect(vendorDocDrafts(today.site, DATE, today.store.ctx())).toHaveLength(2);
  });

  it("a renewal silences the old document; deleted documents and vendors say nothing", () => {
    const p = plant();
    p.doc(p.acme, "2026-10-20");
    p.doc(p.acme, "2027-10-20");
    expect(vendorDocDrafts(p.site, DATE, p.store.ctx())).toEqual([]);
    // another kind is its own: the licence still reminds
    p.doc(p.acme, "2026-10-15", { kind: "license", title: "Electrical licence" });
    expect(vendorDocDrafts(p.site, DATE, p.store.ctx()).map((x) => x.params?.document)).toEqual([
      "Electrical licence",
      "Electrical licence",
    ]);
    const q = plant();
    q.doc(q.acme, "2026-10-20", { deleted_at: 1 });
    const gone = q.store.editable("vendor", { site_id: q.site, name: "Gone", deleted_at: 1 });
    q.doc(gone, "2026-10-20");
    expect(vendorDocDrafts(q.site, DATE, q.store.ctx())).toEqual([]);
  });

  it("ids are fixed per document, date and person: a written reminder is not proposed again, a moved date is a new one", () => {
    const p = plant();
    const d = p.doc(p.acme, "2026-10-20");
    const first = vendorDocDrafts(p.site, DATE, p.store.ctx());
    expect(vendorDocDrafts(p.site, DATE, p.store.ctx())).toEqual(first);
    for (const x of first) p.store.editable("notification", { person_id: x.person_id }, x.id);
    expect(vendorDocDrafts(p.site, DATE, p.store.ctx())).toEqual([]);
    expect(vendorDocDrafts(p.site, "2026-10-03", p.store.ctx())).toEqual([]);
    // the vendor moved the date: a new reminder with new ids
    const ctx = p.store.ctx();
    const state = ctx.get("vendor_document", d);
    if (state?.cls === "editable") state.fields.valid_until = "2026-10-25";
    const moved = vendorDocDrafts(p.site, DATE, ctx);
    expect(moved).toHaveLength(2);
    expect(moved.every((x) => !first.some((f) => f.id === x.id))).toBe(true);
  });

  it("property: every deciding document 0–30 days ahead is told to each lead of the site, exactly once", () => {
    const arbDay = fc.integer({ min: -5, max: 40 });
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            vendor: fc.constantFrom("acme", "boltB", "global"),
            kind: fc.constantFrom("insurance", "license"),
            days: fc.option(arbDay, { nil: null }),
          }),
          { maxLength: 6 },
        ),
        (rows) => {
          const p = plant();
          const day = (n: number) => new Date(Date.UTC(2026, 9, 2 + n)).toISOString().slice(0, 10);
          for (const r of rows) {
            p.doc(p[r.vendor], r.days === null ? null : day(r.days), { kind: r.kind });
          }
          const drafts = vendorDocDrafts(p.site, DATE, p.store.ctx());
          // oracle: per (vendor, kind) of A's reach, the longest document; within 0–30 days
          const best = new Map<string, number | null>();
          for (const r of rows) {
            if (r.vendor === "boltB") continue;
            const key = `${r.vendor}|${r.kind}`;
            const held = best.get(key);
            if (held === undefined) best.set(key, r.days);
            else if (held !== null && (r.days === null || r.days > held)) best.set(key, r.days);
          }
          const due = [...best.values()].filter((d) => d !== null && d >= 0 && d <= 30).length;
          const ids = new Set(drafts.map((x) => x.id));
          return drafts.length === due * 2 && ids.size === drafts.length;
        },
      ),
      { numRuns: 300 },
    );
  });
});
