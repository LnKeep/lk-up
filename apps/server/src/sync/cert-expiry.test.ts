// Contracts §87.2: the certification reminder's window, recipients and ids, on a store built by
// hand. The sweep itself (07:00 per site, once a day, restarts and restores) is in notify.test.ts.

import type { EntityState } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CERT_REMIND_DAYS,
  certExpiryDrafts,
  certExpiryIds,
  daysUntil,
  decidesSkill,
} from "./cert-expiry.ts";
import type { RuleContext } from "./notify-rules.ts";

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

/** A plant: site A (Ann the technician, Mia the manager, Al the admin) and site B (Bo). */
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
  const forklift = store.editable("skill", { site_id: null, name: "Forklift" });
  const cert = (
    person_id: string,
    valid_until: string | null,
    extra: Record<string, unknown> = {},
  ) =>
    store.editable("person_certification", {
      person_id,
      skill_id: forklift,
      valid_until,
      ...extra,
    });
  return { store, site, other, ann, mia, al, bo, forklift, cert };
}

describe("certification reminders (contracts §87.2)", () => {
  it("30 days before valid_until: the person (no name) and the site's managers and admins (with it)", () => {
    const p = plant();
    const c = p.cert(p.ann, "2026-10-20");
    const drafts = certExpiryDrafts(p.site, DATE, p.store.ctx());
    expect(drafts.map((d) => [d.person_id, d.params]).sort()).toEqual(
      [
        [p.al, { skill: "Forklift", until: "2026-10-20", name: "Ann" }],
        [p.ann, { skill: "Forklift", until: "2026-10-20" }],
        [p.mia, { skill: "Forklift", until: "2026-10-20", name: "Ann" }],
      ].sort(),
    );
    for (const d of drafts) {
      expect(d).toMatchObject({
        kind: "certification_expiring",
        entity: "person",
        entity_id: p.ann,
      });
      expect(d.id).toBe(certExpiryIds(c, "2026-10-20", d.person_id).notification);
      expect(d.op_id).toBe(certExpiryIds(c, "2026-10-20", d.person_id).op);
    }
    // another site's sweep does not tell about Ann (she is not its person)
    expect(certExpiryDrafts(p.other, DATE, p.store.ctx())).toEqual([]);
  });

  it("the window: today up to 30 days ahead; an expired, open-ended or later one says nothing", () => {
    const p = plant();
    p.cert(p.ann, "2026-11-01"); // 30 days: yes
    expect(certExpiryDrafts(p.site, DATE, p.store.ctx())).toHaveLength(3);
    const q = plant();
    q.cert(q.ann, "2026-11-02"); // 31 days: not yet
    q.cert(q.mia, "2026-10-01"); // expired yesterday: nothing
    q.cert(q.al, null); // does not expire
    expect(certExpiryDrafts(q.site, DATE, q.store.ctx())).toEqual([]);
    const today = plant();
    today.cert(today.ann, DATE); // the last valid day is today: still a reminder
    expect(certExpiryDrafts(today.site, DATE, today.store.ctx())).toHaveLength(3);
    expect(daysUntil(DATE, "2026-11-01")).toBe(CERT_REMIND_DAYS);
  });

  it("a renewal silences the old certificate; deleted certificates, skills and people say nothing", () => {
    const p = plant();
    const old = p.cert(p.ann, "2026-10-20");
    const renewed = p.cert(p.ann, "2029-10-20");
    const ctx = p.store.ctx();
    const state = (id: string) => ctx.get("person_certification", id);
    expect(decidesSkill(ctx, state(old) as never)).toBe(false);
    expect(decidesSkill(ctx, state(renewed) as never)).toBe(true);
    expect(certExpiryDrafts(p.site, DATE, ctx)).toEqual([]);

    const q = plant();
    q.cert(q.ann, "2026-10-20", { deleted_at: 1 });
    const gone = q.store.editable("skill", { site_id: null, name: "Old", deleted_at: 1 });
    q.store.editable("person_certification", {
      person_id: q.ann,
      skill_id: gone,
      valid_until: "2026-10-20",
    });
    const left = q.store.editable("person", { name: "Left", deleted_at: 1 });
    q.store.editable("membership", { person_id: left, site_id: q.site, role: "technician" });
    q.cert(left, "2026-10-20");
    expect(certExpiryDrafts(q.site, DATE, q.store.ctx())).toEqual([]);
  });

  it("ids are fixed per certification, date and person: a second sweep proposes nothing new, a moved date is a new reminder", () => {
    const p = plant();
    const c = p.cert(p.ann, "2026-10-20");
    const first = certExpiryDrafts(p.site, DATE, p.store.ctx());
    for (const d of first) p.store.editable("notification", { kind: d.kind }, d.id);
    expect(certExpiryDrafts(p.site, DATE, p.store.ctx())).toEqual([]);
    expect(certExpiryDrafts(p.site, "2026-10-03", p.store.ctx())).toEqual([]);
    // the date moves: new ids, a new reminder
    p.store.editable(
      "person_certification",
      { person_id: p.ann, skill_id: p.forklift, valid_until: "2026-10-25" },
      c,
    );
    const moved = certExpiryDrafts(p.site, DATE, p.store.ctx());
    expect(moved).toHaveLength(3);
    expect(moved.every((d) => !first.some((f) => f.id === d.id))).toBe(true);
  });

  it("property: every draft is a deciding, live certificate 0–30 days ahead, and once written the sweep proposes nothing", () => {
    const arbDay = fc.integer({ min: -40, max: 60 });
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            who: fc.constantFrom("ann", "mia", "al", "bo") as fc.Arbitrary<
              "ann" | "mia" | "al" | "bo"
            >,
            day: fc.option(arbDay, { nil: null }),
            deleted: fc.boolean(),
          }),
          { maxLength: 8 },
        ),
        (certs) => {
          const p = plant();
          const at = (d: number) =>
            new Date(Date.UTC(2026, 9, 2) + d * 86_400_000).toISOString().slice(0, 10);
          for (const c of certs) {
            p.cert(p[c.who], c.day === null ? null : at(c.day), c.deleted ? { deleted_at: 1 } : {});
          }
          const ctx = p.store.ctx();
          const drafts = [p.site, p.other].flatMap((s) => certExpiryDrafts(s, DATE, ctx));
          for (const d of drafts) {
            const until = d.params.until as string;
            const days = daysUntil(DATE, until);
            if (days < 0 || days > CERT_REMIND_DAYS) return false;
          }
          for (const d of drafts) p.store.editable("notification", { kind: d.kind }, d.id);
          return [p.site, p.other].every(
            (s) => certExpiryDrafts(s, DATE, p.store.ctx()).length === 0,
          );
        },
      ),
      { numRuns: 300 },
    );
  });
});
