// Custom roles through the authority (contracts §118): every invariant and reason of §118.1
// (`custom_role_deleted`, `custom_role_mismatch`, `custom_role_name_taken`, `custom_role_switches`,
// `custom_role_base_fixed`, `delete_in_use: membership`, `stale_write: role`), a model-based property —
// random accepted and refused `membership` and `custom_role` ops leave every live membership coherent
// (its custom role live, its base equal to the membership's role, never admin) and the registry's actors
// equal to `siteSwitchesOf` over the state — and the whole path: «Technician without parts» is refused a
// consumption with `role_switch_off: use_parts: …`, the admin turns the switch back on (the hook
// re-derives the actor) and the same op from a fresh id is accepted; an admin with any switches writes all.

import {
  CUSTOM_ROLE_BASES,
  closedSwitches,
  ROLE_SWITCHES,
  ROLES,
  type Role,
  type RoleSwitch,
  roleSwitchOffReason,
  siteSwitchesOf,
} from "@lkup/schema";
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
  type Stand,
  type TestNode,
} from "../testkit.ts";
import { actorFromMemberships } from "./actors.ts";
import {
  CUSTOM_ROLE_BASE_FIXED,
  CUSTOM_ROLE_DELETED,
  CUSTOM_ROLE_MISMATCH,
  CUSTOM_ROLE_NAME_TAKEN,
  customRoleNameKey,
  offendingSwitch,
} from "./custom-roles.ts";
import { deleteBlockers } from "./invariants.ts";
import { toActor } from "./rows.ts";

interface World {
  stand: Stand;
  admin: TestNode;
  technician: TestNode;
  manager: TestNode;
  /** Three staff people with no node: rows only, memberships are written for them. */
  people: string[];
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed, systemWrites: true });
  const node = (name: string, role: Role, sites: string[], n: number) =>
    createTestNode({
      seed: seed + n,
      actor: actor(`${name}${seed}`, role, sites),
      clock: stand.clock,
    });
  const admin = await node("cradmin", "admin", [SITE_1, SITE_2], 10);
  const technician = await node("crtech", "technician", [SITE_1], 20);
  const manager = await node("crmanager", "manager", [SITE_1, SITE_2], 30);
  for (const n of [admin, technician, manager]) await enrol(stand, n);
  const people = [stand.system.newId(), stand.system.newId(), stand.system.newId()];
  await pushAccepted(
    stand.authority,
    stand.system,
    await Promise.all(
      people.map((id, i) => stand.system.op("person", id, "create", { name: `Pat ${i}` })),
    ),
  );
  return { stand, admin, technician, manager, people };
}

async function push(w: World, node: TestNode, op: Op) {
  w.stand.clock.advance(1000);
  const res = await w.stand.authority.push([op], { node_id: node.node_id });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
}

/**
 * What a real client sends with an update (`localWrite`): `_base`, the op_id of the value it saw for
 * each field it writes. A `custom_role` update must carry it for `switches` (the authority refuses a
 * stale one); the helper reads the authority's own clocks, i.e. a view that is up to date.
 */
function seenBase(w: World, id: string, fields: Iterable<string>): Record<string, string | null> {
  const state = w.stand.authority.store.get("custom_role", id);
  const clocks = state?.cls === "editable" ? state._clocks : {};
  return Object.fromEntries([...fields].map((f) => [f, clocks[f]?.op_id ?? null]));
}

async function write(
  w: World,
  entity: string,
  id: string,
  kind: OpKind,
  payload: Record<string, unknown>,
  by: TestNode = w.admin,
) {
  const based =
    entity === "custom_role" && kind === "update" && !("_base" in payload)
      ? { ...payload, _base: seenBase(w, id, Object.keys(payload)) }
      : payload;
  return push(w, by, await by.op(entity, id, kind, based));
}

async function role(
  w: World,
  name: string,
  base: string,
  switches: string[],
  description?: string,
): Promise<{ id: string; accepted: boolean; reason: string | null }> {
  const id = w.admin.newId();
  const res = await write(w, "custom_role", id, "create", {
    name,
    base_role: base,
    switches,
    ...(description ? { description } : {}),
  });
  return { id, ...res };
}

async function assign(
  w: World,
  person: string,
  site: string,
  roleName: string,
  customRoleId: string | null,
  membershipId = w.admin.newId(),
) {
  const res = await write(w, "membership", membershipId, "create", {
    person_id: person,
    site_id: site,
    role: roleName,
    custom_role_id: customRoleId,
  });
  return { id: membershipId, ...res };
}

const live = (w: World, id: string) => w.stand.authority.store.get("custom_role", id);

describe("custom_role (contracts §118.1)", () => {
  it("a role is created by an admin and read back as written", async () => {
    const w = await world(1);
    const r = await role(w, "Technician without parts", "technician", ["use_parts"], "No stock");
    expect(r).toMatchObject({ accepted: true, reason: null });
    expect(live(w, r.id)?.fields).toMatchObject({
      name: "Technician without parts",
      base_role: "technician",
      switches: ["use_parts"],
      description: "No stock",
    });
  });

  it("only an admin writes one (the matrix), a manager is refused", async () => {
    const w = await world(2);
    const id = w.manager.newId();
    const got = await write(
      w,
      "custom_role",
      id,
      "create",
      { name: "Mine", base_role: "technician", switches: [] },
      w.manager,
    );
    expect(got.accepted).toBe(false);
    expect(got.reason).toContain("only admin may create custom roles");
  });

  it("custom_role_name_taken: trimmed, any case, among live roles; a delete frees the name", async () => {
    const w = await world(3);
    const first = await role(w, "Lead tech", "technician", []);
    expect(first.accepted).toBe(true);
    for (const name of ["lead tech", "  LEAD TECH  ", "Lead Tech"]) {
      expect((await role(w, name, "manager", [])).reason).toBe(CUSTOM_ROLE_NAME_TAKEN);
    }
    // another base does not make it another name
    expect((await role(w, "Lead tech", "viewer", [])).reason).toBe(CUSTOM_ROLE_NAME_TAKEN);
    const second = await role(w, "Night tech", "technician", []);
    expect(second.accepted).toBe(true);
    // a rename into a taken name is refused; onto itself (another case) it is not
    expect((await write(w, "custom_role", second.id, "update", { name: "lead tech" })).reason).toBe(
      CUSTOM_ROLE_NAME_TAKEN,
    );
    expect(
      (await write(w, "custom_role", first.id, "update", { name: "LEAD TECH" })).accepted,
    ).toBe(true);
    // a deleted role frees its name
    expect((await write(w, "custom_role", first.id, "delete", { deleted_at: 1 })).accepted).toBe(
      true,
    );
    expect((await role(w, "lead tech", "manager", [])).accepted).toBe(true);
  });

  it("custom_role_switches: the first offending key in catalog order", async () => {
    const w = await world(4);
    const bad = async (base: string, switches: string[]) =>
      (await role(w, `r${Math.random()}`, base, switches)).reason;
    // a key that does not apply to the base
    expect(await bad("technician", ["approve_work_orders"])).toBe(
      "custom_role_switches: approve_work_orders",
    );
    expect(await bad("viewer", ["use_parts"])).toBe("custom_role_switches: use_parts");
    expect(await bad("operator", ["create_work_orders", "close_work_orders"])).toBe(
      "custom_role_switches: create_work_orders",
    );
    // the implication: no PO writing ⇒ no PO approval. «See costs» is not offered in this wave and
    // implies nothing (review M3): stored alone it is valid, the approvals stand alone
    expect(await bad("manager", ["see_costs"])).toBeNull();
    expect(await bad("manager", ["see_costs", "approve_work_orders"])).toBeNull();
    expect(await bad("viewer", ["see_costs"])).toBeNull();
    expect(await bad("manager", ["write_purchase_orders"])).toBe(
      "custom_role_switches: approve_purchase_orders",
    );
    // …each only where the implied key applies: a technician without costs is fine
    expect(await bad("technician", ["see_costs"])).toBeNull();
    expect(await bad("technician", ["write_purchase_orders"])).toBeNull();
    expect(await bad("manager", [...closedSwitches("manager", ["see_costs"])])).toBeNull();
    expect(await bad("manager", [...ROLE_SWITCHES])).toBeNull();
  });

  it("an update is judged on the record after it: a switch added that breaks the closure is refused", async () => {
    const w = await world(5);
    const r = await role(w, "Manager lite", "manager", ["edit_pm"]);
    expect(r.accepted).toBe(true);
    const upd = (switches: string[]) => write(w, "custom_role", r.id, "update", { switches });
    expect((await upd(["edit_pm", "write_purchase_orders"])).reason).toBe(
      "custom_role_switches: approve_purchase_orders",
    );
    expect(
      (await upd(["edit_pm", "write_purchase_orders", "approve_purchase_orders"])).accepted,
    ).toBe(true);
    expect((await upd([])).accepted).toBe(true);
    // a rename alone leaves coherent switches coherent
    expect(
      (await write(w, "custom_role", r.id, "update", { name: "Manager, lighter" })).accepted,
    ).toBe(true);
  });

  it("custom_role_base_fixed: the base never changes, the same value again passes", async () => {
    const w = await world(6);
    const r = await role(w, "Tech", "technician", []);
    expect((await write(w, "custom_role", r.id, "update", { base_role: "manager" })).reason).toBe(
      CUSTOM_ROLE_BASE_FIXED,
    );
    expect(
      (await write(w, "custom_role", r.id, "update", { base_role: "technician", name: "Tech 2" }))
        .accepted,
    ).toBe(true);
  });

  it("the payload schema refuses admin as a base and an unknown key before the invariants", async () => {
    const w = await world(7);
    expect((await role(w, "Over admin", "admin", [])).reason).toMatch(/^invalid create payload/);
    expect((await role(w, "Odd", "technician", ["fly"])).reason).toMatch(/^invalid create payload/);
    expect((await role(w, "Twice", "technician", ["use_parts", "use_parts"])).reason).toMatch(
      /^invalid create payload/,
    );
  });
});

