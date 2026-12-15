// Org-wide parts through the authority (contracts §76): `part_code_taken` — an org-wide part's
// code is never another part's, in any case, and a site's part never takes an org-wide code;
// `part_scope_has_other_sites` — an org-wide part goes to one site only while every live movement
// and compatibility row of it is there; the numbering skips a code either rule would refuse; an
// org-wide part fits a machine of any site and is consumed from each site's storeroom by the role
// at the movement's site. Units and properties (fast-check) over random sequences of ops.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op } from "../op.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  pushAccepted,
  SITE_1,
  SITE_2,
  type Stand,
  type TestNode,
} from "../testkit.ts";
import { partCodeKey, partOtherSites } from "./parts.ts";

interface World {
  stand: Stand;
  manager: TestNode;
  techA: TestNode;
  techB: TestNode;
  rooms: Record<string, string>;
  assets: Record<string, string>;
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed, systemWrites: true });
  const node = (name: string, role: "manager" | "technician", sites: string[], n: number) =>
    createTestNode({
      seed: seed + n,
      actor: actor(`${name}${seed}`, role, sites),
      clock: stand.clock,
    });
  const manager = await node("owpmanager", "manager", [SITE_1, SITE_2], 10);
  const techA = await node("owptecha", "technician", [SITE_1], 20);
  const techB = await node("owptechb", "technician", [SITE_2], 30);
  for (const n of [manager, techA, techB]) await enrol(stand, n);
  const { system } = stand;
  const rooms = { [SITE_1]: system.newId(), [SITE_2]: system.newId() };
  const assets = { [SITE_1]: manager.newId(), [SITE_2]: manager.newId() };
  await pushAccepted(stand.authority, system, [
    await system.op("storeroom", rooms[SITE_1] as string, "create", { site_id: SITE_1 }),
    await system.op("storeroom", rooms[SITE_2] as string, "create", { site_id: SITE_2 }),
  ]);
  await pushAccepted(stand.authority, manager, [
    await manager.op("asset", assets[SITE_1] as string, "create", {
      site_id: SITE_1,
      name: "Press A",
    }),
    await manager.op("asset", assets[SITE_2] as string, "create", {
      site_id: SITE_2,
      name: "Press B",
    }),
  ]);
  return { stand, manager, techA, techB, rooms, assets };
}

async function push(stand: Stand, node: TestNode, op: Op) {
  stand.clock.advance(1000);
  const res = await stand.authority.push([op], { node_id: node.node_id });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
}

function fieldsOf(w: World, id: string): Record<string, unknown> {
  const s = w.stand.authority.store.get("part", id);
  return s?.cls === "editable" ? s.fields : {};
}

async function part(w: World, site: string | null, extra: Record<string, unknown> = {}) {
  const id = w.manager.newId();
  const r = await push(
    w.stand,
    w.manager,
    await w.manager.op("part", id, "create", { site_id: site, name: "Bearing 6204", ...extra }),
  );
  return { id, ...r };
}

function movement(w: World, by: TestNode, partId: string, site: string, extra = {}) {
  return by.op("inventory_movement", by.newId(), "append", {
    site_id: site,
    part_id: partId,
    storeroom_id: w.rooms[site],
    delta: -1,
    reason: "consumption",
    ...extra,
  });
}

