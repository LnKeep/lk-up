// GL codes and budgets through the authority (contracts §122.8): `gl_code_taken` — a key unique
// within reach, an inactive code counting; `gl_code_scope_fixed`; `gl_code_out_of_scope` — a
// category, a purchase order line, a cost and a budget name a code of their own scope, a category
// an org-wide one; `fk_missing: gl_code_id`; an inactive code accepted on a cost; `budget_duplicate`
// and `budget_key_fixed`; the matrix (a code is never deleted, a technician writes neither; review M4:
// an org-wide code and a category's `gl_code_id` are administrators' only). Old
// phones (≤ build 24): a patch that names no `gl_code_id` never touches it, in either delivery
// order, and a PO line's quantity update keeps its override. And a model-based property: two
// managers' random budget writes leave at most one live row per key, and each is refused exactly
// when the oracle says duplicate, key change or out of scope.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op, OpKind } from "../op.ts";
import {
  actor,
  createStand,
  createTestNode,
  createWo,
  enrol,
  pushAccepted,
  SITE_1,
  SITE_2,
  type Stand,
  type TestNode,
} from "../testkit.ts";
import {
  BUDGET_DUPLICATE,
  BUDGET_KEY_FIXED,
  GL_CODE_OUT_OF_SCOPE,
  GL_CODE_SCOPE_FIXED,
  GL_CODE_TAKEN,
} from "./budgets.ts";
import { PO_NOT_DRAFT } from "./purchasing.ts";

interface World {
  stand: Stand;
  /** An administrator (of both sites): the only one who writes an org-wide code and a category's code. */
  admin: TestNode;
  /** A second administrator: «the other phone» of the first. */
  admin2: TestNode;
  /** A manager of both sites. */
  manager: TestNode;
  /** A second manager of both sites: «the other phone». */
  other: TestNode;
  /** A technician of site 1. */
  tech: TestNode;
  /** The storeroom of site 1 (the server's; a purchase order line receives into one). */
  room1: string;
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed, systemWrites: true });
  const node = (
    name: string,
    role: "admin" | "manager" | "technician",
    sites: string[],
    n: number,
  ) =>
    createTestNode({
      seed: seed + n,
      actor: actor(`${name}${seed}`, role, sites),
      clock: stand.clock,
    });
  const admin = await node("gladmin", "admin", [SITE_1, SITE_2], 8);
  const admin2 = await node("gladmin2", "admin", [SITE_1, SITE_2], 9);
  const manager = await node("glmanager", "manager", [SITE_1, SITE_2], 10);
  const other = await node("glother", "manager", [SITE_1, SITE_2], 11);
  const tech = await node("gltech", "technician", [SITE_1], 20);
  for (const n of [admin, admin2, manager, other, tech]) await enrol(stand, n);
  const room1 = stand.system.newId();
  await pushAccepted(stand.authority, stand.system, [
    await stand.system.op("storeroom", room1, "create", {
      site_id: SITE_1,
      name: "Main",
      code: "MAIN",
    }),
  ]);
  stand.clock.advance(1000);
  return { stand, admin, admin2, manager, other, tech, room1 };
}

async function push(w: World, node: TestNode, ops: Op[]) {
  w.stand.clock.advance(1000);
  const res = await w.stand.authority.push(ops, { node_id: node.node_id });
  return {
    accepted: res.rejected.length === 0 && res.accepted.length === ops.length,
    reason: res.rejected[0]?.reason ?? null,
  };
}

async function write(
  w: World,
  node: TestNode,
  entity: string,
  id: string,
  kind: OpKind,
  payload: Record<string, unknown>,
) {
  return push(w, node, [await node.op(entity, id, kind, payload)]);
}

async function create(
  w: World,
  entity: string,
  payload: Record<string, unknown>,
  node: TestNode = w.manager,
) {
  const id = node.newId();
  return { id, ...(await write(w, node, entity, id, "create", payload)) };
}

/** An org-wide code is an administrator's to write, a site's code its manager's (review M4). */
const code = (w: World, c: string, site_id: string | null, extra = {}) =>
  create(
    w,
    "gl_code",
    { site_id, code: c, name: `Code ${c}`, ...extra },
    site_id === null ? w.admin : w.manager,
  );

const fieldsOf = (w: World, entity: string, id: string) => {
  const s = w.stand.authority.store.get(entity, id);
  return s?.cls === "editable" ? s.fields : null;
};