describe("membership.custom_role_id (contracts §118.1)", () => {
  it("names a live role built on the membership's own role", async () => {
    const w = await world(10);
    const r = await role(w, "Technician without parts", "technician", ["use_parts"]);
    const ok = await assign(w, w.people[0] as string, SITE_1, "technician", r.id);
    expect(ok.accepted).toBe(true);
    expect(w.stand.authority.store.get("membership", ok.id)?.fields.custom_role_id).toBe(r.id);
    // a built-in role: null, or no key at all (an old client)
    expect((await assign(w, w.people[1] as string, SITE_1, "technician", null)).accepted).toBe(
      true,
    );
    const old = w.admin.newId();
    expect(
      (
        await write(w, "membership", old, "create", {
          person_id: w.people[2],
          site_id: SITE_1,
          role: "operator",
        })
      ).accepted,
    ).toBe(true);
  });

  it("custom_role_mismatch: another base, and admin never matches", async () => {
    const w = await world(11);
    const tech = await role(w, "Tech", "technician", []);
    const mgr = await role(w, "Mgr", "manager", []);
    for (const [name, id] of [
      ["manager", tech.id],
      ["operator", tech.id],
      ["admin", tech.id],
      ["admin", mgr.id],
      ["technician", mgr.id],
    ] as const) {
      const got = await assign(w, w.people[0] as string, SITE_1, name, id);
      expect(got.reason, `${name} on ${id === tech.id ? "tech" : "mgr"}`).toBe(
        CUSTOM_ROLE_MISMATCH,
      );
    }
    expect(CUSTOM_ROLE_MISMATCH).toMatch(/^custom_role_mismatch: .*choose the role again$/);
  });

  it("a missing role is fk_missing, a deleted one parent_deleted (create) or custom_role_deleted (update)", async () => {
    const w = await world(12);
    const gone = await role(w, "Gone", "technician", []);
    const stays = await role(w, "Stays", "technician", []);
    expect((await write(w, "custom_role", gone.id, "delete", { deleted_at: 1 })).accepted).toBe(
      true,
    );
    const person = w.people[0] as string;
    const ghost = w.admin.newId();
    expect((await assign(w, person, SITE_1, "technician", ghost)).reason).toBe(
      "fk_missing: custom_role_id",
    );
    expect((await assign(w, person, SITE_1, "technician", gone.id)).reason).toBe(
      "parent_deleted: custom_role",
    );
    // an update to a role deleted since
    const m = await assign(w, person, SITE_1, "technician", stays.id);
    expect(m.accepted).toBe(true);
    expect((await write(w, "membership", m.id, "update", { custom_role_id: gone.id })).reason).toBe(
      CUSTOM_ROLE_DELETED,
    );
  });

  it("a role change alone on a membership that holds a custom role is custom_role_mismatch; both together pass", async () => {
    const w = await world(13);
    const r = await role(w, "Tech", "technician", ["use_parts"]);
    const m = await assign(w, w.people[0] as string, SITE_1, "technician", r.id);
    expect(m.accepted).toBe(true);
    // what an old phone sends: `role` only
    expect((await write(w, "membership", m.id, "update", { role: "manager" })).reason).toBe(
      CUSTOM_ROLE_MISMATCH,
    );
    expect(
      (await write(w, "membership", m.id, "update", { role: "manager", custom_role_id: null }))
        .accepted,
    ).toBe(true);
    expect(w.stand.authority.store.get("membership", m.id)?.fields).toMatchObject({
      role: "manager",
      custom_role_id: null,
    });
    // back to a custom role of the new base in one op
    const mgr = await role(w, "Mgr", "manager", []);
    expect(
      (await write(w, "membership", m.id, "update", { custom_role_id: mgr.id })).accepted,
    ).toBe(true);
  });

  it("stale_write: role and custom_role_id — a write that would lose LWW is refused, not ignored", async () => {
    const w = await world(14);
    const r = await role(w, "Tech", "technician", []);
    const m = await assign(w, w.people[0] as string, SITE_1, "technician", null);
    expect(m.accepted).toBe(true);
    // the older stamp is made first, the newer one lands first
    const older = await w.admin.op("membership", m.id, "update", { role: "manager" });
    const newer = await w.admin.op("membership", m.id, "update", { role: "operator" });
    expect((await push(w, w.admin, newer)).accepted).toBe(true);
    expect((await push(w, w.admin, older)).reason).toBe("stale_write: role");
    const olderRole = await w.admin.op("membership", m.id, "update", { custom_role_id: r.id });
    const newerRole = await w.admin.op("membership", m.id, "update", {
      role: "technician",
      custom_role_id: null,
    });
    expect((await push(w, w.admin, newerRole)).accepted).toBe(true);
    expect((await push(w, w.admin, olderRole)).reason).toBe("stale_write: custom_role_id");
    // so the record holds what the last accepted op wrote
    expect(w.stand.authority.store.get("membership", m.id)?.fields).toMatchObject({
      role: "technician",
      custom_role_id: null,
    });
  });

  it("an update that touches neither field is not blocked by the strict fields", async () => {
    const w = await world(15);
    const m = await assign(w, w.people[0] as string, SITE_1, "technician", null);
    const older = await w.admin.op("membership", m.id, "update", { role: "manager" });
    const newer = await w.admin.op("membership", m.id, "update", { role: "operator" });
    await push(w, w.admin, newer);
    expect((await push(w, w.admin, older)).accepted).toBe(false);
    const same = await write(w, "membership", m.id, "update", { site_id: SITE_1 });
    expect(same.reason).toBeNull();
  });
});

