// People and memberships through the authority (contracts §127.6, §127.8): a second LIVE membership
// of a (person, site) pair is refused `membership_exists` while a deleted one never counts — the
// regression of "Remove from site" then "Add to site" at the same site; and a person's delete signed
// by the person is refused `self_remove`, another administrator's is accepted.

import { ROLES, type Role } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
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
import { MEMBERSHIP_EXISTS, MEMBERSHIP_FIXED, SELF_MEMBERSHIP, SELF_REMOVE } from "./people.ts";

interface World {
  stand: Stand;
  admin: TestNode;
  admin2: TestNode;
  /** A staff person with no node: rows only. */
  pat: string;
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed, systemWrites: true });
  const node = (name: string, n: number) =>
    createTestNode({
      seed: seed + n,
      actor: actor(`${name}${seed}`, "admin", [SITE_1, SITE_2]),
      clock: stand.clock,
    });
  const admin = await node("ppladmin", 10);
  const admin2 = await node("pplroot", 20);
  for (const n of [admin, admin2]) await enrol(stand, n);
  const pat = stand.system.newId();
  await pushAccepted(stand.authority, stand.system, [
    await stand.system.op("person", pat, "create", { name: "Pat" }),
  ]);
  return { stand, admin, admin2, pat };
}

async function write(
  w: World,
  by: TestNode,
  entity: string,
  id: string,
  kind: "create" | "update" | "delete",
  payload: Record<string, unknown>,
): Promise<{ accepted: boolean; reason: string | null }> {
  w.stand.clock.advance(1000);
  const res = await w.stand.authority.push([await by.op(entity, id, kind, payload)], {
    node_id: by.node_id,
  });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
}

const membership = (w: World, site: string, role = "technician") => ({
  person_id: w.pat,
  site_id: site,
  role,
});

describe("membership_exists (contracts §127.6)", () => {
  it("a second live membership of the pair is refused, with the reason a person can read", async () => {
    const w = await world(1);
    const first = w.admin.newId();
    expect(
      (await write(w, w.admin, "membership", first, "create", membership(w, SITE_1))).accepted,
    ).toBe(true);
    const again = await write(
      w,
      w.admin,
      "membership",
      w.admin.newId(),
      "create",
      membership(w, SITE_1, "manager"),
    );
    expect(again).toEqual({ accepted: false, reason: MEMBERSHIP_EXISTS });
    expect(MEMBERSHIP_EXISTS).toBe("membership_exists: this person is already on that site");
    expect(MEMBERSHIP_EXISTS).not.toMatch(/may not/);
    // another site is fine
    expect(
      (await write(w, w.admin, "membership", w.admin.newId(), "create", membership(w, SITE_2)))
        .accepted,
    ).toBe(true);
    // so is another person at the same site
    const quinn = w.stand.system.newId();
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("person", quinn, "create", { name: "Quinn" }),
    ]);
    expect(
      (
        await write(w, w.admin, "membership", w.admin.newId(), "create", {
          ...membership(w, SITE_1),
          person_id: quinn,
        })
      ).accepted,
    ).toBe(true);
  });

  it("the reproduction: Remove from site, then Add to site at the same site — a new row is accepted; the old row stays deleted", async () => {
    const w = await world(2);
    const first = w.admin.newId();
    await write(w, w.admin, "membership", first, "create", membership(w, SITE_1));
    expect((await write(w, w.admin, "membership", first, "delete", {})).accepted).toBe(true);
    const second = w.admin.newId();
    expect(
      (await write(w, w.admin, "membership", second, "create", membership(w, SITE_1, "manager")))
        .accepted,
    ).toBe(true);
    const live = [...w.stand.authority.store.scan("membership")].filter(
      (m) => m.cls === "editable" && m.fields.person_id === w.pat && !m.fields.deleted_at,
    );
    expect(live.map((m) => m.entity_id)).toEqual([second]);
    // and the pair is taken again by the live one
    expect(
      (await write(w, w.admin, "membership", w.admin.newId(), "create", membership(w, SITE_1)))
        .reason,
    ).toBe(MEMBERSHIP_EXISTS);
    // deleted rows never count, however many
    expect((await write(w, w.admin, "membership", second, "delete", {})).accepted).toBe(true);
    expect(
      (await write(w, w.admin, "membership", w.admin.newId(), "create", membership(w, SITE_1)))
        .accepted,
    ).toBe(true);
  });

  it("an update that changes no pair passes; an update that would make the pair live twice is refused", async () => {
    const w = await world(3);
    const a = w.admin.newId();
    const b = w.admin.newId();
    await write(w, w.admin, "membership", a, "create", membership(w, SITE_1));
    await write(w, w.admin, "membership", b, "create", membership(w, SITE_2));
    // a role change: no pair named, no judgement
    const role = await write(w, w.admin, "membership", a, "update", {
      role: "manager",
      _base: { role: null },
    });
    expect(role.reason).not.toBe(MEMBERSHIP_EXISTS);
    // an update naming the pair of another live row (the Zod update schema leaves the site out; the
    // authority's invariant is the second line when a hand-made op names it)
    const move = await write(w, w.admin, "membership", b, "update", { site_id: SITE_1 });
    expect(move.accepted).toBe(false);
  });
});