describe("GL codes (contracts §122.1, §122.8)", () => {
  it("a key is unique within reach: trimmed, any case, org-wide against every site, an inactive code counting", async () => {
    const w = await world(12201);
    const one = await code(w, "6100", SITE_1);
    expect(one.accepted).toBe(true);
    // the same key in the same site, spaced or in another case
    expect((await code(w, "6100", SITE_1)).reason).toBe(GL_CODE_TAKEN);
    expect((await code(w, " 6100 ", SITE_1)).reason).toBe(GL_CODE_TAKEN);
    const letters = await code(w, "A-1", SITE_1);
    expect(letters.accepted).toBe(true);
    expect((await code(w, "a-1", SITE_1)).reason).toBe(GL_CODE_TAKEN);
    // another site may hold the key; an org-wide code may not, and no site may beside an org-wide one
    expect((await code(w, "6100", SITE_2)).accepted).toBe(true);
    expect((await code(w, "6100", null)).reason).toBe(GL_CODE_TAKEN);
    expect((await code(w, "7000", null)).accepted).toBe(true);
    expect((await code(w, "7000", SITE_1)).reason).toBe(GL_CODE_TAKEN);
    expect((await code(w, "7000", SITE_2)).reason).toBe(GL_CODE_TAKEN);
    // an inactive code still holds its key
    expect(
      (await write(w, w.manager, "gl_code", one.id, "update", { active: false })).accepted,
    ).toBe(true);
    expect((await code(w, "6100", SITE_1)).reason).toBe(GL_CODE_TAKEN);
    expect((await code(w, "6100", null)).reason).toBe(GL_CODE_TAKEN);
  });

  it("an update writing the code is judged; the same code again and a rename pass", async () => {
    const w = await world(12202);
    const a = await code(w, "6100", SITE_1);
    const b = await code(w, "6200", SITE_1);
    const elsewhere = await code(w, "6100", SITE_2);
    expect(a.accepted && b.accepted && elsewhere.accepted).toBe(true);
    expect((await write(w, w.manager, "gl_code", b.id, "update", { code: "6100" })).reason).toBe(
      GL_CODE_TAKEN,
    );
    expect((await write(w, w.manager, "gl_code", b.id, "update", { code: " 6100 " })).reason).toBe(
      GL_CODE_TAKEN,
    );
    // its own code again (a form resend) and a rename of the name alone
    expect((await write(w, w.manager, "gl_code", b.id, "update", { code: "6200" })).accepted).toBe(
      true,
    );
    expect(
      (await write(w, w.manager, "gl_code", b.id, "update", { name: "Spare parts" })).accepted,
    ).toBe(true);
    expect((await write(w, w.manager, "gl_code", b.id, "update", { code: "6250" })).accepted).toBe(
      true,
    );
    expect(fieldsOf(w, "gl_code", b.id)?.code).toBe("6250");
    // a code freed by a rename is free
    expect((await code(w, "6200", SITE_1)).accepted).toBe(true);
  });

  it("the scope is fixed: to another site, to the organization, from the organization", async () => {
    const w = await world(12203);
    const a = await code(w, "6100", SITE_1);
    const org = await code(w, "7000", null);
    // the invariant judges what the matrix lets through: an administrator moves a code anywhere, a
    // manager from site to site (a move to or from the organization is the matrix's refusal, M4)
    expect((await write(w, w.manager, "gl_code", a.id, "update", { site_id: SITE_2 })).reason).toBe(
      GL_CODE_SCOPE_FIXED,
    );
    expect((await write(w, w.admin, "gl_code", a.id, "update", { site_id: null })).reason).toBe(
      GL_CODE_SCOPE_FIXED,
    );
    expect((await write(w, w.admin, "gl_code", org.id, "update", { site_id: SITE_1 })).reason).toBe(
      GL_CODE_SCOPE_FIXED,
    );
    expect((await write(w, w.manager, "gl_code", a.id, "update", { site_id: null })).reason).toBe(
      "manager may not update organization-wide GL codes: administrators map the organization's accounts",
    );
    expect(
      (await write(w, w.manager, "gl_code", org.id, "update", { site_id: SITE_1 })).reason,
    ).toBe(
      "manager may not update organization-wide GL codes: administrators map the organization's accounts",
    );
    // the same scope again passes
    expect(
      (await write(w, w.manager, "gl_code", a.id, "update", { site_id: SITE_1 })).accepted,
    ).toBe(true);
    expect((await write(w, w.admin, "gl_code", org.id, "update", { site_id: null })).accepted).toBe(
      true,
    );
  });

  it("the matrix: nobody deletes a code, a technician writes none", async () => {
    const w = await world(12204);
    const a = await code(w, "6100", SITE_1);
    expect((await write(w, w.manager, "gl_code", a.id, "delete", { deleted_at: 5 })).reason).toBe(
      "GL codes are deactivated, never deleted",
    );
    expect(fieldsOf(w, "gl_code", a.id)?.deleted_at ?? null).toBeNull();
    const byTech = await create(w, "gl_code", { site_id: SITE_1, code: "9", name: "x" }, w.tech);
    expect(byTech.reason).toBe("technician may not create GL codes");
    expect((await write(w, w.tech, "gl_code", a.id, "update", { active: false })).reason).toBe(
      "technician may not update GL codes",
    );
  });

  it("review M4: a manager writes a site's codes, never an org-wide one; an administrator writes both", async () => {
    const w = await world(12206);
    const REFUSED = (action: string) =>
      `manager may not ${action} organization-wide GL codes: administrators map the organization's accounts`;
    // creating, renaming, deactivating an org-wide code: refused to a manager, untouched
    expect((await create(w, "gl_code", { site_id: null, code: "7000", name: "Org" })).reason).toBe(
      REFUSED("create"),
    );
    const org = await code(w, "7000", null);
    expect(org.accepted).toBe(true);
    for (const patch of [{ name: "Renamed" }, { code: "7001" }, { active: false }]) {
      expect(
        (await write(w, w.manager, "gl_code", org.id, "update", patch)).reason,
        JSON.stringify(patch),
      ).toBe(REFUSED("update"));
    }
    expect(fieldsOf(w, "gl_code", org.id)).toMatchObject({ code: "7000", name: "Code 7000" });
    expect(fieldsOf(w, "gl_code", org.id)?.active ?? true).toBe(true);
    // a second administrator does all three
    for (const patch of [{ name: "Renamed" }, { code: "7001" }, { active: false }]) {
      expect(
        (await write(w, w.admin2, "gl_code", org.id, "update", patch)).accepted,
        JSON.stringify(patch),
      ).toBe(true);
    }
    // a site's own code stays with that site's managers (and an administrator)
    const own = await code(w, "6100", SITE_1);
    expect(own.accepted).toBe(true);
    expect(
      (await write(w, w.manager, "gl_code", own.id, "update", { name: "Mine" })).accepted,
    ).toBe(true);
    expect((await write(w, w.admin, "gl_code", own.id, "update", { active: false })).accepted).toBe(
      true,
    );
  });

  it("the payload: a code of 1-40 trimmed characters, a name of 1-120, active a boolean", async () => {
    const w = await world(12205);
    expect((await code(w, "", SITE_1)).accepted).toBe(false);
    expect((await code(w, "x".repeat(41), SITE_1)).accepted).toBe(false);
    expect((await code(w, "x".repeat(40), SITE_1)).accepted).toBe(true);
    expect((await create(w, "gl_code", { site_id: SITE_1, code: "N1", name: "" })).accepted).toBe(
      false,
    );
    expect((await code(w, "N2", SITE_1, { active: "yes" })).accepted).toBe(false);
    expect((await code(w, "N3", SITE_1, { active: false })).accepted).toBe(true);
  });
});