describe("removing a role in use (contracts §118.1)", () => {
  it("delete_in_use: membership while a live membership holds it; the soft-deleted ones do not", async () => {
    const w = await world(20);
    const r = await role(w, "Tech", "technician", []);
    const p = w.people[0] as string;
    const m1 = await assign(w, p, SITE_1, "technician", r.id);
    const m2 = await assign(w, p, SITE_2, "technician", r.id);
    expect(deleteBlockers("custom_role", r.id, w.stand.authority.store.scan)).toEqual([
      { code: "delete_in_use", what: "membership", count: 2 },
    ]);
    expect((await write(w, "custom_role", r.id, "delete", { deleted_at: 5 })).reason).toBe(
      "delete_in_use: membership",
    );
    expect((await write(w, "membership", m1.id, "delete", { deleted_at: 5 })).accepted).toBe(true);
    expect((await write(w, "custom_role", r.id, "delete", { deleted_at: 5 })).reason).toBe(
      "delete_in_use: membership",
    );
    // give the last holder another role first
    expect(
      (
        await write(w, "membership", m2.id, "update", {
          role: "technician",
          custom_role_id: null,
        })
      ).accepted,
    ).toBe(true);
    expect(deleteBlockers("custom_role", r.id, w.stand.authority.store.scan)).toEqual([]);
    expect((await write(w, "custom_role", r.id, "delete", { deleted_at: 5 })).accepted).toBe(true);
    // a repeated delete changes nothing and is accepted as before
    expect((await write(w, "custom_role", r.id, "delete", { deleted_at: 6 })).accepted).toBe(true);
  });

  it("deleteBlockers of any other entity is unchanged by the new case", () => {
    const none = () => [];
    expect(deleteBlockers("team", "x", none)).toEqual([]);
  });
});

describe("the actors (contracts §118.3, §118.11)", () => {
  it("actorFromMemberships carries the switches by site, in catalog order, and omits them when none", async () => {
    const w = await world(30);
    const noParts = await role(w, "Technician without parts", "technician", ["use_parts"]);
    const noCosts = await role(w, "Manager without costs", "manager", [
      ...closedSwitches("manager", ["see_costs", "edit_pm"]),
    ]);
    const p = w.people[0] as string;
    await assign(w, p, SITE_1, "technician", noParts.id);
    await assign(w, p, SITE_2, "manager", noCosts.id);
    const scan = w.stand.authority.store.scan;
    const a = actorFromMemberships(p, scan);
    expect(a?.role).toBe("manager");
    expect(a?.site_switches).toEqual({
      [SITE_1]: ["use_parts"],
      [SITE_2]: ["edit_pm", "see_costs"],
    });
    // a person who holds no custom role: no key at all (deep-equal to the actor of before)
    const q = w.people[1] as string;
    await assign(w, q, SITE_1, "technician", null);
    const plain = actorFromMemberships(q, scan);
    expect(plain).toEqual({
      actor_id: q,
      role: "technician",
      site_ids: [SITE_1],
      site_roles: { [SITE_1]: "technician" },
    });
    expect("site_switches" in (plain ?? {})).toBe(false);
    // a role with no switch off: also nothing
    const open = await role(w, "Plain technician", "technician", []);
    const r = w.people[2] as string;
    await assign(w, r, SITE_1, "technician", open.id);
    expect("site_switches" in (actorFromMemberships(r, scan) ?? {})).toBe(false);
  });

  it("toActor passes the known keys to the matrix and drops the rest; none → no key", () => {
    const base = { actor_id: "p", role: "technician" as Role, site_ids: [SITE_1] };
    expect(toActor(base)).toEqual({ person_id: "p", role: "technician", site_ids: [SITE_1] });
    expect("site_switches" in toActor({ ...base, site_switches: {} })).toBe(false);
    expect("site_switches" in toActor({ ...base, site_switches: { [SITE_1]: [] } })).toBe(false);
    expect("site_switches" in toActor({ ...base, site_switches: { [SITE_1]: ["fly"] } })).toBe(
      false,
    );
    expect(
      toActor({
        ...base,
        site_switches: { [SITE_1]: ["fly", "use_parts"], [SITE_2]: [] },
      }).site_switches,
    ).toEqual({ [SITE_1]: ["use_parts"] });
  });

  it("setActor copies the lists: the caller's arrays are not shared", async () => {
    const w = await world(31);
    const keys: RoleSwitch[] = ["use_parts"];
    const given = {
      actor_id: w.technician.actor.actor_id,
      role: "technician" as Role,
      site_ids: [SITE_1],
      site_switches: { [SITE_1]: keys },
    };
    w.stand.authority.setActor(given);
    keys.push("edit_pm");
    given.site_switches[SITE_1] = ["close_work_orders"];
    expect(w.stand.authority.getActor(w.technician.actor.actor_id)?.site_switches).toEqual({
      [SITE_1]: ["use_parts"],
    });
  });

  it("a custom_role update re-derives everyone who holds it (the hook)", async () => {
    const w = await world(32);
    const r = await role(w, "Technician without parts", "technician", ["use_parts"]);
    const [a, b, c] = w.people as [string, string, string];
    await assign(w, a, SITE_1, "technician", r.id);
    await assign(w, b, SITE_2, "technician", r.id);
    await assign(w, c, SITE_1, "technician", null);
    const reg = (id: string) => w.stand.authority.getActor(id);
    expect(reg(a)?.site_switches).toEqual({ [SITE_1]: ["use_parts"] });
    expect(reg(b)?.site_switches).toEqual({ [SITE_2]: ["use_parts"] });
    expect(reg(c)?.site_switches).toBeUndefined();
    expect(
      (
        await write(w, "custom_role", r.id, "update", {
          switches: ["use_parts", "edit_finished_work_orders"],
        })
      ).accepted,
    ).toBe(true);
    expect(reg(a)?.site_switches).toEqual({
      [SITE_1]: ["edit_finished_work_orders", "use_parts"],
    });
    expect(reg(b)?.site_switches).toEqual({
      [SITE_2]: ["edit_finished_work_orders", "use_parts"],
    });
    expect(reg(c)?.site_switches).toBeUndefined();
    // all switched back on: the key goes
    await write(w, "custom_role", r.id, "update", { switches: [] });
    expect(reg(a)?.site_switches).toBeUndefined();
    expect(reg(b)?.site_switches).toBeUndefined();
  });
});

