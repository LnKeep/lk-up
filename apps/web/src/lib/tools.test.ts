// The app's side of tools (contracts §106): the writes of Check out (a hand-over first, then the
// checkout; only what is set) and Check in, who may check out and check in by the role at the
// tool's site (the matrix repeated), the next PM due, and the Tools list's rows, filters and order.

import type { Actor, ToolCheckout, ToolState } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  filterTools,
  sortTools,
  TOOL_STATE_FILTERS,
  type ToolListRow,
  toolListRow,
} from "./lists/tools.tsx";
import {
  checkinWrites,
  checkoutWrites,
  closableBy,
  mayCheckIn,
  mayCheckOut,
  nextPmDue,
} from "./tools.ts";

const SITE = "01SITEA0000000000000000000";
const OTHER_SITE = "01SITEB0000000000000000000";
const ME = "01PERSONME0000000000000000";
const ANN = "01PERSONANN000000000000000";
const ASSET = "01ASSET0000000000000000000";

function checkout(id: string, person: string, extra: Partial<ToolCheckout> = {}): ToolCheckout {
  return {
    id,
    asset_id: ASSET,
    site_id: SITE,
    person_id: person,
    by: person,
    at: 1_000,
    work_order_id: null,
    due_back_at: null,
    note: null,
    hlc: id,
    op_id: id,
    checkins: [],
    ...extra,
  };
}

function state(open: ToolCheckout[], overdue = false): ToolState {
  return {
    asset_id: ASSET,
    kind: open.length === 0 ? "in" : open.length === 1 ? "out" : "twice",
    open,
    overdue,
    history: [...open].reverse(),
  };
}

const actorAt = (role: Actor["role"], person = ME): Actor => ({
  person_id: person,
  role,
  site_ids: [SITE],
});

describe("Check out and Check in (contracts §106.5)", () => {
  it("a hand-over first, then the checkout, carrying only what is set", () => {
    const theirs = checkout("CO1", ANN);
    expect(
      checkoutWrites({ site_id: SITE, asset_id: ASSET, person_id: ME, due_back_at: 5 }, [theirs]),
    ).toEqual([
      {
        entity: "tool_checkin",
        kind: "append",
        payload: { site_id: SITE, asset_id: ASSET, checkout_id: "CO1" },
      },
      {
        entity: "tool_checkout",
        kind: "append",
        payload: { site_id: SITE, asset_id: ASSET, person_id: ME, due_back_at: 5 },
      },
    ]);
    expect(
      checkoutWrites(
        {
          site_id: SITE,
          asset_id: ASSET,
          person_id: ANN,
          work_order_id: "WO",
          due_back_at: null,
          note: "Bolts",
        },
        [],
      ),
    ).toEqual([
      {
        entity: "tool_checkout",
        kind: "append",
        payload: {
          site_id: SITE,
          asset_id: ASSET,
          person_id: ANN,
          work_order_id: "WO",
          note: "Bolts",
        },
      },
    ]);
    expect(checkinWrites([theirs], "Back")).toEqual([
      {
        entity: "tool_checkin",
        kind: "append",
        payload: { site_id: SITE, asset_id: ASSET, checkout_id: "CO1", note: "Back" },
      },
    ]);
  });

  it("who may: technicians and up for anyone, an operator for themselves, viewers never; nobody outside the site", () => {
    const mine = checkout("CO1", ME);
    const anns = checkout("CO2", ANN);
    for (const role of ["technician", "manager", "admin"] as const) {
      expect(mayCheckOut(actorAt(role), SITE, ANN), role).toBe(true);
      expect(mayCheckIn(actorAt(role), anns), role).toBe(true);
      expect(
        closableBy(actorAt(role), state([mine, anns])).map((c) => c.id),
        role,
      ).toEqual(["CO1", "CO2"]);
    }
    expect(mayCheckOut(actorAt("operator"), SITE, ME)).toBe(true);
    expect(mayCheckOut(actorAt("operator"), SITE, ANN)).toBe(false);
    expect(closableBy(actorAt("operator"), state([mine, anns])).map((c) => c.id)).toEqual(["CO1"]);
    expect(mayCheckOut(actorAt("viewer"), SITE, ME)).toBe(false);
    expect(mayCheckIn(actorAt("viewer"), mine)).toBe(false);
    expect(mayCheckOut(actorAt("technician"), OTHER_SITE, ME)).toBe(false);
    expect(mayCheckIn(actorAt("technician"), { ...anns, site_id: OTHER_SITE })).toBe(false);
    expect(mayCheckOut(null, SITE, ME)).toBe(false);
  });

  it("the next PM due: the earliest next due of the asset's active schedules", () => {
    const pm = (id: string, fields: Record<string, unknown>) =>
      ({
        cls: "editable",
        entity: "pm_schedule",
        entity_id: id,
        fields,
        _clocks: {},
      }) as EditableState;
    expect(
      nextPmDue(
        [
          pm("A", { asset_id: ASSET, next_due_at: 300 }),
          pm("B", { asset_id: ASSET, next_due_at: 100, active: false }),
          pm("C", { asset_id: ASSET, next_due_at: 200 }),
          pm("D", { asset_id: "other", next_due_at: 50 }),
          pm("E", { asset_id: ASSET, next_due_at: null }),
        ],
        ASSET,
      ),
    ).toEqual({ at: 200, scheduleId: "C" });
    expect(nextPmDue([], ASSET)).toBeNull();
  });
});