describe("self_remove (contracts §127.8)", () => {
  it("an administrator's own delete is refused; another administrator's is accepted", async () => {
    const w = await world(4);
    const me = w.admin.actor.actor_id;
    const mine = await write(w, w.admin, "person", me, "delete", {});
    expect(mine).toEqual({ accepted: false, reason: SELF_REMOVE });
    expect(SELF_REMOVE).toBe("self_remove: you cannot remove yourself; another administrator can");
    expect(SELF_REMOVE).not.toMatch(/may not/);
    // another administrator removes the first one
    const other = await write(w, w.admin2, "person", me, "delete", {});
    expect(other.reason).not.toBe(SELF_REMOVE);
    expect(w.stand.authority.store.get("person", me)).toBeDefined();
  });

  it("the same op by the instance (the server's own deletes) is not the person's own", async () => {
    const w = await world(5);
    const r = await w.stand.authority.push(
      [await w.stand.system.op("person", w.pat, "delete", {})],
      { node_id: w.stand.system.node_id },
    );
    expect(r.rejected).toEqual([]);
  });
});

const liveRows = (w: World, person: string): string[] =>
  [...w.stand.authority.store.scan("membership")]
    .filter((m) => m.cls === "editable" && m.fields.person_id === person && !m.fields.deleted_at)
    .map((m) => m.entity_id);

/** The rank of the highest role among a person's live membership rows (-1 without any). */
const highestRole = (w: World, person: string): number =>
  Math.max(
    -1,
    ...[...w.stand.authority.store.scan("membership")]
      .filter((m) => m.cls === "editable" && m.fields.person_id === person && !m.fields.deleted_at)
      .map((m) => ROLES.indexOf(m.fields.role as Role)),
  );

