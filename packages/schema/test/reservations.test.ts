// Contracts §105: reservations of parts for a work order — the projection (what a line still
// holds, available = on-hand − Σ held, the release on done / closed / removed, a reopen holding
// again, two rows summed, issues from another storeroom left alone), properties over random
// reservations, issues, returns and statuses (held ≥ 0, held ≤ reserved, available partitioned by
// storeroom), Reorder by available, and the matrix for `part_reservation` against an oracle reading
// `site_roles` itself (`roleAt(actor, row.site_id)`, §68), never `actor.role`.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { reorderQty } from "../src/parts-stock.ts";
import { type Actor, canRead, canWrite, type WriteAction } from "../src/permissions.ts";
import {
  availableIn,
  heldByPart,
  heldIn,
  heldInRooms,
  type ReservationMovement,
  type ReservationRef,
  reservationHolds,
  reservationLines,
  shortBy,
} from "../src/reservations.ts";
import { stockByPart, stockIn, stockInRooms } from "../src/stock.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import { actor, CTX, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

const res = (
  id: string,
  wo: string,
  part: string,
  room: string,
  qty: number,
  deleted = false,
): ReservationRef => ({
  id,
  work_order_id: wo,
  part_id: part,
  storeroom_id: room,
  qty,
  deleted,
});

const mv = (
  wo: string | null,
  part: string,
  room: string,
  delta: number,
  reason = delta < 0 ? "consumption" : "return",
  extra: Partial<ReservationMovement> = {},
): ReservationMovement => ({
  part_id: part,
  storeroom_id: room,
  delta,
  reason,
  work_order_id: wo,
  ...extra,
});

const open = (status = "open") => ({ status });

describe("what a reservation holds (contracts §105.1–105.4)", () => {
  it("held = reserved − issued while open; a return gives back; nothing once done, closed or removed; a reopen holds again", () => {
    const rows = [res("R1", "W1", "P", "A", 5)];
    const status = new Map<string, { status: string; deleted?: boolean }>([["W1", open()]]);
    const lines = (moves: ReservationMovement[]) =>
      reservationLines(rows, moves, (w) => status.get(w));
    expect(lines([])[0]).toMatchObject({ reserved: 5, issued: 0, held: 5, holding: true });
    // an issue before or after the reservation counts: the reservation is the total
    expect(lines([mv("W1", "P", "A", -2)])[0]).toMatchObject({ issued: 2, held: 3 });
    expect(lines([mv("W1", "P", "A", -2), mv("W1", "P", "A", 1)])[0]).toMatchObject({
      issued: 1,
      held: 4,
    });
    // more issued than reserved: nothing held, never negative
    expect(lines([mv("W1", "P", "A", -9)])[0]?.held).toBe(0);
    // another storeroom, another work order, another part, a receipt, a retracted issue: untouched
    expect(
      lines([
        mv("W1", "P", "B", -2),
        mv("W2", "P", "A", -2),
        mv("W1", "Q", "A", -2),
        mv(null, "P", "A", 10, "receipt"),
        mv("W1", "P", "A", -2, "consumption", { retracted_by: "X" }),
        mv("W1", "P", "A", 2, "consumption", { retracts: "Y" }),
      ])[0]?.held,
    ).toBe(5);
    for (const s of ["done", "closed"]) {
      status.set("W1", { status: s });
      expect(lines([])[0]).toMatchObject({ held: 0, holding: false, reserved: 5 });
    }
    status.set("W1", { status: "open", deleted: true });
    expect(lines([])[0]?.held).toBe(0);
    status.set("W1", { status: "on_hold" });
    expect(lines([mv("W1", "P", "A", -1)])[0]?.held).toBe(4);
    // a work order the device does not hold holds nothing
    status.delete("W1");
    expect(lines([])[0]?.held).toBe(0);
  });

  it("two rows of one line are summed (two offline reservations); a released row counts for nothing", () => {
    const lines = reservationLines(
      [
        res("R2", "W1", "P", "A", 2),
        res("R1", "W1", "P", "A", 3),
        res("R3", "W1", "P", "A", 7, true),
      ],
      [mv("W1", "P", "A", -1)],
      () => open("in_progress"),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ rows: ["R1", "R2"], reserved: 5, issued: 1, held: 4 });
    expect(reservationLines([res("R3", "W1", "P", "A", 7, true)], [], () => open())).toEqual([]);
  });

  it("reservationHolds: open, in progress and on hold hold; done, closed, removed and unknown do not", () => {
    expect(["open", "in_progress", "on_hold"].map((s) => reservationHolds({ status: s }))).toEqual([
      true,
      true,
      true,
    ]);
    expect(reservationHolds({ status: "done" })).toBe(false);
    expect(reservationHolds({ status: "closed" })).toBe(false);
    expect(reservationHolds({ status: "open", deleted: true })).toBe(false);
    expect(reservationHolds(undefined)).toBe(false);
  });

  it("available = on-hand − Σ held per storeroom; Reorder reads available; the shortage of a line", () => {
    const moves = [mv(null, "P", "A", 10, "receipt"), mv("W1", "P", "A", -2)];
    const lines = reservationLines(
      [res("R1", "W1", "P", "A", 5), res("R2", "W2", "P", "A", 6), res("R3", "W3", "P", "A", 4)],
      moves,
      (w) => (w === "W3" ? { status: "done" } : open()),
    );
    const stock = stockByPart(moves);
    const held = heldByPart(lines);
    expect(stockIn(stock, "P", "A")).toBe(8);
    expect(heldIn(held, "P", "A")).toBe(9); // 3 + 6, W3 released
    expect(availableIn(stock, held, "P", "A")).toBe(-1);
    expect(heldInRooms(held, "P", null)).toBe(9);
    expect(heldInRooms(held, "P", ["B"])).toBe(0);
    // on-hand 8 is above a minimum of 4, available −1 is not: Reorder up to the maximum of 10
    expect(reorderQty(8, { min_qty: 4, max_qty: 10 })).toBeNull();
    expect(reorderQty(availableIn(stock, held, "P", "A"), { min_qty: 4, max_qty: 10 })).toBe(11);
    // W1 holds 3, W2 holds 6, the shelf has 8: one of them is 1 short (the §103 ETA hook)
    const w2 = lines.find((l) => l.work_order_id === "W2");
    expect(w2 && shortBy(w2, stock, held)).toBe(1);
    const w3 = lines.find((l) => l.work_order_id === "W3");
    expect(w3 && shortBy(w3, stock, held)).toBe(0);
  });
});

