// Vendors through the authority (contracts §84): `vendor_name_taken` — a name is unique among the
// live vendors of one scope, any case, and a delete frees it; `vendor_out_of_scope` — an asset or
// a part names a live vendor of its own site or an org-wide one, an org-wide part only an org-wide
// vendor; the same values again pass. Units and a model-based property (fast-check) over random
// creates, renames, moves and deletes.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op, OpKind } from "../op.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  SITE_1,
  SITE_2,
  type Stand,
  type TestNode,
} from "../testkit.ts";
import { VENDOR_NAME_TAKEN, VENDOR_OUT_OF_SCOPE } from "./vendors.ts";

interface World {
  stand: Stand;
  manager: TestNode;
  technician: TestNode;
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed });
  const node = (name: string, role: "manager" | "technician", n: number) =>
    createTestNode({
      seed: seed + n,
      actor: actor(`${name}${seed}`, role, [SITE_1, SITE_2]),
      clock: stand.clock,
    });
  const manager = await node("vndmanager", "manager", 10);
  const technician = await node("vndtech", "technician", 20);
  for (const n of [manager, technician]) await enrol(stand, n);
  return { stand, manager, technician };
}

async function push(stand: Stand, node: TestNode, op: Op) {
  stand.clock.advance(1000);
  const res = await stand.authority.push([op], { node_id: node.node_id });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
}

async function write(
  w: World,
  entity: string,
  id: string,
  kind: OpKind,
  payload: Record<string, unknown>,
) {
  return push(w.stand, w.manager, await w.manager.op(entity, id, kind, payload));
}

async function vendor(w: World, name: string, site_id: string | null) {
  const id = w.manager.newId();
  return { id, ...(await write(w, "vendor", id, "create", { name, site_id })) };
}