/** A part in stock at site 1, held by a manager; the technician's node is a «Technician without parts». */
async function stocked(seed = 40) {
  const w = await world(seed);
  const { stand } = w;
  const main = stand.system.newId();
  await pushAccepted(stand.authority, stand.system, [
    await stand.system.op("storeroom", main, "create", {
      site_id: SITE_1,
      name: "Storeroom",
      code: "MAIN",
    }),
  ]);
  stand.clock.advance(1000);
  const part = w.manager.newId();
  await pushAccepted(stand.authority, w.manager, [
    await w.manager.op("part", part, "create", { site_id: SITE_1, name: "Seal", code: "S-1" }),
  ]);
  const move = (by: TestNode, reason: string, delta: number, work_order_id?: string) =>
    by.op("inventory_movement", by.newId(), "append", {
      site_id: SITE_1,
      part_id: part,
      storeroom_id: main,
      delta,
      reason,
      ...(work_order_id ? { work_order_id } : {}),
    });
  stand.clock.advance(1000);
  await pushAccepted(stand.authority, w.manager, [await move(w.manager, "receipt", 10)]);
  const wo = stand.system.newId();
  await pushAccepted(stand.authority, stand.system, [
    await stand.system.op("work_order", wo, "create", { site_id: SITE_1, title: "Gearbox" }),
  ]);
  return { w, move, wo, part, main };
}

describe("the whole path: a switch refused on the authority, then allowed again", () => {
  it("Technician without parts is refused a consumption (role_switch_off: use_parts), then allowed", async () => {
    const { w, move, wo } = await stocked();
    const tech = w.technician;
    const person = tech.actor.actor_id;
    // before the role: the technician consumes
    expect((await push(w, tech, await move(tech, "consumption", -1, wo))).accepted).toBe(true);

    const r = await role(w, "Technician without parts", "technician", ["use_parts"]);
    const membership = [...w.stand.authority.store.scan("membership")].find(
      (m) => m.fields.person_id === person && m.fields.site_id === SITE_1,
    );
    expect(membership).toBeDefined();
    expect(
      (
        await write(w, "membership", membership?.entity_id as string, "update", {
          role: "technician",
          custom_role_id: r.id,
        })
      ).accepted,
    ).toBe(true);
    expect(w.stand.authority.getActor(person)?.site_switches).toEqual({ [SITE_1]: ["use_parts"] });

    const refused = await push(w, tech, await move(tech, "consumption", -1, wo));
    expect(refused).toEqual({ accepted: false, reason: roleSwitchOffReason("use_parts") });
    expect(refused.reason).toBe(
      "role_switch_off: use_parts: this role may not use, return or reserve parts",
    );
    // a return is refused too; a comment on the work order is not
    expect((await push(w, tech, await move(tech, "return", 1, wo))).reason).toBe(
      roleSwitchOffReason("use_parts"),
    );
    expect(
      (
        await push(
          w,
          tech,
          await tech.op("comment", tech.newId(), "append", {
            entity: "work_order",
            entity_id: wo,
            body: "Seal ordered",
          }),
        )
      ).accepted,
    ).toBe(true);

    // the admin turns it back on: the hook re-derives, the same op from a fresh id is accepted
    expect((await write(w, "custom_role", r.id, "update", { switches: [] })).accepted).toBe(true);
    expect(w.stand.authority.getActor(person)?.site_switches).toBeUndefined();
    expect((await push(w, tech, await move(tech, "consumption", -1, wo))).accepted).toBe(true);
  });

  it("a stored see_costs takes nothing away: the technician who holds it consumes and returns parts (review M3)", async () => {
    const { w, move, wo } = await stocked(41);
    const tech = w.technician;
    const r = await role(w, "Technician, costs hidden", "technician", ["see_costs"]);
    const m = [...w.stand.authority.store.scan("membership")].find(
      (x) => x.fields.person_id === tech.actor.actor_id && x.fields.site_id === SITE_1,
    );
    await write(w, "membership", m?.entity_id as string, "update", {
      role: "technician",
      custom_role_id: r.id,
    });
    expect(w.stand.authority.getActor(tech.actor.actor_id)?.site_switches).toEqual({
      [SITE_1]: ["see_costs"],
    });
    expect((await push(w, tech, await move(tech, "consumption", -1, wo))).accepted).toBe(true);
    expect((await push(w, tech, await move(tech, "return", 1, wo))).accepted).toBe(true);
  });

  it("an admin with any switches writes everything (a switch never applies to an admin)", async () => {
    const { w, move, wo } = await stocked();
    const adminId = w.admin.actor.actor_id;
    const everything = Object.fromEntries(
      [SITE_1, SITE_2].map((s) => [s, [...ROLE_SWITCHES] as string[]]),
    );
    w.stand.authority.setActor({ ...w.admin.actor, site_switches: everything });
    expect(w.stand.authority.getActor(adminId)?.site_switches?.[SITE_1]).toHaveLength(16);
    const part = w.admin.newId();
    const res = await w.stand.authority.push(
      [
        await w.admin.op("part", part, "create", { site_id: SITE_1, name: "Bearing", code: "B-1" }),
        await move(w.admin, "adjustment", 2),
        await move(w.admin, "consumption", -1, wo),
        await w.admin.op("work_order", w.admin.newId(), "create", { site_id: SITE_1, title: "x" }),
      ],
      { node_id: w.admin.node_id },
    );
    expect(res.rejected).toEqual([]);
    expect(res.accepted).toHaveLength(4);
  });

  it("a manager without a switch on one site only: the other site is untouched", async () => {
    const { w } = await stocked();
    const person = w.manager.actor.actor_id;
    const r = await role(w, "Manager without vendors", "manager", ["edit_vendors"]);
    const at1 = [...w.stand.authority.store.scan("membership")].find(
      (m) => m.fields.person_id === person && m.fields.site_id === SITE_1,
    );
    await write(w, "membership", at1?.entity_id as string, "update", {
      role: "manager",
      custom_role_id: r.id,
    });
    const vendor = (by: TestNode, site: string) =>
      by.op("vendor", by.newId(), "create", { site_id: site, name: `V ${site.slice(-4)}` });
    expect((await push(w, w.manager, await vendor(w.manager, SITE_1))).reason).toBe(
      roleSwitchOffReason("edit_vendors"),
    );
    expect((await push(w, w.manager, await vendor(w.manager, SITE_2))).accepted).toBe(true);
    // an org-wide vendor is decided by the highest-role sites: both are manager sites, A has the switch
    const orgWide = await w.manager.op("vendor", w.manager.newId(), "create", {
      site_id: null,
      name: "Global",
    });
    expect((await push(w, w.manager, orgWide)).reason).toBe(roleSwitchOffReason("edit_vendors"));
  });
});