// ----- properties -----

const WOS = ["W1", "W2", "W3"];
const PARTS = ["P", "Q"];
const ROOMS = ["A", "B", "C"];
const STATUSES = ["open", "in_progress", "on_hold", "done", "closed"];

const arbWorld = fc.record({
  reservations: fc.array(
    fc.record({
      wo: fc.constantFrom(...WOS),
      part: fc.constantFrom(...PARTS),
      room: fc.constantFrom(...ROOMS),
      qty: fc.integer({ min: 1, max: 20 }),
      deleted: fc.boolean(),
    }),
    { maxLength: 12 },
  ),
  movements: fc.array(
    fc.record({
      wo: fc.option(fc.constantFrom(...WOS), { nil: null }),
      part: fc.constantFrom(...PARTS),
      room: fc.constantFrom(...ROOMS),
      delta: fc.integer({ min: -15, max: 15 }).filter((d) => d !== 0),
      reason: fc.constantFrom("consumption", "return", "receipt", "adjustment"),
      retracted: fc.boolean(),
    }),
    { maxLength: 25 },
  ),
  status: fc.record({
    W1: fc.constantFrom(...STATUSES),
    W2: fc.constantFrom(...STATUSES),
    W3: fc.constantFrom(...STATUSES),
  }),
  deletedWo: fc.subarray(WOS),
});

type World = typeof arbWorld extends fc.Arbitrary<infer T> ? T : never;

function build(w: World) {
  const rows = w.reservations.map((r, i) =>
    res(`R${String(i).padStart(3, "0")}`, r.wo, r.part, r.room, r.qty, r.deleted),
  );
  const moves: ReservationMovement[] = w.movements.map((m) => ({
    part_id: m.part,
    storeroom_id: m.room,
    delta: m.delta,
    reason: m.reason,
    work_order_id: m.wo,
    retracted_by: m.retracted ? "X" : null,
  }));
  const statusOf = (wo: string) => ({
    status: w.status[wo as "W1"],
    deleted: w.deletedWo.includes(wo),
  });
  return { rows, moves, statusOf };
}

