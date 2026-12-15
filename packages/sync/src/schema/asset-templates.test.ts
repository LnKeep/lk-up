// Asset templates through the authority (contracts §85.1): `asset_template_name_taken` — one live
// name per scope, any case — and `asset_template_out_of_scope` — an org-wide template names only
// org-wide procedures, teams (its PM lines) and parts (its BOM lines), a site's template those of
// its site or org-wide ones; its vendor likewise (§96.2). Units, the matrix (a technician writes none), a fast-check property
// over random creates, edits and deletes against a reference model, and §85.2's use: the asset, its
// counter, its PM schedules and its BOM rows in one push, all accepted.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op, OpKind } from "../op.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  pushAccepted,
  SITE_1,
  SITE_2,
  T0,
  type TestNode,
} from "../testkit.ts";

type Scope = typeof SITE_1 | typeof SITE_2 | null;

interface Refs {
  proc: Record<string, string>;
  team: Record<string, string>;
  part: Record<string, string>;
  vendor: Record<string, string>;
}

/** Key of a scope in the refs: a site id, or `org`. */
const k = (s: Scope) => s ?? "org";

async function world(seed: number) {
  const stand = await createStand({ seed });
  const manager = await createTestNode({
    seed: seed + 10,
    actor: actor(`atplmanager${seed}`, "manager", [SITE_1, SITE_2]),
    clock: stand.clock,
  });
  const technician = await createTestNode({
    seed: seed + 20,
    actor: actor(`atpltech${seed}`, "technician", [SITE_1, SITE_2]),
    clock: stand.clock,
  });
  for (const n of [manager, technician]) await enrol(stand, n);
  const tech = technician.actor.actor_id;
  const refs: Refs = { proc: {}, team: {}, part: {}, vendor: {} };
  const ops: Op[] = [];
  for (const site of [SITE_1, SITE_2, null] as Scope[]) {
    const proc = manager.newId();
    const team = manager.newId();
    const part = manager.newId();
    const vendor = manager.newId();
    refs.vendor[k(site)] = vendor;
    refs.proc[k(site)] = proc;
    refs.team[k(site)] = team;
    refs.part[k(site)] = part;
    ops.push(
      await manager.op("procedure", proc, "create", {
        site_id: site,
        title: `Guard check ${k(site)}`,
        checklist: { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] },
      }),
      await manager.op("team", team, "create", {
        site_id: site,
        name: `Mechanics ${k(site)}`,
        member_ids: [tech],
      }),
      await manager.op("part", part, "create", { site_id: site, name: `Bearing ${k(site)}` }),
      await manager.op("vendor", vendor, "create", { site_id: site, name: `Krones ${k(site)}` }),
    );
  }
  stand.clock.advance(1000);
  await pushAccepted(stand.authority, manager, ops);
  const write = async (
    node: TestNode,
    id: string,
    kind: OpKind,
    payload: Record<string, unknown>,
  ) => {
    stand.clock.advance(1000);
    const op = await node.op("asset_template", id, kind, payload);
    const res = await stand.authority.push([op], { node_id: node.node_id });
    return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
  };
  return { stand, manager, technician, refs, write };
}

const line = (extra: Record<string, unknown>) => ({
  title: "Lubricate",
  mode: "fixed",
  interval_count: 1,
  interval_unit: "month",
  ...extra,
});