describe("«Edit done and closed work orders» off: the stamps of a finished work order (contracts §118.2)", () => {
  /** A work order walked to closed by the system, and a technician who holds the role without edits. */
  async function closedWorkOrder(seed: number) {
    const w = await world(seed);
    const wo = w.stand.system.newId();
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("work_order", wo, "create", { site_id: SITE_1, title: "Gearbox" }),
    ]);
    for (const status of ["in_progress", "done", "closed"]) {
      w.stand.clock.advance(1000);
      const stamps =
        status === "done"
          ? { closed_at: w.stand.clock.now(), closed_by: w.admin.actor.actor_id }
          : {};
      await pushAccepted(w.stand.authority, w.stand.system, [
        await w.stand.system.op("work_order", wo, "update", { status, ...stamps }),
      ]);
    }
    const r = await role(w, "Technician, finished locked", "technician", [
      "edit_finished_work_orders",
    ]);
    const m = [...w.stand.authority.store.scan("membership")].find(
      (x) => x.fields.person_id === w.technician.actor.actor_id && x.fields.site_id === SITE_1,
    );
    await write(w, "membership", m?.entity_id as string, "update", {
      role: "technician",
      custom_role_id: r.id,
    });
    return { w, wo };
  }

  it("the closer and the close time of a closed work order cannot be rewritten without moving its status", async () => {
    const { w, wo } = await closedWorkOrder(70);
    const tech = w.technician;
    const reason = roleSwitchOffReason("edit_finished_work_orders");
    // a real edit is refused …
    expect((await write(w, "work_order", wo, "update", { title: "x" }, tech)).reason).toBe(reason);
    // … and so is rewriting who closed it and when (the stamps are exempt only with a status move)
    const before = w.stand.authority.store.get("work_order", wo)?.fields;
    const rewrite = await write(
      w,
      "work_order",
      wo,
      "update",
      { closed_by: tech.actor.actor_id, closed_at: 1 },
      tech,
    );
    expect(rewrite).toEqual({ accepted: false, reason });
    const after = w.stand.authority.store.get("work_order", wo)?.fields;
    expect(after?.closed_by).toBe(before?.closed_by);
    expect(after?.closed_at).toBe(before?.closed_at);
    // the hold fields, the status resent unchanged: also edits
    for (const patch of [
      { hold_reason: "waiting_parts" },
      { status: "closed" },
      { status: "closed", closed_by: tech.actor.actor_id },
    ]) {
      expect(
        (await write(w, "work_order", wo, "update", patch, tech)).reason,
        JSON.stringify(patch),
      ).toBe(reason);
    }
  });

  it("a status move still carries its stamps; the admin writes a finished work order whatever the role says", async () => {
    const { w, wo } = await closedWorkOrder(71);
    const tech = w.technician;
    // a switch never applies to an admin: the stamps alone are accepted
    expect(
      (
        await write(w, "work_order", wo, "update", {
          closed_by: w.admin.actor.actor_id,
          closed_at: 6,
        })
      ).accepted,
    ).toBe(true);
    // a move with a real edit beside it is refused …
    expect(
      (await write(w, "work_order", wo, "update", { status: "open", title: "x" }, tech)).reason,
    ).toBe(roleSwitchOffReason("edit_finished_work_orders"));
    // … and the move alone (Reopen is on) carries its stamps: accepted
    expect(
      await write(
        w,
        "work_order",
        wo,
        "update",
        { status: "open", closed_at: null, closed_by: null },
        tech,
      ),
    ).toEqual({ accepted: true, reason: null });
  });
});

describe("a stale save of a custom role cannot turn switches back on (review M1, contracts §118.1)", () => {
  /** Two admins on the stocked world; the technician holds «Technician» with no switch off yet. */
  async function twoAdmins(seed: number) {
    const s = await stocked(seed);
    const admin2 = await createTestNode({
      seed: seed + 40,
      actor: actor(`cradmin2${seed}`, "admin", [SITE_1, SITE_2]),
      clock: s.w.stand.clock,
    });
    await enrol(s.w.stand, admin2);
    const r = await role(s.w, "Technician", "technician", []);
    const m = [...s.w.stand.authority.store.scan("membership")].find(
      (x) => x.fields.person_id === s.w.technician.actor.actor_id && x.fields.site_id === SITE_1,
    );
    await write(s.w, "membership", m?.entity_id as string, "update", {
      role: "technician",
      custom_role_id: r.id,
    });
    return { ...s, admin2, roleId: r.id };
  }
  const switchesOfRole = (w: World, id: string) => live(w, id)?.fields.switches;
  const STALE = "stale_write: switches";

  it("the reviewed scenario: a rename that carries the old switches no longer turns use_parts back on", async () => {
    const { w, admin2, roleId, move, wo } = await twoAdmins(80);
    const tech = w.technician;
    // admin 2 opened the role page now: it saw the switches as they are (`[]`, the create's clock)
    const seen = seenBase(w, roleId, ["switches"]);
    // admin 1 takes parts away; the technician is refused a consumption
    expect(
      (await write(w, "custom_role", roleId, "update", { switches: ["use_parts"] })).accepted,
    ).toBe(true);
    expect((await push(w, tech, await move(tech, "consumption", -1, wo))).reason).toBe(
      roleSwitchOffReason("use_parts"),
    );
    // admin 2 saves a rename from the page opened before, sending the whole array it holds
    const saved = await write(
      w,
      "custom_role",
      roleId,
      "update",
      { name: "Technician (line 2)", description: null, switches: [], _base: seen },
      admin2,
    );
    expect(saved).toEqual({ accepted: false, reason: STALE });
    expect(switchesOfRole(w, roleId)).toEqual(["use_parts"]);
    expect(live(w, roleId)?.fields.name).toBe("Technician");
    expect(w.stand.authority.getActor(tech.actor.actor_id)?.site_switches).toEqual({
      [SITE_1]: ["use_parts"],
    });
    expect((await push(w, tech, await move(tech, "consumption", -1, wo))).reason).toBe(
      roleSwitchOffReason("use_parts"),
    );
  });

  it("an update that names switches without saying what it saw is refused too", async () => {
    const { w, admin2, roleId } = await twoAdmins(81);
    await write(w, "custom_role", roleId, "update", { switches: ["use_parts"] });
    // the reviewer's throwaway sent no `_base` at all
    const saved = await push(
      w,
      admin2,
      await admin2.op("custom_role", roleId, "update", {
        name: "Technician (line 2)",
        switches: [],
      }),
    );
    expect(saved).toEqual({ accepted: false, reason: STALE });
    expect(switchesOfRole(w, roleId)).toEqual(["use_parts"]);
  });

  it("a rename that does not name switches is accepted from a stale view and leaves them alone", async () => {
    const { w, admin2, roleId } = await twoAdmins(82);
    const seen = seenBase(w, roleId, ["name"]);
    await write(w, "custom_role", roleId, "update", { switches: ["use_parts"] });
    const renamed = await write(
      w,
      "custom_role",
      roleId,
      "update",
      { name: "Technician (line 2)", _base: seen },
      admin2,
    );
    expect(renamed).toEqual({ accepted: true, reason: null });
    expect(live(w, roleId)?.fields.name).toBe("Technician (line 2)");
    expect(switchesOfRole(w, roleId)).toEqual(["use_parts"]);
  });

  it("after a reload the same save is accepted; two saves in a row by one admin are", async () => {
    const { w, admin2, roleId, move, wo } = await twoAdmins(83);
    await write(w, "custom_role", roleId, "update", { switches: ["use_parts"] });
    // admin 2 reloads (sees the clock now) and turns the switch back on
    const reloaded = seenBase(w, roleId, ["switches"]);
    expect(
      await write(w, "custom_role", roleId, "update", { switches: [], _base: reloaded }, admin2),
    ).toEqual({ accepted: true, reason: null });
    expect(
      (await push(w, w.technician, await move(w.technician, "consumption", -1, wo))).accepted,
    ).toBe(true);
    // the same admin saves twice, each time from the view their own save left
    expect(
      (
        await write(
          w,
          "custom_role",
          roleId,
          "update",
          { switches: ["edit_pm"].filter(() => false) },
          admin2,
        )
      ).accepted,
    ).toBe(true);
    expect(
      (await write(w, "custom_role", roleId, "update", { switches: ["use_parts"] }, admin2))
        .accepted,
    ).toBe(true);
  });

  it("property: over two admins' interleaved reloads, renames and saves, a stale switches write is never accepted", async () => {
    type Move =
      | { kind: "reload"; who: number }
      | { kind: "rename"; who: number }
      | { kind: "save"; who: number; keys: number[]; withName: boolean; omitBase: boolean };
    const arbMove: fc.Arbitrary<Move> = fc.oneof(
      fc.record({ kind: fc.constant("reload" as const), who: fc.nat(1) }),
      fc.record({ kind: fc.constant("rename" as const), who: fc.nat(1) }),
      fc.record({
        kind: fc.constant("save" as const),
        who: fc.nat(1),
        keys: fc.array(fc.nat(3), { maxLength: 3 }),
        withName: fc.boolean(),
        omitBase: fc.boolean(),
      }),
    );
    // technician switches that apply to a technician and keep the implications trivially closed
    const PICK = [
      "use_parts",
      "edit_finished_work_orders",
      "close_work_orders",
      "reopen_work_orders",
    ];
    let stale = 0;
    let fresh = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(arbMove, { minLength: 4, maxLength: 24 }), async (moves) => {
        const { w, admin2, roleId } = await twoAdmins(84);
        const admins = [w.admin, admin2];
        const views: Array<string | null> = [
          seenBase(w, roleId, ["switches"]).switches ?? null,
          null,
        ];
        views[1] = views[0] ?? null;
        let current = views[0] ?? null;
        let switches: string[] = [];
        let n = 0;
        for (const m of moves) {
          const by = admins[m.who] as TestNode;
          if (m.kind === "reload") {
            views[m.who] = current;
            continue;
          }
          n++;
          if (m.kind === "rename") {
            const res = await write(w, "custom_role", roleId, "update", { name: `Name ${n}` }, by);
            expect(res.accepted, `rename ${n}`).toBe(true);
            continue;
          }
          const keys = [...new Set(m.keys.map((i) => PICK[i] as string))].sort(
            (a, b) =>
              ROLE_SWITCHES.indexOf(a as RoleSwitch) - ROLE_SWITCHES.indexOf(b as RoleSwitch),
          );
          const payload: Record<string, unknown> = { switches: keys };
          if (m.withName) payload.name = `Name ${n}`;
          if (!m.omitBase) payload._base = { switches: views[m.who] ?? null };
          const fresh_ = !m.omitBase && views[m.who] === current;
          const op = await by.op("custom_role", roleId, "update", payload);
          const res = await push(w, by, op);
          if (fresh_) {
            fresh++;
            expect(res, `fresh save ${n}`).toEqual({ accepted: true, reason: null });
            current = op.op_id;
            switches = keys;
            views[m.who] = current;
          } else {
            stale++;
            expect(res, `stale save ${n}`).toEqual({ accepted: false, reason: STALE });
          }
          expect(switchesOfRole(w, roleId), `after ${n}`).toEqual(switches);
        }
      }),
      { numRuns: 25 },
    );
    expect(stale).toBeGreaterThan(0);
    expect(fresh).toBeGreaterThan(0);
  });
});

