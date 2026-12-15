// Vendor prices and documents through the authority (contracts §101): `vendor_part_out_of_scope` —
// an offer sits in its part's scope (a site's part: its site; an org-wide part: the organization
// or one site) with a live vendor of that scope; `vendor_part_duplicate` — one live offer per part,
// vendor and scope; `vendor_part_preferred_taken` — one live preferred offer per part and scope,
// «Make preferred» as one `writeMany` (unmark, then mark); `vendor_document_out_of_scope` — a
// document in its vendor's scope. Units and a model-based property (fast-check).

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
import {
  VENDOR_DOCUMENT_OUT_OF_SCOPE,
  VENDOR_PART_DUPLICATE,
  VENDOR_PART_OUT_OF_SCOPE,
  VENDOR_PART_PREFERRED_TAKEN,
} from "./vendor-parts.ts";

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
  const manager = await node("vpmanager", "manager", 10);
  const technician = await node("vptech", "technician", 20);
  for (const n of [manager, technician]) await enrol(stand, n);
  return { stand, manager, technician };
}

async function push(stand: Stand, node: TestNode, ops: Op[]) {
  stand.clock.advance(1000);
  const res = await stand.authority.push(ops, { node_id: node.node_id });
  return {
    accepted: res.accepted.length === ops.length,
    reason: res.rejected[0]?.reason ?? null,
  };
}

async function write(
  w: World,
  entity: string,
  id: string,
  kind: OpKind,
  payload: Record<string, unknown>,
) {
  return push(w.stand, w.manager, [await w.manager.op(entity, id, kind, payload)]);
}

async function create(w: World, entity: string, payload: Record<string, unknown>) {
  const id = w.manager.newId();
  return { id, ...(await write(w, entity, id, "create", payload)) };
}

async function setup(w: World) {
  const v1 = (await create(w, "vendor", { name: "Site one", site_id: SITE_1 })).id;
  const v2 = (await create(w, "vendor", { name: "Site two", site_id: SITE_2 })).id;
  const vOrg = (await create(w, "vendor", { name: "Everywhere", site_id: null })).id;
  const p1 = (await create(w, "part", { name: "Belt", site_id: SITE_1 })).id;
  const pOrg = (await create(w, "part", { name: "Bearing", site_id: null })).id;
  return { v1, v2, vOrg, p1, pOrg };
}

const offer = (w: World, part_id: string, vendor_id: string, site_id: string | null, extra = {}) =>
  create(w, "vendor_part", { part_id, vendor_id, site_id, unit_price: 12.5, ...extra });