describe("vendors (contracts §84)", () => {
  it("a name is unique among the live vendors of one scope in any case; a delete frees it", async () => {
    const w = await world(8401);
    const first = await vendor(w, "Acme", SITE_1);
    expect(first.accepted).toBe(true);
    expect((await vendor(w, " ACME ", SITE_1)).reason).toBe(VENDOR_NAME_TAKEN);
    expect((await vendor(w, "Acme", SITE_2)).accepted).toBe(true);
    expect((await vendor(w, "Acme", null)).accepted).toBe(true);
    expect((await vendor(w, "acme", null)).reason).toBe(VENDOR_NAME_TAKEN);
    const other = await vendor(w, "Bolt Co", SITE_1);
    expect((await write(w, "vendor", other.id, "update", { name: "acme" })).reason).toBe(
      VENDOR_NAME_TAKEN,
    );
    expect(
      (await write(w, "vendor", other.id, "update", { site_id: null, name: "Acme" })).reason,
    ).toBe(VENDOR_NAME_TAKEN);
    expect((await write(w, "vendor", first.id, "update", { name: "Acme" })).accepted).toBe(true);
    expect((await write(w, "vendor", first.id, "delete", { deleted_at: 1 })).accepted).toBe(true);
    expect((await vendor(w, "Acme", SITE_1)).accepted).toBe(true);
    // the matrix: a technician writes no vendor
    const byTech = await push(
      w.stand,
      w.technician,
      await w.technician.op("vendor", w.technician.newId(), "create", {
        name: "Mine",
        site_id: SITE_1,
      }),
    );
    expect(byTech.reason).toBe("technician may not create vendors");
  });

  it("an asset or a part names a live vendor of its site or an org-wide one; an org-wide part only an org-wide one", async () => {
    const w = await world(8402);
    const v1 = (await vendor(w, "Site one", SITE_1)).id;
    const v2 = (await vendor(w, "Site two", SITE_2)).id;
    const vOrg = (await vendor(w, "Everywhere", null)).id;
    const asset = async (site_id: string, vendor_id: string | null) => {
      const id = w.manager.newId();
      return {
        id,
        ...(await write(w, "asset", id, "create", {
          site_id,
          name: "Press",
          vendor_id,
          warranty_until: 1_900_000_000_000,
          service_contract: "Annual service",
        })),
      };
    };
    const a1 = await asset(SITE_1, v1);
    expect(a1.accepted).toBe(true);
    expect((await asset(SITE_1, vOrg)).accepted).toBe(true);
    expect((await asset(SITE_1, v2)).reason).toBe(VENDOR_OUT_OF_SCOPE);
    expect((await asset(SITE_1, w.manager.newId())).reason).toBe("fk_missing: vendor_id");
    // a move to the other site with this site's vendor is refused; with the vendor too it passes
    expect((await write(w, "asset", a1.id, "update", { site_id: SITE_2 })).reason).toBe(
      VENDOR_OUT_OF_SCOPE,
    );
    expect(
      (await write(w, "asset", a1.id, "update", { site_id: SITE_2, vendor_id: v2 })).accepted,
    ).toBe(true);
    // parts: a site's part names its site's or an org-wide vendor; an org-wide part only org-wide
    const part = async (site_id: string | null, vendor_id: string | null) => {
      const id = w.manager.newId();
      return {
        id,
        ...(await write(w, "part", id, "create", { site_id, name: "Belt", vendor_id })),
      };
    };
    expect((await part(SITE_1, v1)).accepted).toBe(true);
    expect((await part(SITE_1, vOrg)).accepted).toBe(true);
    expect((await part(SITE_2, v1)).reason).toBe(VENDOR_OUT_OF_SCOPE);
    expect((await part(null, v1)).reason).toBe(VENDOR_OUT_OF_SCOPE);
    const orgPart = await part(null, vOrg);
    expect(orgPart.accepted).toBe(true);
    const sitePart = await part(SITE_1, v1);
    expect((await write(w, "part", sitePart.id, "update", { site_id: null })).reason).toBe(
      VENDOR_OUT_OF_SCOPE,
    );
    // a deleted vendor: not on a new record, not as a change; the same value again passes
    expect((await write(w, "vendor", v1, "delete", { deleted_at: 1 })).accepted).toBe(true);
    expect((await asset(SITE_1, v1)).reason).toBe("parent_deleted: vendor");
    const a3 = await asset(SITE_2, v2);
    expect((await write(w, "asset", a3.id, "update", { vendor_id: v1 })).reason).toBe(
      VENDOR_OUT_OF_SCOPE,
    );
    expect((await write(w, "part", sitePart.id, "update", { vendor_id: v1 })).accepted).toBe(true);
    expect((await write(w, "part", sitePart.id, "update", { name: "Belt B" })).accepted).toBe(true);
  });

  it("property: names stay unique per scope and every asset's vendor is in scope, accepted iff the model says so", async () => {
    type Scope = typeof SITE_1 | typeof SITE_2 | null;
    const scopeArb = fc.constantFrom<Scope>(SITE_1, SITE_2, null);
    const nameArb = fc.constantFrom("Acme", " acme", "Bolt");
    const step = fc.oneof(
      fc.record({ k: fc.constant("vendor" as const), name: nameArb, scope: scopeArb }),
      fc.record({
        k: fc.constant("edit" as const),
        v: fc.nat({ max: 5 }),
        name: fc.option(nameArb, { nil: undefined }),
        scope: fc.option(scopeArb, { nil: undefined }),
      }),
      fc.record({ k: fc.constant("delete" as const), v: fc.nat({ max: 5 }) }),
      fc.record({
        k: fc.constant("asset" as const),
        v: fc.nat({ max: 5 }),
        site: fc.constantFrom(SITE_1, SITE_2),
      }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 1, maxLength: 20 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        async (steps, seed) => {
          const w = await world(seed);
          interface V {
            id: string;
            name: string;
            scope: Scope;
            deleted: boolean;
          }
          const vs: V[] = [];
          const key = (n: string) => n.trim().toLowerCase();
          const taken = (name: string, scope: Scope, except: number) =>
            vs.some(
              (v, i) =>
                i !== except && !v.deleted && v.scope === scope && key(v.name) === key(name),
            );
          for (const s of steps) {
            if (s.k === "vendor") {
              const r = await vendor(w, s.name, s.scope);
              const ok = !taken(s.name, s.scope, -1);
              if (r.accepted !== ok) return false;
              if (ok) vs.push({ id: r.id, name: s.name, scope: s.scope, deleted: false });
              continue;
            }
            const i = s.v % Math.max(1, vs.length);
            const v = vs[i];
            if (!v) continue;
            if (s.k === "asset") {
              const id = w.manager.newId();
              const r = await write(w, "asset", id, "create", {
                site_id: s.site,
                name: "Press",
                vendor_id: v.id,
              });
              const expected = v.deleted
                ? "parent_deleted: vendor"
                : v.scope === null || v.scope === s.site
                  ? null
                  : VENDOR_OUT_OF_SCOPE;
              if (r.reason !== expected) return false;
              continue;
            }
            if (s.k === "delete") {
              const r = await write(w, "vendor", v.id, "delete", { deleted_at: 1 });
              if (!r.accepted) return false;
              v.deleted = true;
              continue;
            }
            if (v.deleted) continue;
            const patch: Record<string, unknown> = {};
            if (s.name !== undefined) patch.name = s.name;
            if (s.scope !== undefined) patch.site_id = s.scope;
            if (Object.keys(patch).length === 0) continue;
            const r = await write(w, "vendor", v.id, "update", patch);
            const next: V = {
              ...v,
              name: s.name ?? v.name,
              scope: s.scope === undefined ? v.scope : s.scope,
            };
            const ok = !taken(next.name, next.scope, i);
            if (r.accepted !== ok) return false;
            if (ok) vs[i] = next;
          }
          return true;
        },
      ),
      { numRuns: 60 },
    );
  }, 60_000);
});