describe("what adjust_stock and edit_finished_work_orders also take away (review L3, contracts §118.2)", () => {
  async function holdRole(w: World, node: TestNode, base: string, name: string, keys: string[]) {
    const r = await role(w, name, base, keys);
    const m = [...w.stand.authority.store.scan("membership")].find(
      (x) => x.fields.person_id === node.actor.actor_id && x.fields.site_id === SITE_1,
    );
    await write(w, "membership", m?.entity_id as string, "update", {
      role: base,
      custom_role_id: r.id,
    });
    return r.id;
  }

  it("«Manager without stock adjustments»: a free-form return and every adjustment are refused, a return to a work order is not", async () => {
    const { w, move, wo } = await stocked(90);
    const mgr = w.manager;
    await holdRole(w, mgr, "manager", "Manager without stock adjustments", ["adjust_stock"]);
    const reason = roleSwitchOffReason("adjust_stock");
    expect((await push(w, mgr, await move(mgr, "adjustment", 3))).reason).toBe(reason);
    expect((await push(w, mgr, await move(mgr, "adjustment", -2))).reason).toBe(reason);
    expect((await push(w, mgr, await move(mgr, "return", 1))).reason).toBe(reason);
    expect((await push(w, mgr, await move(mgr, "return", -4))).reason).toBe(reason);
    expect((await push(w, mgr, await move(mgr, "receipt", 5))).reason).toBe(reason);
    // a return to a work order of the site, and a consumption on one, are use_parts' business
    expect((await push(w, mgr, await move(mgr, "return", 1, wo))).accepted).toBe(true);
    expect((await push(w, mgr, await move(mgr, "consumption", -1, wo))).accepted).toBe(true);
  });

  it("«Technician, finished locked»: no new checklist answer on a done work order, comments still land", async () => {
    const w = await world(91);
    const tech = w.technician;
    const wo = w.stand.system.newId();
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("work_order", wo, "create", {
        site_id: SITE_1,
        title: "Guard check",
        checklist_snapshot: {
          version: 1,
          items: [{ id: "a", label: "Guard intact?", kind: "pass_fail" }],
        },
      }),
    ]);
    for (const status of ["in_progress", "done"]) {
      w.stand.clock.advance(1000);
      await pushAccepted(w.stand.authority, w.stand.system, [
        await w.stand.system.op("work_order", wo, "update", { status }),
      ]);
    }
    const answer = (pass: boolean) =>
      tech.op("checklist_result", tech.newId(), "append", {
        work_order_id: wo,
        item_id: "a",
        pass,
      });
    const comment = () =>
      tech.op("comment", tech.newId(), "append", {
        entity: "work_order",
        entity_id: wo,
        body: "Checked afterwards",
      });
    // the base technician may still answer (the neighbour the switch takes)
    expect((await push(w, tech, await answer(true))).accepted).toBe(true);
    const roleId = await holdRole(w, tech, "technician", "Technician, finished locked", [
      "edit_finished_work_orders",
    ]);
    expect((await push(w, tech, await answer(false))).reason).toBe(
      roleSwitchOffReason("edit_finished_work_orders"),
    );
    expect((await push(w, tech, await comment())).accepted).toBe(true);
    // the admin gives the edit back: the same answer from a fresh id lands
    expect((await write(w, "custom_role", roleId, "update", { switches: [] })).accepted).toBe(true);
    expect((await push(w, tech, await answer(false))).accepted).toBe(true);
  });
});

describe("what the switches do not stop, through the authority (review L3, contracts §118.2)", () => {
  it("create_work_orders off: the work order the server opens itself (the system actor) is created", async () => {
    const w = await world(95);
    const tech = w.technician;
    const r = await role(w, "Technician who cannot create", "technician", ["create_work_orders"]);
    const m = [...w.stand.authority.store.scan("membership")].find(
      (x) => x.fields.person_id === tech.actor.actor_id && x.fields.site_id === SITE_1,
    );
    await write(w, "membership", m?.entity_id as string, "update", {
      role: "technician",
      custom_role_id: r.id,
    });
    // the technician's own create is refused …
    expect(
      (
        await push(
          w,
          tech,
          await tech.op("work_order", tech.newId(), "create", { site_id: SITE_1, title: "Mine" }),
        )
      ).reason,
    ).toBe(roleSwitchOffReason("create_work_orders"));
    // … the corrective one a failed checklist item opens is the instance's, signed by the system
    const corrective = w.stand.system.newId();
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("work_order", corrective, "create", {
        site_id: SITE_1,
        title: "Fix: guard not intact",
        type: "corrective",
      }),
    ]);
    expect(w.stand.authority.store.get("work_order", corrective)?.fields.title).toBe(
      "Fix: guard not intact",
    );
  });
});