const names: Record<string, string> = { [ME]: "Me Myself", [ANN]: "Ann Fitter" };

function row(id: string, open: ToolCheckout[], overdue = false, site = SITE): ToolListRow {
  return toolListRow({
    asset: { id, site_id: site, code: `T-${id}`, name: `Tool ${id}`, serial: null },
    crib: "Tool room",
    state: state(open, overdue),
    nameOf: (p) => names[p] ?? "",
    woNumberOf: (w) => (w === "WO" ? "WO-12" : undefined),
    nextPm: null,
  });
}

describe("the Tools list (contracts §106.5)", () => {
  it("a row: holders, since, the earliest due-back, the work orders", () => {
    const r = row("1", [
      checkout("CO1", ANN, { at: 10, due_back_at: 500, work_order_id: "WO" }),
      checkout("CO2", ME, { at: 20, due_back_at: 400 }),
    ]);
    expect(r).toMatchObject({
      kind: "twice",
      holders: [ANN, ME],
      holderNames: "Ann Fitter, Me Myself",
      since: 10,
      due: 400,
      workOrders: "WO-12",
      crib: "Tool room",
    });
    expect(row("2", [])).toMatchObject({ kind: "in", holders: [], since: null, due: null });
  });

  it("property: each State value keeps exactly its rows; Holder «me» is the person; search over code, name and holders", () => {
    const arbRow = fc
      .record({
        id: fc.integer({ min: 1, max: 99 }).map(String),
        holders: fc.subarray([ME, ANN]),
        overdue: fc.boolean(),
        site: fc.constantFrom(SITE, OTHER_SITE),
      })
      .map(({ id, holders, overdue, site }) =>
        row(
          id,
          holders.map((h, i) => checkout(`CO${id}${i}`, h, { due_back_at: 100 })),
          overdue && holders.length > 0,
          site,
        ),
      );
    fc.assert(
      fc.property(
        fc.array(arbRow, { maxLength: 8 }),
        fc.subarray([...TOOL_STATE_FILTERS]),
        fc.constantFrom(null, "me", ANN),
        (rows, states, holder) => {
          const query = {
            filters: {
              ...(states.length > 0 ? { state: states } : {}),
              ...(holder ? { holder: [holder] } : {}),
            },
            sort: null,
            q: "",
          };
          const got = filterTools(rows, query, ME);
          const want = rows.filter((r) => {
            const okState =
              states.length === 0 ||
              states.some((s) =>
                s === "in"
                  ? r.kind === "in"
                  : s === "out"
                    ? r.kind !== "in"
                    : s === "overdue"
                      ? r.overdue
                      : r.kind === "twice",
              );
            const who = holder === "me" ? ME : holder;
            return okState && (who === null || r.holders.includes(who));
          });
          expect(got).toEqual(want);
        },
      ),
      { numRuns: 300 },
    );
    const rows = [row("1", [checkout("CO1", ANN)]), row("2", [])];
    const q = (text: string) => filterTools(rows, { filters: {}, sort: null, q: text }, ME);
    expect(q("ann").map((r) => r.id)).toEqual(["1"]);
    expect(q("t-2").map((r) => r.id)).toEqual(["2"]);
  });

  it("the default order: overdue, then out by due back, then out twice, then in the crib by name", () => {
    const rows = [
      row("in-b", []),
      row("twice", [checkout("A", ME), checkout("B", ANN)]),
      row("out-late", [checkout("C", ME, { due_back_at: 900 })]),
      row("overdue", [checkout("D", ANN, { due_back_at: 1 })], true),
      row("out-soon", [checkout("E", ANN, { due_back_at: 300 })]),
      row("in-a", []),
    ];
    expect(sortTools(rows, null).map((r) => r.id)).toEqual([
      "overdue",
      "out-soon",
      "out-late",
      "twice",
      "in-a",
      "in-b",
    ]);
    expect(
      sortTools(rows, { key: "due", dir: "desc" })
        .map((r) => r.id)
        .slice(0, 3),
    ).toEqual(["out-late", "out-soon", "overdue"]);
  });
});