describe("vendor prices (contracts §101.1–101.2)", () => {
  it("an offer sits in its part's scope with a live vendor of that scope", async () => {
    const w = await world(10101);
    const { v1, v2, vOrg, p1, pOrg } = await setup(w);
    // a site's part: only its own site, with that site's vendor or an org-wide one
    expect((await offer(w, p1, v1, SITE_1)).accepted).toBe(true);
    expect((await offer(w, p1, vOrg, SITE_1)).accepted).toBe(true);
    expect((await offer(w, p1, v2, SITE_1)).reason).toBe(VENDOR_PART_OUT_OF_SCOPE);
    expect((await offer(w, p1, v2, SITE_2)).reason).toBe(VENDOR_PART_OUT_OF_SCOPE);
    expect((await offer(w, p1, vOrg, null)).reason).toBe(VENDOR_PART_OUT_OF_SCOPE);
    // an org-wide part: the organization with an org-wide vendor, or a site with its own or org-wide
    expect((await offer(w, pOrg, vOrg, null)).accepted).toBe(true);
    expect((await offer(w, pOrg, v1, null)).reason).toBe(VENDOR_PART_OUT_OF_SCOPE);
    const atTwo = await offer(w, pOrg, v2, SITE_2);
    expect(atTwo.accepted).toBe(true);
    expect((await offer(w, pOrg, v1, SITE_2)).reason).toBe(VENDOR_PART_OUT_OF_SCOPE);
    expect((await offer(w, pOrg, vOrg, SITE_1)).accepted).toBe(true);
    // a part or vendor that is not there is the FK's
    expect((await offer(w, p1, w.manager.newId(), SITE_1)).reason).toBe("fk_missing: vendor_id");
    // a deleted vendor: not on a new offer; an edit of the price of an old one still passes
    const kept = await offer(w, p1, v1, SITE_1, { vendor_part_no: "X" });
    expect(kept.reason).toBe(VENDOR_PART_DUPLICATE);
    const existing = (await offer(w, pOrg, v1, SITE_1)).id;
    expect((await write(w, "vendor", v1, "delete", { deleted_at: 1 })).accepted).toBe(true);
    expect((await offer(w, p1, v1, SITE_1)).reason).toBe("parent_deleted: vendor");
    expect((await write(w, "vendor_part", existing, "update", { unit_price: 13 })).accepted).toBe(
      true,
    );
    // moving an offer to a scope its vendor is not in
    expect((await write(w, "vendor_part", atTwo.id, "update", { site_id: SITE_1 })).reason).toBe(
      VENDOR_PART_OUT_OF_SCOPE,
    );
    expect((await write(w, "vendor_part", atTwo.id, "update", { site_id: SITE_2 })).accepted).toBe(
      true,
    );
    // the matrix: a technician writes no offer
    const byTech = await push(w.stand, w.technician, [
      await w.technician.op("vendor_part", w.technician.newId(), "create", {
        part_id: p1,
        vendor_id: vOrg,
        site_id: SITE_1,
      }),
    ]);
    expect(byTech.reason).toBe("technician may not create vendor_part");
  });

  it("one offer per part, vendor and scope; one preferred per part and scope; Make preferred is one write", async () => {
    const w = await world(10102);
    const { v1, vOrg, p1, pOrg } = await setup(w);
    const a = await offer(w, p1, v1, SITE_1, { preferred: true });
    expect(a.accepted).toBe(true);
    expect((await offer(w, p1, v1, SITE_1)).reason).toBe(VENDOR_PART_DUPLICATE);
    const b = await offer(w, p1, vOrg, SITE_1, { preferred: true });
    expect(b.reason).toBe(VENDOR_PART_PREFERRED_TAKEN);
    const b2 = await offer(w, p1, vOrg, SITE_1);
    expect(b2.accepted).toBe(true);
    expect((await write(w, "vendor_part", b2.id, "update", { preferred: true })).reason).toBe(
      VENDOR_PART_PREFERRED_TAKEN,
    );
    // «Make preferred»: unmark the old, mark the new, in one push
    const swap = await push(w.stand, w.manager, [
      await w.manager.op("vendor_part", a.id, "update", { preferred: false }),
      await w.manager.op("vendor_part", b2.id, "update", { preferred: true }),
    ]);
    expect(swap).toEqual({ accepted: true, reason: null });
    // other scopes of an org-wide part each have their own preferred
    expect((await offer(w, pOrg, vOrg, null, { preferred: true })).accepted).toBe(true);
    expect((await offer(w, pOrg, vOrg, SITE_1, { preferred: true })).accepted).toBe(true);
    expect((await offer(w, pOrg, v1, SITE_1, { preferred: true })).reason).toBe(
      VENDOR_PART_PREFERRED_TAKEN,
    );
    // a delete frees both places
    expect((await write(w, "vendor_part", b2.id, "delete", { deleted_at: 1 })).accepted).toBe(true);
    expect((await write(w, "vendor_part", a.id, "update", { preferred: true })).accepted).toBe(
      true,
    );
    expect((await offer(w, p1, vOrg, SITE_1)).accepted).toBe(true);
    // a deleted vendor's preferred offer no longer holds the place
    const c = (await offer(w, pOrg, v1, SITE_1)).id;
    const vX = (await create(w, "vendor", { name: "Gone", site_id: SITE_1 })).id;
    const gone = (await offer(w, p1, vX, SITE_1)).id;
    expect(gone).toBeTruthy();
    expect(c).toBeTruthy();
    await write(w, "vendor_part", a.id, "update", { preferred: false });
    expect((await write(w, "vendor_part", gone, "update", { preferred: true })).accepted).toBe(
      true,
    );
    expect((await write(w, "vendor", vX, "delete", { deleted_at: 1 })).accepted).toBe(true);
    expect((await write(w, "vendor_part", a.id, "update", { preferred: true })).accepted).toBe(
      true,
    );
  });

  it("property: accepted iff the model says so; never two live offers of one part, vendor and scope, nor two preferred", async () => {
    type Scope = typeof SITE_1 | typeof SITE_2 | null;
    const scopeArb = fc.constantFrom<Scope>(SITE_1, SITE_2, null);
    const step = fc.oneof(
      fc.record({
        k: fc.constant("offer" as const),
        part: fc.nat({ max: 1 }),
        vendor: fc.nat({ max: 2 }),
        scope: scopeArb,
        preferred: fc.boolean(),
      }),
      fc.record({ k: fc.constant("mark" as const), o: fc.nat({ max: 9 }), value: fc.boolean() }),
      fc.record({ k: fc.constant("move" as const), o: fc.nat({ max: 9 }), scope: scopeArb }),
      fc.record({ k: fc.constant("delete" as const), o: fc.nat({ max: 9 }) }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 1, maxLength: 16 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        async (steps, seed) => {
          const w = await world(seed);
          const { v1, v2, vOrg, p1, pOrg } = await setup(w);
          const parts: Array<[string, Scope]> = [
            [p1, SITE_1],
            [pOrg, null],
          ];
          const vendors: Array<[string, Scope]> = [
            [v1, SITE_1],
            [v2, SITE_2],
            [vOrg, null],
          ];
          interface O {
            id: string;
            part: number;
            vendor: number;
            scope: Scope;
            preferred: boolean;
            deleted: boolean;
          }
          const os: O[] = [];
          const fits = (part: number, vendor: number, scope: Scope) => {
            const ps = parts[part]?.[1] ?? null;
            const vs = vendors[vendor]?.[1] ?? null;
            if (ps !== null && scope !== ps) return false;
            return vs === null || vs === scope;
          };
          const clash = (o: Omit<O, "id" | "deleted">, except: number) => {
            for (const [i, x] of os.entries()) {
              if (i === except || x.deleted || x.part !== o.part || x.scope !== o.scope) continue;
              if (x.vendor === o.vendor) return VENDOR_PART_DUPLICATE;
              if (o.preferred && x.preferred) return VENDOR_PART_PREFERRED_TAKEN;
            }
            return null;
          };
          for (const s of steps) {
            if (s.k === "offer") {
              const [partId] = parts[s.part] ?? [];
              const [vendorId] = vendors[s.vendor] ?? [];
              const r = await offer(w, String(partId), String(vendorId), s.scope, {
                preferred: s.preferred,
              });
              const o = { part: s.part, vendor: s.vendor, scope: s.scope, preferred: s.preferred };
              const expected = !fits(s.part, s.vendor, s.scope)
                ? VENDOR_PART_OUT_OF_SCOPE
                : clash(o, -1);
              if (r.reason !== expected) return false;
              if (expected === null) os.push({ id: r.id, ...o, deleted: false });
              continue;
            }
            if (os.length === 0) continue;
            const i = s.o % os.length;
            const o = os[i] as O;
            if (s.k === "delete") {
              const r = await write(w, "vendor_part", o.id, "delete", { deleted_at: 1 });
              if (!r.accepted) return false;
              o.deleted = true;
              continue;
            }
            if (s.k === "mark") {
              const r = await write(w, "vendor_part", o.id, "update", { preferred: s.value });
              const expected = o.deleted ? null : clash({ ...o, preferred: s.value }, i);
              if (r.reason !== expected) return false;
              if (expected === null) o.preferred = s.value;
              continue;
            }
            const r = await write(w, "vendor_part", o.id, "update", { site_id: s.scope });
            const same = s.scope === o.scope;
            const expected = o.deleted
              ? null
              : same
                ? clash(o, i)
                : !fits(o.part, o.vendor, s.scope)
                  ? VENDOR_PART_OUT_OF_SCOPE
                  : clash({ ...o, scope: s.scope }, i);
            if (r.reason !== expected) return false;
            if (expected === null) o.scope = s.scope;
          }
          // the state: no two live offers of one part, vendor and scope; no two preferred
          const live = os.filter((o) => !o.deleted);
          const keys = new Set(live.map((o) => `${o.part}|${o.vendor}|${o.scope}`));
          const pref = live.filter((o) => o.preferred).map((o) => `${o.part}|${o.scope}`);
          return keys.size === live.length && new Set(pref).size === pref.length;
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe("vendor documents (contracts §101.6)", () => {
  it("a document sits in its vendor's scope; a scope change carries it in one write", async () => {
    const w = await world(10103);
    const { v1, vOrg } = await setup(w);
    const doc = (vendor_id: string, site_id: string | null) =>
      create(w, "vendor_document", {
        vendor_id,
        site_id,
        kind: "insurance",
        title: "Certificate of insurance",
        valid_until: "2027-03-12",
      });
    const d1 = await doc(v1, SITE_1);
    expect(d1.accepted).toBe(true);
    expect((await doc(v1, SITE_2)).reason).toBe(VENDOR_DOCUMENT_OUT_OF_SCOPE);
    expect((await doc(v1, null)).reason).toBe(VENDOR_DOCUMENT_OUT_OF_SCOPE);
    expect((await doc(vOrg, null)).accepted).toBe(true);
    expect((await doc(vOrg, SITE_1)).reason).toBe(VENDOR_DOCUMENT_OUT_OF_SCOPE);
    // an edit of the date passes; a move alone is refused
    expect(
      (await write(w, "vendor_document", d1.id, "update", { valid_until: "2028-01-01" })).accepted,
    ).toBe(true);
    expect((await write(w, "vendor_document", d1.id, "update", { site_id: null })).reason).toBe(
      VENDOR_DOCUMENT_OUT_OF_SCOPE,
    );
    // the vendor form's scope change: the vendor and its documents in one push
    const move = await push(w.stand, w.manager, [
      await w.manager.op("vendor", v1, "update", { site_id: null }),
      await w.manager.op("vendor_document", d1.id, "update", { site_id: null }),
    ]);
    expect(move).toEqual({ accepted: true, reason: null });
    // the date must be a real one
    expect(
      (await write(w, "vendor_document", d1.id, "update", { valid_until: "2027-02-30" })).accepted,
    ).toBe(false);
  });
});