describe("a person whose last membership was removed writes nothing (contracts §118.3)", () => {
  /** A manager with the given custom role at SITE_1 only, an org-wide part and an org-wide vendor to edit. */
  async function exManager(seed: number, switches: string[]) {
    const w = await world(seed);
    const person = w.manager.actor.actor_id;
    // the manager of the world holds both sites; keep the one membership of this scenario
    for (const m of [...w.stand.authority.store.scan("membership")]) {
      if (m.fields.person_id === person && m.fields.site_id === SITE_2) {
        await write(w, "membership", m.entity_id, "delete", {});
      }
    }
    const part = w.admin.newId();
    const vendor = w.admin.newId();
    expect(
      (await write(w, "part", part, "create", { site_id: null, name: "Seal", code: "S-1" }))
        .accepted,
    ).toBe(true);
    expect(
      (await write(w, "vendor", vendor, "create", { site_id: null, name: "ACME" })).accepted,
    ).toBe(true);
    const r = await role(w, "Manager without parts", "manager", switches);
    const m = [...w.stand.authority.store.scan("membership")].find(
      (x) => x.fields.person_id === person && x.fields.site_id === SITE_1,
    );
    await write(w, "membership", m?.entity_id as string, "update", {
      role: "manager",
      custom_role_id: r.id,
    });
    return { w, person, part, vendor, membership: m?.entity_id as string };
  }

  it("the ex-manager of «Manager without parts» no longer edits an org-wide part or creates an org-wide vendor", async () => {
    const { w, person, part, membership } = await exManager(60, ["edit_parts"]);
    // with the role and a site: the part edit is refused by the switch, a vendor is allowed
    expect((await write(w, "part", part, "update", { name: "Seal A" }, w.manager)).reason).toBe(
      roleSwitchOffReason("edit_parts"),
    );
    expect(
      (
        await write(
          w,
          "vendor",
          w.manager.newId(),
          "create",
          { site_id: null, name: "Pre" },
          w.manager,
        )
      ).accepted,
    ).toBe(true);

    // the admin removes the membership: the registry keeps the role and no sites
    expect((await write(w, "membership", membership, "delete", {})).accepted).toBe(true);
    expect(w.stand.authority.getActor(person)).toMatchObject({
      actor_id: person,
      role: "manager",
      site_ids: [],
    });

    // before this rule both were accepted (no site to check, no site whose switches apply)
    const edit = await write(w, "part", part, "update", { name: "Seal B" }, w.manager);
    expect(edit.accepted).toBe(false);
    expect(edit.reason).toBe("a person without a site may not update part (no membership left)");
    const vendor = await write(
      w,
      "vendor",
      w.manager.newId(),
      "create",
      { site_id: null, name: "ACME 2" },
      w.manager,
    );
    expect(vendor.accepted).toBe(false);
    expect(vendor.reason).toBe(
      "a person without a site may not create vendor (no membership left)",
    );
    // the part is as the admin left it
    expect(w.stand.authority.store.get("part", part)?.fields.name).toBe("Seal");
  });

  it("without a custom role too: an ex-technician writes no row of their own, an ex-admin no admin table", async () => {
    const w = await world(61);
    const techId = w.technician.actor.actor_id;
    const techMembership = [...w.stand.authority.store.scan("membership")].find(
      (m) => m.fields.person_id === techId,
    );
    expect(
      (await write(w, "membership", techMembership?.entity_id as string, "delete", {})).accepted,
    ).toBe(true);
    expect(w.stand.authority.getActor(techId)).toMatchObject({ role: "technician", site_ids: [] });
    // a saved view of their own has no site to check: it used to pass
    const view = await write(
      w,
      "saved_view",
      w.technician.newId(),
      "create",
      { person_id: techId, list: "work_orders", name: "Mine", query: "status=open" },
      w.technician,
    );
    expect(view.accepted).toBe(false);
    expect(view.reason).toBe(
      "a person without a site may not create saved_view (no membership left)",
    );

    // the admin of the world, left with no membership, is refused the admin tables
    const adminId = w.admin.actor.actor_id;
    for (const m of [...w.stand.authority.store.scan("membership")]) {
      if (m.fields.person_id === adminId && !m.fields.deleted_at) {
        // another admin removes them: the system, as the instance would
        await pushAccepted(w.stand.authority, w.stand.system, [
          await w.stand.system.op("membership", m.entity_id, "delete", {}),
        ]);
      }
    }
    expect(w.stand.authority.getActor(adminId)).toMatchObject({ role: "admin", site_ids: [] });
    const other = w.people[0] as string;
    const grant = await write(w, "membership", w.admin.newId(), "create", {
      person_id: other,
      site_id: SITE_1,
      role: "manager",
    });
    expect(grant.accepted).toBe(false);
    expect(grant.reason).toBe(
      "a person without a site may not create membership (no membership left)",
    );
    expect(
      (
        await write(w, "custom_role", w.admin.newId(), "create", {
          name: "Sneaky",
          base_role: "manager",
          switches: [],
        })
      ).accepted,
    ).toBe(false);
  });

  it("a membership given back restores the writes; the system actor keeps writing", async () => {
    const { w, person, part, membership } = await exManager(62, []);
    expect((await write(w, "membership", membership, "delete", {})).accepted).toBe(true);
    expect((await write(w, "part", part, "update", { name: "x" }, w.manager)).accepted).toBe(false);
    // the system actor (instance ops) never reaches the matrix
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("part", part, "update", { name: "By the instance" }),
    ]);
    expect(w.stand.authority.store.get("part", part)?.fields.name).toBe("By the instance");
    // the admin gives the person a membership again: they write as the manager they are
    expect((await assign(w, person, SITE_1, "manager", null)).accepted).toBe(true);
    expect((await write(w, "part", part, "update", { name: "Back" }, w.manager)).accepted).toBe(
      true,
    );
  });
});

describe("customRoleNameKey and offendingSwitch", () => {
  it("name keys compare trimmed and lowercased; blank is no key", () => {
    expect(customRoleNameKey("  Lead Tech ")).toBe("lead tech");
    expect(customRoleNameKey("   ")).toBeNull();
    expect(customRoleNameKey(3)).toBeNull();
  });

  it("offendingSwitch: null for a coherent list, the first key in catalog order otherwise (property)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...CUSTOM_ROLE_BASES),
        fc.subarray([...ROLE_SWITCHES]),
        (base, keys) => {
          const bad = offendingSwitch(base, keys);
          const closed = closedSwitches(base, keys);
          const same = closed.length === keys.length && closed.every((k) => keys.includes(k));
          expect(bad === null).toBe(same);
          if (bad !== null) {
            const differing = ROLE_SWITCHES.filter((k) => keys.includes(k) !== closed.includes(k));
            expect(bad).toBe(differing[0]);
          }
          // the closure is always coherent
          expect(offendingSwitch(base, closed)).toBeNull();
        },
      ),
    );
  });
});

// A model of the records, to compare the authority against ------------------------------------------