/** Every (person, site) pair held by two live membership rows in state. */
const doubledPairs = (w: World): string[] => {
  const seen = new Map<string, number>();
  for (const m of w.stand.authority.store.scan("membership")) {
    if (m.cls !== "editable" || m.fields.deleted_at != null) continue;
    const key = `${String(m.fields.person_id)}/${String(m.fields.site_id)}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return [...seen].filter(([, n]) => n > 1).map(([key]) => key);
};

describe("membership_fixed (contracts §127.6, review M3)", () => {
  it("an update that changes the person or the site is refused; one that repeats them, or changes the role, passes", async () => {
    const w = await world(6);
    const quinn = w.stand.system.newId();
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("person", quinn, "create", { name: "Quinn" }),
    ]);
    const row = w.admin.newId();
    expect(
      (await write(w, w.admin, "membership", row, "create", membership(w, SITE_1))).accepted,
    ).toBe(true);
    expect(
      (await write(w, w.admin, "membership", row, "update", { person_id: quinn })).reason,
    ).toBe(MEMBERSHIP_FIXED);
    expect((await write(w, w.admin, "membership", row, "update", { site_id: SITE_2 })).reason).toBe(
      MEMBERSHIP_FIXED,
    );
    expect(
      (
        await write(w, w.admin, "membership", row, "update", {
          person_id: quinn,
          site_id: SITE_2,
        })
      ).reason,
    ).toBe(MEMBERSHIP_FIXED);
    // the same values again are not a change; neither is a role change
    expect(
      (
        await write(w, w.admin, "membership", row, "update", {
          person_id: w.pat,
          site_id: SITE_1,
        })
      ).accepted,
    ).toBe(true);
    expect(
      (
        await write(w, w.admin, "membership", row, "update", {
          role: "manager",
          _base: { role: null },
        })
      ).reason,
    ).not.toBe(MEMBERSHIP_FIXED);
    expect(MEMBERSHIP_FIXED).not.toMatch(/may not/);
    expect(w.stand.authority.store.get("membership", row)).toMatchObject({
      fields: { person_id: w.pat, site_id: SITE_1 },
    });
  });

  it("the review's reproduction: a concurrent update that moves a row to the other pair is refused, the pair stays single", async () => {
    const w = await world(7);
    const quinn = w.stand.system.newId();
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("person", quinn, "create", { name: "Quinn" }),
    ]);
    const tomRow = w.admin.newId();
    const annRow = w.admin.newId();
    await write(w, w.admin, "membership", tomRow, "create", membership(w, SITE_1));
    await write(w, w.admin, "membership", annRow, "create", {
      person_id: quinn,
      site_id: SITE_1,
      role: "technician",
    });
    // admin A, offline: moves Pat's row to Quinn at SITE_2; admin B, later and online, writes the site
    w.stand.clock.advance(1000);
    const a = await w.admin.op("membership", tomRow, "update", {
      person_id: quinn,
      site_id: SITE_2,
    });
    w.stand.clock.advance(1000);
    const b = await w.admin2.op("membership", tomRow, "update", { site_id: SITE_1 });
    const pushedB = await w.stand.authority.push([b], { node_id: w.admin2.node_id });
    expect(pushedB.rejected).toEqual([]);
    const pushedA = await w.stand.authority.push([a], { node_id: w.admin.node_id });
    expect(pushedA.rejected.map((r) => r.reason)).toEqual([MEMBERSHIP_FIXED]);
    expect(doubledPairs(w)).toEqual([]);
  });

  it("property: random concurrent creates, updates and deletes of memberships never leave two live rows of a pair", async () => {
    const people = 2;
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.array(
          fc.record({
            node: fc.constantFrom(0, 1),
            kind: fc.constantFrom("create", "update", "delete"),
            row: fc.integer({ min: 0, max: 3 }),
            person: fc.integer({ min: 0, max: people - 1 }),
            site: fc.constantFrom(SITE_1, SITE_2),
            role: fc.constantFrom<Role>("viewer", "operator", "technician", "manager"),
            // an update names the person, the site or both (they are plain last-writer-wins fields)
            names: fc.constantFrom("both", "person", "site"),
            advance: fc.integer({ min: 0, max: 3 }),
            late: fc.boolean(),
          }),
          { minLength: 2, maxLength: 12 },
        ),
        async (seed, steps) => {
          const w = await world(seed);
          const ids = [w.pat, w.stand.system.newId()];
          for (const id of ids.slice(1)) {
            await pushAccepted(w.stand.authority, w.stand.system, [
              await w.stand.system.op("person", id, "create", { name: "P" }),
            ]);
          }
          const rows = Array.from({ length: 4 }, () => w.admin.newId());
          // sign every op first, in the order of the steps (their HLCs follow it) …
          const signed: Array<{
            op: Awaited<ReturnType<TestNode["op"]>>;
            node: TestNode;
            late: boolean;
          }> = [];
          for (const st of steps) {
            const node = st.node === 0 ? w.admin : w.admin2;
            w.stand.clock.advance(st.advance * 500);
            const payload =
              st.kind === "create"
                ? { person_id: ids[st.person], site_id: st.site, role: st.role }
                : st.kind === "update"
                  ? {
                      ...(st.names !== "site" ? { person_id: ids[st.person] } : {}),
                      ...(st.names !== "person" ? { site_id: st.site } : {}),
                    }
                  : {};
            signed.push({
              op: await node.op("membership", rows[st.row] as string, st.kind, payload),
              node,
              late: st.late,
            });
          }
          // … then deliver the "late" ones after the others (concurrent, out of order)
          const order = [...signed.filter((s) => !s.late), ...signed.filter((s) => s.late)];
          for (const s of order) {
            await w.stand.authority.push([s.op], { node_id: s.node.node_id });
            expect(doubledPairs(w)).toEqual([]);
          }
          // and the projection of an administrator holds none either
          const seen = new Set<string>();
          for (const st of w.stand.authority.projectionFor(w.admin.actor)) {
            if (st.entity !== "membership" || st.cls !== "editable" || st.fields.deleted_at != null)
              continue;
            const key = `${String(st.fields.person_id)}/${String(st.fields.site_id)}`;
            expect(seen.has(key)).toBe(false);
            seen.add(key);
          }
        },
      ),
      { numRuns: 150 },
    );
  }, 120_000);
});

describe("self_membership (contracts §127.8, review S6)", () => {
  it("nobody deletes their own last live membership; one of several goes; another administrator's delete passes", async () => {
    const w = await world(8);
    const me = w.admin.actor.actor_id;
    const [first, second] = liveRows(w, me);
    expect(liveRows(w, me)).toHaveLength(2);
    // one of two: the person keeps a site
    expect((await write(w, w.admin, "membership", first as string, "delete", {})).accepted).toBe(
      true,
    );
    // the last one: refused, with the reason a person can read
    const last = await write(w, w.admin, "membership", second as string, "delete", {});
    expect(last).toEqual({ accepted: false, reason: SELF_MEMBERSHIP });
    expect(SELF_MEMBERSHIP).not.toMatch(/may not/);
    expect(liveRows(w, me)).toEqual([second]);
    // another administrator may take it (the person is removed, or moved)
    expect((await write(w, w.admin2, "membership", second as string, "delete", {})).accepted).toBe(
      true,
    );
    // the system actor (the server's own writes) is no person's own
    const row = w.admin2.newId();
    await write(w, w.admin2, "membership", row, "create", membership(w, SITE_1));
    const sys = await w.stand.authority.push(
      [await w.stand.system.op("membership", row, "delete", {})],
      { node_id: w.stand.system.node_id },
    );
    expect(sys.rejected).toEqual([]);
  });

  it("nobody lowers their own role; raising or repeating it passes; another administrator may lower it", async () => {
    const w = await world(9);
    const me = w.admin.actor.actor_id;
    const [mine] = liveRows(w, me);
    const base = { _base: { role: null } };
    expect(
      (
        await write(w, w.admin, "membership", mine as string, "update", {
          role: "manager",
          ...base,
        })
      ).reason,
    ).toBe(SELF_MEMBERSHIP);
    expect(
      (await write(w, w.admin, "membership", mine as string, "update", { role: "viewer", ...base }))
        .reason,
    ).toBe(SELF_MEMBERSHIP);
    expect(w.stand.authority.store.get("membership", mine as string)).toMatchObject({
      fields: { role: "admin" },
    });
    // the same role again, and a role that is not lower, pass
    expect(
      (await write(w, w.admin, "membership", mine as string, "update", { role: "admin", ...base }))
        .accepted,
    ).toBe(true);
    // another administrator lowers it; the person may then raise it back? No: only admins write
    expect(
      (
        await write(w, w.admin2, "membership", mine as string, "update", {
          role: "manager",
          ...base,
        })
      ).accepted,
    ).toBe(true);
    expect(
      (
        await write(w, w.admin, "membership", mine as string, "update", {
          role: "technician",
          ...base,
        })
      ).reason,
    ).toBe(SELF_MEMBERSHIP);
  });

  it("an update that sets deleted_at on one's own last membership is a delete as well", async () => {
    const w = await world(10);
    const me = w.admin.actor.actor_id;
    const [first, second] = liveRows(w, me);
    await write(w, w.admin, "membership", first as string, "delete", {});
    const sneaky = await write(w, w.admin, "membership", second as string, "update", {
      deleted_at: w.stand.clock.now(),
    });
    expect(sneaky.accepted).toBe(false);
    expect(liveRows(w, me)).toEqual([second]);
  });

  it("review2 N2: nobody lowers their own highest role by deleting the row that holds it, in two ops or in one", async () => {
    const w = await world(11);
    // a lone administrator at one site: the review's person
    const solo = await createTestNode({
      seed: 11_100,
      actor: actor("soloadmin", "admin", [SITE_1]),
      clock: w.stand.clock,
    });
    await enrol(w.stand, solo);
    const me = solo.actor.actor_id;
    const [adminRow] = liveRows(w, me);
    expect(adminRow).toBeDefined();
    // 1. a viewer membership of their own at the other site: a create, never judged (decision N2)
    const viewerRow = solo.newId();
    expect(
      (
        await write(w, solo, "membership", viewerRow, "create", {
          person_id: me,
          site_id: SITE_2,
          role: "viewer",
        })
      ).accepted,
    ).toBe(true);
    // 2. their own admin row deleted: one of several, but the highest role left is lower — refused
    const two = await write(w, solo, "membership", adminRow as string, "delete", {});
    expect(two).toEqual({ accepted: false, reason: SELF_MEMBERSHIP });
    expect(w.stand.authority.getActor(me)?.role).toBe("admin");
    // the same through an update that sets deleted_at (refused, also before the invariant)
    const sneaky = await write(w, solo, "membership", adminRow as string, "update", {
      deleted_at: w.stand.clock.now(),
    });
    expect(sneaky.accepted).toBe(false);
    // deleting the lower row keeps the highest role: passes
    expect((await write(w, solo, "membership", viewerRow, "delete", {})).accepted).toBe(true);
    expect(liveRows(w, me)).toEqual([adminRow]);
    // another administrator may take the admin row (the person is moved or removed)
    expect((await write(w, w.admin, "membership", adminRow as string, "delete", {})).accepted).toBe(
      true,
    );
  });

  it("review2 N2: one of two rows of the same highest role still goes; a manager may drop a lower row", async () => {
    const w = await world(12);
    const me = w.admin.actor.actor_id;
    const [first, second] = liveRows(w, me);
    const freed = w.stand.authority.store.get("membership", first as string)?.fields.site_id;
    // two admin rows: deleting one keeps an admin row
    expect((await write(w, w.admin, "membership", first as string, "delete", {})).accepted).toBe(
      true,
    );
    // a lower row added by another administrator, then deleted by the person: allowed
    const low = w.admin2.newId();
    expect(
      (
        await write(w, w.admin2, "membership", low, "create", {
          person_id: me,
          site_id: freed,
          role: "viewer",
        })
      ).accepted,
    ).toBe(true);
    expect((await write(w, w.admin, "membership", low, "delete", {})).accepted).toBe(true);
    expect(liveRows(w, me)).toEqual([second]);
  });

  it("property: no single accepted op of an actor leaves that actor without a live membership, or lowers their highest role", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.array(
          fc.record({
            by: fc.constantFrom(0, 0, 0, 1),
            kind: fc.constantFrom<"create" | "update" | "delete">(
              "create",
              "update",
              "delete",
              "delete",
            ),
            row: fc.integer({ min: 0, max: 5 }),
            site: fc.constantFrom(SITE_1, SITE_2),
            role: fc.constantFrom<Role>("viewer", "technician", "manager", "admin"),
            viaUpdate: fc.boolean(),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        async (seed, steps) => {
          const w = await world(seed);
          const nodes = [w.admin, w.admin2];
          // 0, 1: the first administrator's own rows; 2, 3: the second's; 4: Pat's; 5: a fresh id
          const patRow = w.admin.newId();
          await write(w, w.admin, "membership", patRow, "create", membership(w, SITE_1));
          const pool = [
            ...liveRows(w, w.admin.actor.actor_id),
            ...liveRows(w, w.admin2.actor.actor_id),
            patRow,
            w.admin.newId(),
          ];
          for (const st of steps) {
            const node = nodes[st.by] as TestNode;
            const person = node.actor.actor_id;
            const before = liveRows(w, person).length;
            const highestBefore = highestRole(w, person);
            const row = pool[st.row] as string;
            const payload =
              st.kind === "create"
                ? { person_id: person, site_id: st.site, role: st.role }
                : st.kind === "update"
                  ? st.viaUpdate
                    ? { deleted_at: w.stand.clock.now() }
                    : { role: st.role, _base: { role: null } }
                  : {};
            const res = await write(w, node, "membership", row, st.kind, payload);
            if (res.accepted && before > 0) {
              expect(liveRows(w, person).length, `${st.kind} ${st.row}`).toBeGreaterThan(0);
              // review2 N2: and no single accepted op of the actor lowers the actor's highest role
              expect(highestRole(w, person), `${st.kind} ${st.row} highest`).toBeGreaterThanOrEqual(
                highestBefore,
              );
            }
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});