describe("asset_template_name_taken (contracts §85.1)", () => {
  it("a name is unique among the live asset templates of one scope in any case; a delete frees it", async () => {
    const { stand, manager, technician, write } = await world(8501);
    const tpl = async (name: string, site_id: string | null) => {
      const id = manager.newId();
      return { id, ...(await write(manager, id, "create", { name, site_id })) };
    };
    const first = await tpl("Filler", SITE_1);
    expect(first.accepted).toBe(true);
    expect((await tpl(" filler ", SITE_1)).reason).toBe("asset_template_name_taken");
    expect((await tpl("Filler", SITE_2)).accepted).toBe(true);
    expect((await tpl("Filler", null)).accepted).toBe(true);
    expect((await tpl("FILLER", null)).reason).toBe("asset_template_name_taken");
    const other = await tpl("Capper", SITE_1);
    expect((await write(manager, other.id, "update", { name: "filler" })).reason).toBe(
      "asset_template_name_taken",
    );
    expect((await write(manager, first.id, "update", { name: "Filler" })).accepted).toBe(true);
    expect((await write(manager, first.id, "delete", { deleted_at: T0 })).accepted).toBe(true);
    expect((await tpl("Filler", SITE_1)).accepted).toBe(true);
    // a work order template of the same name is another entity: no clash
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order_template", manager.newId(), "create", {
        name: "Mixer",
        site_id: SITE_1,
      }),
    ]);
    expect((await tpl("Mixer", SITE_1)).accepted).toBe(true);
    // the matrix: a technician writes no asset template
    const byTech = await write(technician, technician.newId(), "create", {
      name: "Mine",
      site_id: SITE_1,
    });
    expect(byTech.reason).toBe("technician may not create asset templates");
  });
});

describe("asset_template_out_of_scope (contracts §85.1)", () => {
  it("an org-wide template names org-wide procedures, teams and parts; a site's names its own or org-wide ones", async () => {
    const { manager, refs, write } = await world(8502);
    let n = 0;
    const tpl = async (site_id: string | null, extra: Record<string, unknown>) => {
      const id = manager.newId();
      n += 1;
      return { id, ...(await write(manager, id, "create", { name: `T${n}`, site_id, ...extra })) };
    };
    const OUT = "asset_template_out_of_scope";
    const orgOnly = {
      pm: [line({ procedure_id: refs.proc.org, team_id: refs.team.org })],
      bom: [{ part_id: refs.part.org, qty: 2 }],
    };
    expect((await tpl(null, orgOnly)).accepted).toBe(true);
    expect((await tpl(null, { pm: [line({ procedure_id: refs.proc[SITE_1] })] })).reason).toBe(OUT);
    expect((await tpl(null, { pm: [line({ team_id: refs.team[SITE_1] })] })).reason).toBe(OUT);
    expect((await tpl(null, { bom: [{ part_id: refs.part[SITE_1], qty: 1 }] })).reason).toBe(OUT);
    const site = await tpl(SITE_1, {
      pm: [
        line({ procedure_id: refs.proc[SITE_1], team_id: refs.team.org }),
        line({ title: "Inspect", procedure_id: refs.proc.org, team_id: refs.team[SITE_1] }),
      ],
      bom: [
        { part_id: refs.part[SITE_1], qty: 2 },
        { part_id: refs.part.org, qty: 1 },
      ],
    });
    expect(site.accepted).toBe(true);
    expect((await tpl(SITE_1, { pm: [line({ procedure_id: refs.proc[SITE_2] })] })).reason).toBe(
      OUT,
    );
    expect((await tpl(SITE_1, { pm: [line({ team_id: refs.team[SITE_2] })] })).reason).toBe(OUT);
    expect((await tpl(SITE_1, { bom: [{ part_id: refs.part[SITE_2], qty: 1 }] })).reason).toBe(OUT);
    // a moved template is judged in its new scope; the same values again pass
    expect((await write(manager, site.id, "update", { site_id: null })).reason).toBe(OUT);
    expect((await write(manager, site.id, "update", { site_id: SITE_2 })).reason).toBe(OUT);
    expect(
      (
        await write(manager, site.id, "update", {
          bom: [
            { part_id: refs.part[SITE_1], qty: 2 },
            { part_id: refs.part.org, qty: 1 },
          ],
          model: "Modulfill",
        })
      ).accepted,
    ).toBe(true);
    expect(
      (await write(manager, site.id, "update", { site_id: null, pm: orgOnly.pm, bom: orgOnly.bom }))
        .accepted,
    ).toBe(true);
    // contracts §96.2: the vendor is in scope like the other references
    expect((await tpl(null, { vendor_id: refs.vendor.org })).accepted).toBe(true);
    expect((await tpl(null, { vendor_id: refs.vendor[SITE_1] })).reason).toBe(OUT);
    const withVendor = await tpl(SITE_2, { vendor_id: refs.vendor[SITE_2] });
    expect(withVendor.accepted).toBe(true);
    expect((await tpl(SITE_2, { vendor_id: refs.vendor.org })).accepted).toBe(true);
    expect((await tpl(SITE_2, { vendor_id: refs.vendor[SITE_1] })).reason).toBe(OUT);
    expect(
      (await write(manager, withVendor.id, "update", { vendor_id: refs.vendor[SITE_1] })).reason,
    ).toBe(OUT);
    expect((await write(manager, withVendor.id, "update", { site_id: SITE_1 })).reason).toBe(OUT);
    expect(
      (await write(manager, withVendor.id, "update", { vendor_id: refs.vendor[SITE_2] })).accepted,
    ).toBe(true);
    // something the authority does not hold is not this invariant's
    expect((await tpl(SITE_1, { bom: [{ part_id: manager.newId(), qty: 1 }] })).accepted).toBe(
      true,
    );
  });
});