type Step =
  | { kind: "role"; base: number; switches: number[]; name: number; coherent: boolean }
  | { kind: "retune"; role: number; switches: number[]; coherent: boolean }
  | { kind: "rename"; role: number; name: number }
  | { kind: "removeRole"; role: number }
  | {
      kind: "assign";
      person: number;
      site: number;
      role: number;
      custom: number;
      aligned: boolean;
    }
  | {
      kind: "reassign";
      membership: number;
      role: number;
      custom: number;
      both: boolean;
      aligned: boolean;
    }
  | { kind: "dropMembership"; membership: number };

const arbStep: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant("role" as const),
    base: fc.nat(3),
    switches: fc.array(fc.nat(15), { maxLength: 5 }),
    name: fc.nat(11),
    coherent: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("retune" as const),
    role: fc.nat(7),
    switches: fc.array(fc.nat(15), { maxLength: 5 }),
    coherent: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("rename" as const), role: fc.nat(7), name: fc.nat(11) }),
  fc.record({ kind: fc.constant("removeRole" as const), role: fc.nat(7) }),
  fc.record({
    kind: fc.constant("assign" as const),
    person: fc.nat(2),
    site: fc.nat(1),
    role: fc.nat(4),
    custom: fc.nat(4),
    aligned: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("reassign" as const),
    membership: fc.nat(7),
    role: fc.nat(4),
    custom: fc.nat(4),
    both: fc.boolean(),
    aligned: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("dropMembership" as const), membership: fc.nat(7) }),
);

describe("random membership and custom_role ops keep every live membership coherent (contracts §118.1)", () => {
  it("custom role live, base = role, never admin; actors equal siteSwitchesOf; refusals are the model's", async () => {
    const seen = { holding: 0, refused: 0, switched: 0 };
    await fc.assert(
      fc.asyncProperty(fc.array(arbStep, { minLength: 5, maxLength: 30 }), async (steps) => {
        const w = await world(50);
        const roles: string[] = [];
        const bases = new Map<string, string>();
        const memberships: string[] = [];
        const store = w.stand.authority.store;
        const keysOf = (picks: number[], base: string, coherent: boolean) => {
          const named = picks.map((i) => ROLE_SWITCHES[i] as string);
          return coherent ? closedSwitches(base as Role, named) : named;
        };
        /** 0 = no custom role; otherwise one of the roles made so far. */
        const pick = (n: number) =>
          n === 0 || roles.length === 0 ? undefined : roles[(n - 1) % roles.length];
        /** A role name: the base of the custom role when `aligned` (so the pair can be coherent). */
        const roleFor = (role: number, custom: string | undefined, aligned: boolean) =>
          aligned && custom ? (bases.get(custom) as string) : (ROLES[role] as string);

        // three coherent roles to start from, so memberships have something to hold
        for (const [name, base, keys] of [
          ["Seed technician", "technician", ["use_parts"]],
          ["Seed manager", "manager", closedSwitches("manager", ["see_costs"])],
          ["Seed operator", "operator", ["close_work_orders"]],
        ] as const) {
          const seeded = await role(w, name, base, [...keys]);
          expect(seeded.accepted).toBe(true);
          roles.push(seeded.id);
          bases.set(seeded.id, base);
        }

        for (const step of steps) {
          const before = JSON.stringify([...store.scan("membership")].map((s) => s.fields));
          let res: { accepted: boolean; reason: string | null };
          switch (step.kind) {
            case "role": {
              const base = CUSTOM_ROLE_BASES[step.base] as string;
              const r = await role(
                w,
                `Role ${step.name}`,
                base,
                keysOf(step.switches, base, step.coherent),
              );
              if (r.accepted) {
                roles.push(r.id);
                bases.set(r.id, base);
              }
              res = r;
              break;
            }
            case "retune": {
              const id = roles[step.role % Math.max(roles.length, 1)];
              if (!id) continue;
              res = await write(w, "custom_role", id, "update", {
                switches: keysOf(step.switches, bases.get(id) as string, step.coherent),
              });
              break;
            }
            case "rename": {
              const id = roles[step.role % Math.max(roles.length, 1)];
              if (!id) continue;
              res = await write(w, "custom_role", id, "update", { name: `Role ${step.name}` });
              break;
            }
            case "removeRole": {
              const id = roles[step.role % Math.max(roles.length, 1)];
              if (!id) continue;
              res = await write(w, "custom_role", id, "delete", { deleted_at: 9 });
              break;
            }
            case "assign": {
              const custom = pick(step.custom);
              const r = await assign(
                w,
                w.people[step.person] as string,
                step.site === 0 ? SITE_1 : SITE_2,
                roleFor(step.role, custom, step.aligned),
                custom ?? null,
              );
              // a person has one membership per site: a second create on the site is the unique
              // index's business in the projection; here we only keep coherent ones
              if (r.accepted) memberships.push(r.id);
              res = r;
              break;
            }
            case "reassign": {
              const id = memberships[step.membership % Math.max(memberships.length, 1)];
              if (!id) continue;
              const custom = pick(step.custom);
              res = await write(w, "membership", id, "update", {
                role: roleFor(step.role, custom, step.aligned && step.both),
                ...(step.both ? { custom_role_id: custom ?? null } : {}),
              });
              break;
            }
            case "dropMembership": {
              const id = memberships[step.membership % Math.max(memberships.length, 1)];
              if (!id) continue;
              res = await write(w, "membership", id, "delete", { deleted_at: 9 });
              break;
            }
          }
          // a refused op changed nothing
          if (!res.accepted) seen.refused += 1;
          if (!res.accepted) {
            expect(JSON.stringify([...store.scan("membership")].map((s) => s.fields))).toBe(before);
          }

          // every live membership is coherent
          const rows = [...store.scan("membership")].filter(
            (m) => m.cls === "editable" && m.fields.deleted_at == null,
          );
          for (const m of rows) {
            const id = m.fields.custom_role_id;
            if (id == null) continue;
            seen.holding += 1;
            const custom = store.get("custom_role", String(id));
            expect(custom, `role ${String(id)} exists`).toBeDefined();
            expect(custom?.fields.deleted_at ?? null, "role is live").toBeNull();
            expect(custom?.fields.base_role).toBe(m.fields.role);
            expect(m.fields.role).not.toBe("admin");
          }
          // and no live role holds an incoherent switch list
          for (const c of store.scan("custom_role")) {
            if (c.cls !== "editable" || c.fields.deleted_at != null) continue;
            expect(offendingSwitch(c.fields.base_role, c.fields.switches)).toBeNull();
          }
          // the registry's actors are siteSwitchesOf over the state, site by site
          const customRole = (id: string) => {
            const s = store.get("custom_role", id);
            return s?.cls === "editable" ? s.fields : undefined;
          };
          for (const person of w.people) {
            const derived = actorFromMemberships(person, store.scan);
            const expected = siteSwitchesOf(
              person,
              rows.map((m) => m.fields),
              customRole,
            );
            if (!derived) continue;
            if (derived.site_switches) seen.switched += 1;
            expect(derived.site_switches ?? {}).toEqual(expected);
            // …and the registry holds the same (the hook keeps it in step)
            const held = w.stand.authority.getActor(person);
            if (held) expect(held.site_switches ?? {}).toEqual(expected);
          }
        }
      }),
      { numRuns: 25 },
    );
    // not vacuous: memberships did hold roles, switches did reach actors, and ops were refused
    expect(seen.holding, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.switched, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.refused, JSON.stringify(seen)).toBeGreaterThan(0);
  }, 120_000);
});