describe("where a code attaches (contracts §122.2, §122.8)", () => {
  async function plant(w: World) {
    const org = (await code(w, "6100", null)).id;
    const s1 = (await code(w, "6200", SITE_1)).id;
    const s2 = (await code(w, "6300", SITE_2)).id;
    const category = (await create(w, "category", { name: "Mechanical", applies_to: "work_order" }))
      .id;
    const wo = (await createWo(w.stand, w.manager)).id;
    const room = w.room1;
    const vendor = (await create(w, "vendor", { site_id: SITE_1, name: "Acme" })).id;
    const part = (await create(w, "part", { site_id: SITE_1, name: "Belt", code: "B-1" })).id;
    const po = (await create(w, "purchase_order", { site_id: SITE_1, vendor_id: vendor })).id;
    return { org, s1, s2, category, wo, room, vendor, part, po };
  }
  const line = (w: World, p: Awaited<ReturnType<typeof plant>>, extra = {}) =>
    create(w, "purchase_order_line", {
      site_id: SITE_1,
      purchase_order_id: p.po,
      part_id: p.part,
      storeroom_id: p.room,
      qty: 10,
      unit_price: 5,
      ...extra,
    });
  const cost = (w: World, p: Awaited<ReturnType<typeof plant>>, gl: unknown) => {
    const id = w.manager.newId();
    return w.manager
      .op("additional_cost", id, "append", {
        site_id: SITE_1,
        work_order_id: p.wo,
        amount: 300,
        label: "Crane",
        gl_code_id: gl,
      })
      .then((op) => push(w, w.manager, [op]));
  };

  it("a category names an org-wide code only; a code of a site is out of scope (written by an administrator)", async () => {
    const w = await world(12211);
    const p = await plant(w);
    expect(
      (await write(w, w.admin, "category", p.category, "update", { gl_code_id: p.org })).accepted,
    ).toBe(true);
    expect(
      (await write(w, w.admin, "category", p.category, "update", { gl_code_id: p.s1 })).reason,
    ).toBe(GL_CODE_OUT_OF_SCOPE);
    expect(
      (await write(w, w.admin, "category", p.category, "update", { gl_code_id: p.s2 })).reason,
    ).toBe(GL_CODE_OUT_OF_SCOPE);
    // on a create too
    expect(
      (
        await create(
          w,
          "category",
          { name: "Bearings", applies_to: "part", gl_code_id: p.s1 },
          w.admin,
        )
      ).reason,
    ).toBe(GL_CODE_OUT_OF_SCOPE);
    expect(
      (
        await create(
          w,
          "category",
          { name: "Bearings", applies_to: "part", gl_code_id: p.org },
          w.admin,
        )
      ).accepted,
    ).toBe(true);
    // none again
    expect(
      (await write(w, w.admin, "category", p.category, "update", { gl_code_id: null })).accepted,
    ).toBe(true);
    expect(fieldsOf(w, "category", p.category)?.gl_code_id).toBeNull();
  });

  it("review M4: a manager never maps a category to an account — set, change, clear or on a create — but still renames and creates it", async () => {
    const w = await world(12217);
    const p = await plant(w);
    const REFUSED = "manager may not map categories to GL codes: administrators do";
    // the case of the review: a manager at one site re-maps «Mechanical» for every site
    expect(
      (await write(w, w.admin, "category", p.category, "update", { gl_code_id: p.org })).accepted,
    ).toBe(true);
    const other = (await code(w, "6900", null)).id;
    for (const patch of [
      { gl_code_id: other },
      { gl_code_id: null },
      { name: "X", gl_code_id: other },
    ]) {
      expect(
        (await write(w, w.manager, "category", p.category, "update", patch)).reason,
        JSON.stringify(patch),
      ).toBe(REFUSED);
    }
    expect(fieldsOf(w, "category", p.category)?.gl_code_id).toBe(p.org);
    expect(fieldsOf(w, "category", p.category)?.name).toBe("Mechanical");
    expect(
      (await create(w, "category", { name: "Bearings", applies_to: "part", gl_code_id: p.org }))
        .reason,
    ).toBe(REFUSED);
    // the rest of a category is still the manager's
    expect((await create(w, "category", { name: "Bearings", applies_to: "part" })).accepted).toBe(
      true,
    );
    expect(
      (await write(w, w.manager, "category", p.category, "update", { name: "Mechanical repair" }))
        .accepted,
    ).toBe(true);
    expect(fieldsOf(w, "category", p.category)?.gl_code_id).toBe(p.org);
    // and the code a category names cannot be re-pointed by renaming the code: that is the administrators' too
    expect(
      (await write(w, w.manager, "gl_code", p.org, "update", { code: "6101", name: "Elsewhere" }))
        .reason,
    ).toBe(
      "manager may not update organization-wide GL codes: administrators map the organization's accounts",
    );
  });

  it("a purchase order line names an org-wide code or one of its own site", async () => {
    const w = await world(12212);
    const p = await plant(w);
    expect((await line(w, p, { gl_code_id: p.org })).accepted).toBe(true);
    const second = await line(w, p, {
      part_id: (await create(w, "part", { site_id: SITE_1, name: "Seal", code: "S-1" })).id,
      gl_code_id: p.s1,
    });
    expect(second.accepted).toBe(true);
    const wrong = await line(w, p, {
      part_id: (await create(w, "part", { site_id: SITE_1, name: "Nut", code: "N-1" })).id,
      gl_code_id: p.s2,
    });
    expect(wrong.reason).toBe(GL_CODE_OUT_OF_SCOPE);
    // an update changing the override is judged, the same value again and other fields are not
    expect(
      (await write(w, w.manager, "purchase_order_line", second.id, "update", { gl_code_id: p.s2 }))
        .reason,
    ).toBe(GL_CODE_OUT_OF_SCOPE);
    expect(
      (await write(w, w.manager, "purchase_order_line", second.id, "update", { gl_code_id: p.s1 }))
        .accepted,
    ).toBe(true);
    expect(
      (await write(w, w.manager, "purchase_order_line", second.id, "update", { qty: 12 })).accepted,
    ).toBe(true);
    expect(fieldsOf(w, "purchase_order_line", second.id)?.gl_code_id).toBe(p.s1);
  });

  it("an override is a draft's: a line of a submitted order does not change it", async () => {
    const w = await world(12213);
    const p = await plant(w);
    const l = await line(w, p, { gl_code_id: p.org });
    expect(l.accepted).toBe(true);
    expect(
      (await write(w, w.manager, "purchase_order", p.po, "update", { status: "submitted" }))
        .accepted,
    ).toBe(true);
    expect(
      (await write(w, w.manager, "purchase_order_line", l.id, "update", { gl_code_id: null }))
        .reason,
    ).toBe(PO_NOT_DRAFT);
    expect(fieldsOf(w, "purchase_order_line", l.id)?.gl_code_id).toBe(p.org);
  });

  it("a cost names an org-wide code or one of its own site, set at the append", async () => {
    const w = await world(12214);
    const p = await plant(w);
    expect((await cost(w, p, p.org)).accepted).toBe(true);
    expect((await cost(w, p, p.s1)).accepted).toBe(true);
    expect((await cost(w, p, p.s2)).reason).toBe(GL_CODE_OUT_OF_SCOPE);
    expect((await cost(w, p, null)).accepted).toBe(true);
    // a cost of the other site takes that site's code
    const wo2 = (await createWo(w.stand, w.manager, { site_id: SITE_2 })).id;
    const at2 = await w.manager.op("additional_cost", w.manager.newId(), "append", {
      site_id: SITE_2,
      work_order_id: wo2,
      amount: 10,
      label: "Courier",
      gl_code_id: p.s2,
    });
    expect((await push(w, w.manager, [at2])).accepted).toBe(true);
    const wrong = await w.manager.op("additional_cost", w.manager.newId(), "append", {
      site_id: SITE_2,
      work_order_id: wo2,
      amount: 10,
      label: "Courier",
      gl_code_id: p.s1,
    });
    expect((await push(w, w.manager, [wrong])).reason).toBe(GL_CODE_OUT_OF_SCOPE);
  });

  it("a code that does not exist is fk_missing, on all four; an inactive one is accepted on a cost", async () => {
    const w = await world(12215);
    const p = await plant(w);
    const gone = w.manager.newId();
    expect(
      (await write(w, w.admin, "category", p.category, "update", { gl_code_id: gone })).reason,
    ).toBe("fk_missing: gl_code_id");
    expect((await line(w, p, { gl_code_id: gone })).reason).toBe("fk_missing: gl_code_id");
    expect((await cost(w, p, gone)).reason).toBe("fk_missing: gl_code_id");
    expect(
      (await create(w, "budget", { site_id: SITE_1, year: 2026, gl_code_id: gone, amount: 1 }))
        .reason,
    ).toBe("fk_missing: gl_code_id");
    // deactivated meanwhile: an offline pick never bounces a cost, a line or a category
    expect((await write(w, w.manager, "gl_code", p.s1, "update", { active: false })).accepted).toBe(
      true,
    );
    expect((await write(w, w.admin, "gl_code", p.org, "update", { active: false })).accepted).toBe(
      true,
    );
    expect((await cost(w, p, p.s1)).accepted).toBe(true);
    expect((await line(w, p, { gl_code_id: p.s1 })).accepted).toBe(true);
    expect(
      (await write(w, w.admin, "category", p.category, "update", { gl_code_id: p.org })).accepted,
    ).toBe(true);
  });

  it("a technician logs a cost with a code (the matrix is the cost's, not the code's)", async () => {
    const w = await world(12216);
    const p = await plant(w);
    const op = await w.tech.op("additional_cost", w.tech.newId(), "append", {
      site_id: SITE_1,
      work_order_id: p.wo,
      amount: 5,
      label: "Tape",
      gl_code_id: p.org,
    });
    const r = await push(w, w.tech, [op]);
    // Whatever the matrix says of a technician on this work order, the code is not the reason.
    expect(r.reason).not.toBe(GL_CODE_OUT_OF_SCOPE);
    expect(r.reason ?? "").not.toMatch(/gl_code/);
  });
});