describe("asset templates: property (contracts §85.1)", () => {
  it("names stay unique per scope and every template names things in scope, accepted iff the model says so", async () => {
    const scopeArb = fc.constantFrom<Scope>(SITE_1, SITE_2, null);
    const nameArb = fc.constantFrom("Filler", "filler ", "Capper");
    const refArb = fc.option(scopeArb, { nil: undefined });
    const step = fc.oneof(
      fc.record({
        k: fc.constant("create" as const),
        name: nameArb,
        scope: scopeArb,
        proc: refArb,
        team: refArb,
        part: refArb,
        vendor: refArb,
      }),
      fc.record({
        k: fc.constant("edit" as const),
        t: fc.nat({ max: 4 }),
        name: fc.option(nameArb, { nil: undefined }),
        scope: fc.option(scopeArb, { nil: undefined }),
        part: refArb,
        vendor: refArb,
      }),
      fc.record({ k: fc.constant("delete" as const), t: fc.nat({ max: 4 }) }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 1, maxLength: 16 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        async (steps, seed) => {
          const { manager, refs, write } = await world(seed);
          interface Tpl {
            id: string;
            name: string;
            scope: Scope;
            proc: Scope | undefined;
            team: Scope | undefined;
            part: Scope | undefined;
            vendor: Scope | undefined;
            deleted: boolean;
          }
          const tpls: Tpl[] = [];
          const key = (n: string) => n.trim().toLowerCase();
          const taken = (name: string, scope: Scope, except: number) =>
            tpls.some(
              (t, i) =>
                i !== except && !t.deleted && t.scope === scope && key(t.name) === key(name),
            );
          const inScope = (r: Scope | undefined, scope: Scope) =>
            r === undefined || r === null || r === scope;
          const fits = (t: Pick<Tpl, "scope" | "proc" | "team" | "part" | "vendor">) =>
            inScope(t.proc, t.scope) &&
            inScope(t.team, t.scope) &&
            inScope(t.part, t.scope) &&
            inScope(t.vendor, t.scope);
          const vendorOf = (v: Scope | undefined) =>
            v === undefined ? null : (refs.vendor[k(v)] as string);
          const pmOf = (proc: Scope | undefined, team: Scope | undefined) =>
            proc === undefined && team === undefined
              ? null
              : [
                  line({
                    procedure_id: proc === undefined ? null : refs.proc[k(proc)],
                    team_id: team === undefined ? null : refs.team[k(team)],
                  }),
                ];
          const bomOf = (part: Scope | undefined) =>
            part === undefined ? null : [{ part_id: refs.part[k(part)], qty: 1 }];
          for (const s of steps) {
            if (s.k === "create") {
              const id = manager.newId();
              const r = await write(manager, id, "create", {
                name: s.name,
                site_id: s.scope,
                pm: pmOf(s.proc, s.team),
                bom: bomOf(s.part),
                vendor_id: vendorOf(s.vendor),
              });
              const next = { id, ...s, deleted: false };
              const ok = !taken(s.name, s.scope, -1) && fits(next);
              if (r.accepted !== ok) return false;
              if (ok) tpls.push(next);
              continue;
            }
            const i = s.t % Math.max(1, tpls.length);
            const t = tpls[i];
            if (!t) continue;
            if (s.k === "delete") {
              const r = await write(manager, t.id, "delete", { deleted_at: T0 });
              if (!r.accepted) return false;
              t.deleted = true;
              continue;
            }
            if (t.deleted) continue;
            const patch: Record<string, unknown> = {};
            if (s.name !== undefined) patch.name = s.name;
            if (s.scope !== undefined) patch.site_id = s.scope;
            if (s.part !== undefined) patch.bom = bomOf(s.part);
            if (s.vendor !== undefined) patch.vendor_id = vendorOf(s.vendor);
            if (Object.keys(patch).length === 0) continue;
            const r = await write(manager, t.id, "update", patch);
            const next: Tpl = {
              ...t,
              name: s.name ?? t.name,
              scope: s.scope === undefined ? t.scope : s.scope,
              part: s.part === undefined ? t.part : s.part,
              vendor: s.vendor === undefined ? t.vendor : s.vendor,
            };
            const namesChecked = s.name !== undefined || s.scope !== undefined;
            const scopeChanges =
              (s.scope !== undefined && s.scope !== t.scope) ||
              (s.part !== undefined && s.part !== t.part) ||
              (s.vendor !== undefined && s.vendor !== t.vendor);
            const ok =
              (!namesChecked || !taken(next.name, next.scope, i)) && (!scopeChanges || fits(next));
            if (r.accepted !== ok) return false;
            if (ok) tpls[i] = next;
          }
          return true;
        },
      ),
      { numRuns: 40 },
    );
  }, 90_000);
});