describe("properties of the projection (contracts §105.1–105.2)", () => {
  it("property: every line holds 0 ≤ held ≤ reserved, exactly max(0, reserved − max(0, issued)) while its work order holds and 0 otherwise", () => {
    fc.assert(
      fc.property(arbWorld, (w) => {
        const { rows, moves, statusOf } = build(w);
        for (const line of reservationLines(rows, moves, statusOf)) {
          // the model, from the inputs directly
          const reserved = rows
            .filter(
              (r) =>
                !r.deleted &&
                r.work_order_id === line.work_order_id &&
                r.part_id === line.part_id &&
                r.storeroom_id === line.storeroom_id,
            )
            .reduce((s, r) => s + r.qty, 0);
          const issued = -moves
            .filter(
              (m) =>
                (m.reason === "consumption" || m.reason === "return") &&
                !m.retracted_by &&
                m.work_order_id === line.work_order_id &&
                m.part_id === line.part_id &&
                m.storeroom_id === line.storeroom_id,
            )
            .reduce((s, m) => s + m.delta, 0);
          const st = statusOf(line.work_order_id);
          const holds = !st.deleted && ["open", "in_progress", "on_hold"].includes(st.status);
          const expected = holds ? Math.max(0, reserved - Math.max(0, issued)) : 0;
          if (line.reserved !== reserved || line.held !== expected) return false;
          if (line.held < 0 || line.held > line.reserved) return false;
        }
        return true;
      }),
      { numRuns: 1500 },
    );
  });

  it("property: available = on-hand − Σ held in every storeroom, and the site sum over a partition of the storerooms adds up", () => {
    fc.assert(
      fc.property(arbWorld, fc.subarray(ROOMS), (w, siteRooms) => {
        const { rows, moves, statusOf } = build(w);
        const lines = reservationLines(rows, moves, statusOf);
        const stock = stockByPart(moves);
        const held = heldByPart(lines);
        const rest = ROOMS.filter((r) => !siteRooms.includes(r));
        for (const p of PARTS) {
          let total = 0;
          for (const r of ROOMS) {
            const h = lines
              .filter((l) => l.part_id === p && l.storeroom_id === r)
              .reduce((s, l) => s + l.held, 0);
            if (heldIn(held, p, r) !== h) return false;
            if (availableIn(stock, held, p, r) !== stockIn(stock, p, r) - h) return false;
            total += h;
          }
          if (heldInRooms(held, p, null) !== total) return false;
          const site = stockInRooms(stock, p, siteRooms) - heldInRooms(held, p, siteRooms);
          const other = stockInRooms(stock, p, rest) - heldInRooms(held, p, rest);
          const all = stockInRooms(stock, p, ROOMS) - heldInRooms(held, p, null);
          if (Math.abs(site + other - all) > 1e-9) return false;
        }
        return true;
      }),
      { numRuns: 1500 },
    );
  });
});

// ----- the matrix (contracts §105.7): the role at the row's site -----

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const PEOPLE = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer, IDS.otherPerson];
const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });
const arbActor: fc.Arbitrary<Actor> = fc.oneof(
  fc
    .record({
      person: fc.constantFrom(...PEOPLE),
      a: arbSiteRole,
      b: arbSiteRole,
      c: arbSiteRole,
    })
    .map(({ person, a, b, c }) => {
      const roles: Record<string, Role> = {};
      if (a) roles[IDS.siteA] = a;
      if (b) roles[IDS.siteB] = b;
      if (c) roles[SITE_C] = c;
      return siteActor(person, roles);
    }),
  fc.record({
    person_id: fc.constantFrom(...PEOPLE),
    role: fc.constantFrom(...ROLES),
    site_ids: fc.subarray([IDS.siteA, IDS.siteB, SITE_C]),
  }),
);
const rank = (r: Role) => ROLES.indexOf(r);

/** The actor's role at a site as §68.2 words it, read from `site_roles` directly. */
function oracleRoleAt(a: Actor, site: string): Role | null {
  if (!a.site_ids.includes(site)) return null;
  if (a.role === "admin") return "admin";
  return a.site_roles?.[site] ?? a.role;
}

describe("part_reservation in the matrix (contracts §105.7)", () => {
  it("fixtures: a technician reserves, changes and releases at the site; an operator and a viewer never", () => {
    for (const action of ["create", "update", "delete"] as const) {
      const patch = action === "update" ? { qty: 3, updated_at: T0 + 1 } : undefined;
      expect(
        canWrite(actor("technician"), "part_reservation", action, ROWS.reservationA, patch).ok,
      ).toBe(true);
      expect(
        canWrite(actor("operator"), "part_reservation", action, ROWS.reservationA, patch).ok,
      ).toBe(false);
      expect(
        canWrite(actor("viewer"), "part_reservation", action, ROWS.reservationA, patch).ok,
      ).toBe(false);
    }
    expect(
      canWrite(actor("technician"), "part_reservation", "create", ROWS.reservationSiteB).ok,
    ).toBe(false);
    expect(canRead(actor("viewer"), "part_reservation", ROWS.reservationA)).toBe(true);
    expect(canRead(actor("operator"), "part_reservation", ROWS.reservationA)).toBe(false);
    expect(canRead(actor("technician"), "part_reservation", ROWS.reservationSiteB)).toBe(false);
  });

  it("property: read by a viewer or technician and up at the row's site, written by a technician and up there", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(IDS.siteA, IDS.siteB, SITE_C),
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        (a, site, action) => {
          const row = { ...ROWS.reservationA, site_id: site };
          const role = oracleRoleAt(a, site);
          const reads = role !== null && role !== "operator";
          const editable = action === "create" || action === "update" || action === "delete";
          const writes = editable && role !== null && rank(role) >= rank("technician");
          const patch = action === "update" ? { qty: 4, updated_at: T0 + 1 } : undefined;
          const d = canWrite(a, "part_reservation", action, row, patch, CTX);
          return (
            canRead(a, "part_reservation", row, CTX) === reads &&
            d.ok === writes &&
            (d.ok || d.reason.length > 0)
          );
        },
      ),
      { numRuns: 1500 },
    );
  });
});