describe("part_code_taken (contracts §76.3)", () => {
  it("an org-wide code is nobody else's, in any case; two sites may still share a code", async () => {
    const w = await world(760);
    expect((await part(w, SITE_1, { code: "BRG-1" })).accepted).toBe(true);
    // another site's part with the same code: as before §76
    expect((await part(w, SITE_2, { code: "BRG-1" })).accepted).toBe(true);
    // an org-wide part with that code, in any case: refused
    expect((await part(w, null, { code: "brg-1 " })).reason).toBe("part_code_taken");
    const org = await part(w, null, { code: "SHARED-9" });
    expect(org.accepted).toBe(true);
    // a site's part never takes an org-wide code
    expect((await part(w, SITE_1, { code: "Shared-9" })).reason).toBe("part_code_taken");
    const site = await part(w, SITE_2, { code: "B-2" });
    let r = await push(
      w.stand,
      w.manager,
      await w.manager.op("part", site.id, "update", { code: "shared-9" }),
    );
    expect(r.reason).toBe("part_code_taken");
    // making a site's part org-wide while another site holds its code: refused
    r = await push(
      w.stand,
      w.manager,
      await w.manager.op("part", site.id, "update", { code: "BRG-1" }),
    );
    expect(r.reason).toBe("duplicate_code");
    const one = await part(w, SITE_1, { code: "ONLY-1" });
    r = await push(
      w.stand,
      w.manager,
      await w.manager.op("part", one.id, "update", { site_id: null }),
    );
    expect(r.accepted).toBe(true);
    expect(fieldsOf(w, one.id).site_id).toBeNull();
    const dup = (await part(w, SITE_1, { code: "TWICE" })).id;
    await part(w, SITE_2, { code: "twice" });
    r = await push(
      w.stand,
      w.manager,
      await w.manager.op("part", dup, "update", { site_id: null }),
    );
    expect(r.reason).toBe("part_code_taken");
    // a removed part keeps its code, as in the site index
    const gone = await part(w, SITE_1, { code: "GONE-1" });
    await push(w.stand, w.manager, await w.manager.op("part", gone.id, "delete", {}));
    expect((await part(w, null, { code: "gone-1" })).reason).toBe("part_code_taken");
  });

  it("the numbering gives an org-wide part the organization's next free code (one counter, §44)", async () => {
    const w = await world(761);
    // an imported site part already holds the first number
    expect((await part(w, SITE_2, { code: "p-0001" })).accepted).toBe(true);
    const org = await part(w, null);
    expect(org.accepted).toBe(true);
    expect(fieldsOf(w, org.id).code).toBe("P-0002");
    const site = await part(w, SITE_1);
    expect(fieldsOf(w, site.id).code).toBe("P-0003");
  });

  it("whatever parts arrive, no code is shared across scopes with an org-wide part, and an op is refused exactly then", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            what: fc.constantFrom("create", "code", "scope"),
            site: fc.constantFrom<string | null>(SITE_1, SITE_2, null),
            code: fc.constantFrom("P-1", "p-1", "P-2", "Q-3"),
            pick: fc.nat(),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        async (steps) => {
          const w = await world(770);
          const ids: string[] = [];
          for (const s of steps) {
            const others = (except: string) =>
              [...w.stand.authority.store.scan("part")].filter((p) => p.entity_id !== except);
            const clash = (except: string, site: string | null, code: string) =>
              others(except).some((p) => {
                const pSite = (p.fields.site_id as string | null) ?? null;
                if (site !== null && pSite === site && p.fields.code === code) return true;
                if (site !== null && pSite !== null) return false;
                return partCodeKey(p.fields.code) === partCodeKey(code);
              });
            if (s.what === "create" || ids.length === 0) {
              const id = w.manager.newId();
              const expected = !clash(id, s.site, s.code);
              const r = await push(
                w.stand,
                w.manager,
                await w.manager.op("part", id, "create", {
                  site_id: s.site,
                  name: "P",
                  code: s.code,
                }),
              );
              expect(r.accepted).toBe(expected);
              if (r.accepted) ids.push(id);
              continue;
            }
            const id = ids[s.pick % ids.length] as string;
            const now = fieldsOf(w, id);
            const payload = s.what === "code" ? { code: s.code } : { site_id: s.site };
            const site = s.what === "scope" ? s.site : ((now.site_id as string | null) ?? null);
            const code = s.what === "code" ? s.code : (now.code as string);
            const r = await push(
              w.stand,
              w.manager,
              await w.manager.op("part", id, "update", payload),
            );
            expect(r.accepted).toBe(!clash(id, site, code));
          }
          const all = [...w.stand.authority.store.scan("part")];
          for (const a of all) {
            for (const b of all) {
              if (a.entity_id >= b.entity_id) continue;
              if (a.fields.site_id != null && b.fields.site_id != null) continue;
              if (partCodeKey(a.fields.code) === partCodeKey(b.fields.code)) return false;
            }
          }
          return true;
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe("an org-wide part across sites (contracts §76.2, §76.4)", () => {
  it("technicians of two sites consume it from their own storerooms; it fits a machine of any site", async () => {
    const w = await world(762);
    const org = await part(w, null);
    expect(org.accepted).toBe(true);
    let r = await push(w.stand, w.techA, await movement(w, w.techA, org.id, SITE_1));
    expect(r.accepted).toBe(true);
    r = await push(w.stand, w.techB, await movement(w, w.techB, org.id, SITE_2));
    expect(r.accepted).toBe(true);
    // a technician of A never takes from B's storeroom
    r = await push(w.stand, w.techA, await movement(w, w.techA, org.id, SITE_2));
    expect(r.reason).toBe("inventory_movement row is outside the actor's sites");
    // the technician reads it, writes nothing on the record
    r = await push(w.stand, w.techB, await w.techB.op("part", org.id, "update", { name: "x" }));
    expect(r.reason).toBe("technician may not update part");
    // the row sits on the machine's site, never elsewhere
    r = await push(
      w.stand,
      w.manager,
      await w.manager.op("part_compatibility", w.manager.newId(), "create", {
        site_id: SITE_1,
        part_id: org.id,
        asset_id: w.assets[SITE_2],
      }),
    );
    expect(r.reason).toBe("compatibility_site_mismatch");
    // fits machines of both sites; the row sits on the machine's site
    for (const site of [SITE_1, SITE_2]) {
      r = await push(
        w.stand,
        w.manager,
        await w.manager.op("part_compatibility", w.manager.newId(), "create", {
          site_id: site,
          part_id: org.id,
          asset_id: w.assets[site],
        }),
      );
      expect(r.accepted).toBe(true);
    }
    // a site's part still fits only its own site's machines
    const site = await part(w, SITE_1);
    r = await push(
      w.stand,
      w.manager,
      await w.manager.op("part_compatibility", w.manager.newId(), "create", {
        site_id: SITE_2,
        part_id: site.id,
        asset_id: w.assets[SITE_2],
      }),
    );
    expect(r.reason).toBe("compatibility_site_mismatch");
  });

  it("goes back to one site only when every live movement and compatibility row is there", async () => {
    const w = await world(763);
    const org = await part(w, null);
    const m2 = await movement(w, w.techB, org.id, SITE_2);
    await push(w.stand, w.techB, m2);
    await push(w.stand, w.techA, await movement(w, w.techA, org.id, SITE_1));
    const toSite1 = async () =>
      push(w.stand, w.manager, await w.manager.op("part", org.id, "update", { site_id: SITE_1 }));
    expect((await toSite1()).reason).toBe("part_scope_has_other_sites");
    expect(partOtherSites((e) => w.stand.authority.store.scan(e), org.id, SITE_1)).toEqual([
      SITE_2,
    ]);
    // retracting B's consumption (a manager's correction) leaves only A's
    let r = await push(
      w.stand,
      w.manager,
      await w.manager.op("inventory_movement", w.manager.newId(), "retract", {
        site_id: SITE_2,
        part_id: org.id,
        storeroom_id: w.rooms[SITE_2],
        delta: -1,
        reason: "consumption",
        retracts: m2.entity_id,
      }),
    );
    expect(r.accepted).toBe(true);
    // a compatibility row on B holds it too, until it is removed
    const fit = w.manager.newId();
    await push(
      w.stand,
      w.manager,
      await w.manager.op("part_compatibility", fit, "create", {
        site_id: SITE_2,
        part_id: org.id,
        asset_id: w.assets[SITE_2],
      }),
    );
    expect((await toSite1()).reason).toBe("part_scope_has_other_sites");
    r = await push(w.stand, w.manager, await w.manager.op("part_compatibility", fit, "delete", {}));
    expect(r.accepted).toBe(true);
    expect((await toSite1()).accepted).toBe(true);
    expect(fieldsOf(w, org.id).site_id).toBe(SITE_1);
    // and org-wide again: nothing moves, nothing to check
    r = await push(
      w.stand,
      w.manager,
      await w.manager.op("part", org.id, "update", { site_id: null }),
    );
    expect(r.accepted).toBe(true);
    // a move between two sites stays as before §76 (not this invariant's)
    const site = await part(w, SITE_1);
    await push(w.stand, w.techA, await movement(w, w.techA, site.id, SITE_1));
    r = await push(
      w.stand,
      w.manager,
      await w.manager.op("part", site.id, "update", { site_id: SITE_2 }),
    );
    expect(r.accepted).toBe(true);
  });

  it("property: an accepted org-wide → site change never leaves a live movement or compatibility row elsewhere", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            what: fc.constantFrom("use", "fit", "unfit", "scope"),
            site: fc.constantFrom(SITE_1, SITE_2),
            toOrg: fc.boolean(),
          }),
          { minLength: 1, maxLength: 10 },
        ),
        async (steps) => {
          const w = await world(780);
          const org = await part(w, null);
          const fits: Array<{ id: string; site: string }> = [];
          for (const s of steps) {
            const scope = (fieldsOf(w, org.id).site_id as string | null) ?? null;
            if (s.what === "use") {
              const by = s.site === SITE_1 ? w.techA : w.techB;
              await push(w.stand, by, await movement(w, by, org.id, s.site));
            } else if (s.what === "fit") {
              const id = w.manager.newId();
              const r = await push(
                w.stand,
                w.manager,
                await w.manager.op("part_compatibility", id, "create", {
                  site_id: s.site,
                  part_id: org.id,
                  asset_id: w.assets[s.site],
                }),
              );
              // a site's part fits only its own site's machines; one live row per machine
              const twice = fits.some((f) => f.site === s.site);
              expect(r.accepted).toBe((scope === null || scope === s.site) && !twice);
              if (r.accepted) fits.push({ id, site: s.site });
            } else if (s.what === "unfit" && fits.length > 0) {
              const id = (fits.shift() as { id: string }).id;
              await push(
                w.stand,
                w.manager,
                await w.manager.op("part_compatibility", id, "delete", {}),
              );
            } else if (s.what === "scope") {
              const target = s.toOrg ? null : s.site;
              const elsewhere =
                target !== null && scope === null
                  ? partOtherSites((e) => w.stand.authority.store.scan(e), org.id, target)
                  : [];
              const r = await push(
                w.stand,
                w.manager,
                await w.manager.op("part", org.id, "update", { site_id: target }),
              );
              expect(r.accepted).toBe(elsewhere.length === 0);
              if (!r.accepted) expect(r.reason).toBe("part_scope_has_other_sites");
            }
          }
          return true;
        },
      ),
      { numRuns: 25 },
    );
  });
});