describe("budgets (contracts §122.4, §122.8)", () => {
  const budget = (w: World, extra: Record<string, unknown>, node: TestNode = w.manager) =>
    create(w, "budget", { site_id: SITE_1, year: 2026, amount: 1000, ...extra }, node);

  it("one live row per site, year and code; the site's total is the code null", async () => {
    const w = await world(12221);
    const g = (await code(w, "6100", null)).id;
    const total = await budget(w, {});
    expect(total.accepted).toBe(true);
    expect((await budget(w, { amount: 5 })).reason).toBe(BUDGET_DUPLICATE);
    expect((await budget(w, { gl_code_id: null, amount: 5 })).reason).toBe(BUDGET_DUPLICATE);
    const line = await budget(w, { gl_code_id: g, amount: 100 });
    expect(line.accepted).toBe(true);
    expect((await budget(w, { gl_code_id: g, amount: 100 })).reason).toBe(BUDGET_DUPLICATE);
    // another year, another site, another code are other rows
    expect((await budget(w, { year: 2027 })).accepted).toBe(true);
    expect((await budget(w, { site_id: SITE_2 })).accepted).toBe(true);
    expect((await budget(w, { site_id: SITE_2, gl_code_id: g, amount: 1 })).accepted).toBe(true);
    // a deleted row frees its key
    expect(
      (await write(w, w.manager, "budget", line.id, "delete", { deleted_at: 5 })).accepted,
    ).toBe(true);
    expect((await budget(w, { gl_code_id: g, amount: 70 })).accepted).toBe(true);
  });

  it("the keys never change; the amount does", async () => {
    const w = await world(12222);
    const g = (await code(w, "6100", null)).id;
    const g2 = (await code(w, "6200", null)).id;
    const row = await budget(w, { gl_code_id: g });
    expect(row.accepted).toBe(true);
    for (const patch of [
      { site_id: SITE_2 },
      { year: 2027 },
      { gl_code_id: g2 },
      { gl_code_id: null },
    ]) {
      expect(
        (await write(w, w.manager, "budget", row.id, "update", patch)).reason,
        JSON.stringify(patch),
      ).toBe(BUDGET_KEY_FIXED);
    }
    // the same keys again (a resend) with a new amount
    expect(
      (
        await write(w, w.manager, "budget", row.id, "update", {
          site_id: SITE_1,
          year: 2026,
          gl_code_id: g,
          amount: 2000,
        })
      ).accepted,
    ).toBe(true);
    expect(fieldsOf(w, "budget", row.id)?.amount).toBe(2000);
  });

  it("a code in the site's reach: org-wide or the site's own", async () => {
    const w = await world(12223);
    const org = (await code(w, "6100", null)).id;
    const s1 = (await code(w, "6200", SITE_1)).id;
    expect((await budget(w, { gl_code_id: org })).accepted).toBe(true);
    expect((await budget(w, { gl_code_id: s1 })).accepted).toBe(true);
    // site 2 takes the organization's code but not site 1's
    expect((await budget(w, { site_id: SITE_2, gl_code_id: org })).accepted).toBe(true);
    expect((await budget(w, { site_id: SITE_2, gl_code_id: s1 })).reason).toBe(
      GL_CODE_OUT_OF_SCOPE,
    );
  });

  it("the payload: a year 2000-2100, an amount to the cent, never below zero, never an org-wide row", async () => {
    const w = await world(12224);
    expect((await budget(w, { year: 1999 })).accepted).toBe(false);
    expect((await budget(w, { year: 2101 })).accepted).toBe(false);
    expect((await budget(w, { amount: -1 })).accepted).toBe(false);
    expect((await budget(w, { amount: 10.123 })).accepted).toBe(false);
    expect((await budget(w, { site_id: null })).accepted).toBe(false);
    expect((await budget(w, { amount: 0 })).accepted).toBe(true);
  });

  it("the matrix: a manager writes and deletes, a technician writes nothing", async () => {
    const w = await world(12225);
    const row = await budget(w, {});
    expect(row.accepted).toBe(true);
    expect((await budget(w, { year: 2027 }, w.tech)).reason).toBe(
      "technician may not create budgets",
    );
    expect((await write(w, w.tech, "budget", row.id, "update", { amount: 1 })).reason).toBe(
      "technician may not update budgets",
    );
    expect((await write(w, w.tech, "budget", row.id, "delete", { deleted_at: 5 })).reason).toBe(
      "technician may not delete budgets",
    );
  });
});