describe("an asset from a template in one push (contracts §85.2)", () => {
  it("the asset, its counter, a calendar and a meter schedule and its BOM rows are all accepted", async () => {
    const { stand, manager, refs } = await world(8503);
    const asset = manager.newId();
    const meter = manager.newId();
    const calendar = manager.newId();
    const byMeter = manager.newId();
    const bom = [manager.newId(), manager.newId()];
    stand.clock.advance(1000);
    const ops = [
      await manager.op("asset", asset, "create", { site_id: SITE_1, name: "Filler 2" }),
      await manager.op("meter", meter, "create", {
        site_id: SITE_1,
        asset_id: asset,
        name: "Run hours",
        unit: "h",
        kind: "counter",
      }),
      await manager.op("pm_schedule", calendar, "create", {
        site_id: SITE_1,
        asset_id: asset,
        title: "Lubricate",
        interval_count: 1,
        interval_unit: "month",
        start_at: T0 + 30 * 86_400_000,
        procedure_id: refs.proc[SITE_1],
        team_id: refs.team.org,
      }),
      await manager.op("pm_schedule", byMeter, "create", {
        site_id: SITE_1,
        asset_id: asset,
        title: "Overhaul",
        interval_count: 1,
        interval_unit: "year",
        start_at: T0,
        mode: "meter",
        meter_id: meter,
        meter_interval: 500,
        meter_lead: 0,
      }),
      await manager.op("part_compatibility", bom[0] as string, "create", {
        site_id: SITE_1,
        part_id: refs.part[SITE_1],
        asset_id: asset,
        qty: 2,
      }),
      await manager.op("part_compatibility", bom[1] as string, "create", {
        site_id: SITE_1,
        part_id: refs.part.org,
        asset_id: asset,
        qty: 1,
      }),
    ];
    const res = await stand.authority.push(ops, { node_id: manager.node_id });
    expect(res.rejected).toEqual([]);
    expect(res.accepted).toHaveLength(ops.length);
    const pm = stand.authority.store.get("pm_schedule", byMeter);
    expect(pm?.cls === "editable" ? pm.fields.meter_id : null).toBe(meter);
  });
});