describe("old phones (build ≤ 24) never touch a code they do not know (contracts §122, Old clients)", () => {
  it.each([
    ["the code is set first, the rename arrives later", false],
    ["the rename arrives first, the code is set later", true],
  ])(
    "a category rename (a patch with the name only, a later HLC) keeps gl_code_id: %s",
    async (_name, reversed) => {
      const w = await world(reversed ? 12232 : 12231);
      const g = (await code(w, "6100", null)).id;
      const cat = (await create(w, "category", { name: "Mechanical", applies_to: "work_order" }))
        .id;
      // a new client sets the code; an old phone renames the category a little later (a later HLC)
      const set = await w.admin.op("category", cat, "update", { gl_code_id: g });
      w.stand.clock.advance(5000);
      const rename = await w.other.op("category", cat, "update", { name: "Mechanical repair" });
      expect(set.hlc < rename.hlc).toBe(true);
      const order = reversed ? [rename, set] : [set, rename];
      for (const op of order) {
        expect((await push(w, op === set ? w.admin : w.other, [op])).accepted).toBe(true);
      }
      const fields = fieldsOf(w, "category", cat);
      expect(fields?.gl_code_id).toBe(g);
      expect(fields?.name).toBe("Mechanical repair");
    },
  );

  it("a rename that arrives alone leaves a code set long ago, and an older set never beats a later clear", async () => {
    const w = await world(12233);
    const g = (await code(w, "6100", null)).id;
    const cat = (
      await create(
        w,
        "category",
        { name: "Mechanical", applies_to: "work_order", gl_code_id: g },
        w.admin,
      )
    ).id;
    w.stand.clock.advance(60_000);
    expect((await write(w, w.other, "category", cat, "update", { name: "Mech" })).accepted).toBe(
      true,
    );
    expect(fieldsOf(w, "category", cat)?.gl_code_id).toBe(g);
    // the clear is a write of the field: it wins over an older set, in any order
    const set = await w.admin.op("category", cat, "update", { gl_code_id: g });
    w.stand.clock.advance(5000);
    const clear = await w.admin2.op("category", cat, "update", { gl_code_id: null });
    await push(w, w.admin2, [clear]);
    await push(w, w.admin, [set]);
    expect(fieldsOf(w, "category", cat)?.gl_code_id).toBeNull();
  });

  it("a purchase order line's quantity update (an old phone's patch) keeps its override", async () => {
    const w = await world(12234);
    const g = (await code(w, "6100", null)).id;
    const vendor = (await create(w, "vendor", { site_id: SITE_1, name: "Acme" })).id;
    const part = (await create(w, "part", { site_id: SITE_1, name: "Belt", code: "B-1" })).id;
    const room = w.room1;
    const po = (await create(w, "purchase_order", { site_id: SITE_1, vendor_id: vendor })).id;
    const l = await create(w, "purchase_order_line", {
      site_id: SITE_1,
      purchase_order_id: po,
      part_id: part,
      storeroom_id: room,
      qty: 10,
      unit_price: 5,
      gl_code_id: g,
    });
    expect(l.accepted).toBe(true);
    w.stand.clock.advance(5000);
    expect(
      (await write(w, w.other, "purchase_order_line", l.id, "update", { qty: 12 })).accepted,
    ).toBe(true);
    const fields = fieldsOf(w, "purchase_order_line", l.id);
    expect(fields?.qty).toBe(12);
    expect(fields?.gl_code_id).toBe(g);
  });

  it("their costs and lines are created without an override and inherit; nothing of theirs is refused for it", async () => {
    const w = await world(12235);
    const wo = (await createWo(w.stand, w.manager)).id;
    // an old phone's cost carries no gl_code_id at all
    const op = await w.other.op("additional_cost", w.other.newId(), "append", {
      site_id: SITE_1,
      work_order_id: wo,
      amount: 40,
      label: "Courier",
    });
    expect((await push(w, w.other, [op])).accepted).toBe(true);
    expect(
      (await create(w, "category", { name: "Plain", applies_to: "part" }, w.other)).accepted,
    ).toBe(true);
  });
});

describe("two managers' budget writes (model-based, contracts §122.4, §122.8)", () => {
  type Command =
    | {
        kind: "create";
        who: 0 | 1;
        site: 0 | 1;
        year: 2025 | 2026;
        gl: 0 | 1 | 2 | 3;
        amount: number;
      }
    | { kind: "amount"; who: 0 | 1; pick: number; amount: number }
    | { kind: "key"; who: 0 | 1; pick: number; field: "site_id" | "year" | "gl_code_id" }
    | { kind: "delete"; who: 0 | 1; pick: number };

  const arbCommand: fc.Arbitrary<Command> = fc.oneof(
    {
      weight: 6,
      arbitrary: fc.record({
        kind: fc.constant("create" as const),
        who: fc.constantFrom<0 | 1>(0, 1),
        site: fc.constantFrom<0 | 1>(0, 1),
        year: fc.constantFrom<2025 | 2026>(2025, 2026),
        gl: fc.constantFrom<0 | 1 | 2 | 3>(0, 1, 2, 3),
        amount: fc.integer({ min: 0, max: 100_000 }).map((c) => c / 100),
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant("amount" as const),
        who: fc.constantFrom<0 | 1>(0, 1),
        pick: fc.nat(20),
        amount: fc.integer({ min: 0, max: 100_000 }).map((c) => c / 100),
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant("key" as const),
        who: fc.constantFrom<0 | 1>(0, 1),
        pick: fc.nat(20),
        field: fc.constantFrom("site_id" as const, "year" as const, "gl_code_id" as const),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant("delete" as const),
        who: fc.constantFrom<0 | 1>(0, 1),
        pick: fc.nat(20),
      }),
    },
  );

  it("at most one live row per key; each write is refused exactly when the oracle says duplicate, key change or out of scope", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(arbCommand, { minLength: 4, maxLength: 24 }), async (commands) => {
        const w = await world(12240);
        const sites = [SITE_1, SITE_2];
        // gl 0 = the site's total; 1 = org-wide; 2 = site 1's; 3 = site 2's
        const org = (await code(w, "O", null)).id;
        const own = [(await code(w, "S1", SITE_1)).id, (await code(w, "S2", SITE_2)).id];
        const glId = (gl: number): string | null =>
          gl === 0 ? null : gl === 1 ? org : (own[gl - 2] ?? null);
        const glSite = (gl: number): string | null =>
          gl === 2 ? SITE_1 : gl === 3 ? SITE_2 : null;
        const managers = [w.manager, w.other];

        interface Row {
          id: string;
          site: string;
          year: number;
          gl: number;
          live: boolean;
        }
        const rows: Row[] = [];
        for (const c of commands) {
          const node = managers[c.who] as TestNode;
          if (c.kind === "create") {
            const site = sites[c.site] as string;
            const id = node.newId();
            const expectedReason = rows.some(
              (r) => r.live && r.site === site && r.year === c.year && r.gl === c.gl,
            )
              ? BUDGET_DUPLICATE
              : glSite(c.gl) !== null && glSite(c.gl) !== site
                ? GL_CODE_OUT_OF_SCOPE
                : null;
            const got = await write(w, node, "budget", id, "create", {
              site_id: site,
              year: c.year,
              gl_code_id: glId(c.gl),
              amount: c.amount,
            });
            expect(got.reason, JSON.stringify(c)).toBe(expectedReason);
            if (got.accepted) rows.push({ id, site, year: c.year, gl: c.gl, live: true });
            continue;
          }
          const live = rows.filter((r) => r.live);
          const target = live[c.pick % Math.max(1, live.length)];
          if (!target) continue;
          if (c.kind === "amount") {
            const got = await write(w, node, "budget", target.id, "update", { amount: c.amount });
            expect(got.reason, JSON.stringify(c)).toBeNull();
          } else if (c.kind === "key") {
            const patch: Record<string, unknown> =
              c.field === "site_id"
                ? { site_id: target.site === SITE_1 ? SITE_2 : SITE_1 }
                : c.field === "year"
                  ? { year: target.year === 2026 ? 2025 : 2026 }
                  : { gl_code_id: target.gl === 0 ? org : null };
            const got = await write(w, node, "budget", target.id, "update", patch);
            expect(got.reason, JSON.stringify(c)).toBe(BUDGET_KEY_FIXED);
          } else {
            const got = await write(w, node, "budget", target.id, "delete", { deleted_at: 5 });
            expect(got.reason, JSON.stringify(c)).toBeNull();
            target.live = false;
          }
        }
        // the state: at most one live row per key, and exactly the model's rows
        const keys = new Map<string, number>();
        let liveInState = 0;
        for (const s of w.stand.authority.store.scan("budget")) {
          if (s.cls !== "editable" || s.fields.deleted_at != null) continue;
          liveInState += 1;
          const key = `${s.fields.site_id}|${s.fields.year}|${s.fields.gl_code_id ?? ""}`;
          keys.set(key, (keys.get(key) ?? 0) + 1);
        }
        expect([...keys.values()].every((n) => n === 1)).toBe(true);
        expect(liveInState).toBe(rows.filter((r) => r.live).length);
      }),
      { numRuns: 12 },
    );
  }, 120_000);
});
