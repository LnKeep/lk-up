// Time & cost of a work order (contracts §40): rows from states (a retract is a cancellation, the
// struck original stays marked), the parts lines of §36, the totals, who edits helpers and logs
// whose time, the day in the site's zone, the forms' checks and the payloads they write.

import type { Actor } from "@lkup/schema";
import type { AppendRow, EditableState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  checkCostForm,
  checkLaborForm,
  costPayload,
  costRetractPayload,
  costsOf,
  dayInZone,
  dayStartMs,
  durationOf,
  formatMoney,
  helpersOf,
  helpersPatch,
  laborEntriesOf,
  laborPayload,
  laborRetractPayload,
  mayAddCost,
  mayEditHelpers,
  mayLogTime,
  mayRetractCost,
  parseAmount,
  partsUsesOf,
  peopleForTime,
  totalsOf,
  worksOn,
} from "./labor.ts";

const SITE = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const WO = "01JBBBBBBBBBBBBBBBBBBBBBBB";
const TOM = "01JCCCCCCCCCCCCCCCCCCCCCCC";
const OLGA = "01JDDDDDDDDDDDDDDDDDDDDDDD";
const MIA = "01JEEEEEEEEEEEEEEEEEEEEEEE";
const OTHER = "01JFFFFFFFFFFFFFFFFFFFFFFF";
const LA = "America/Los_Angeles";

function wo(extra: Record<string, unknown> = {}): EditableState {
  return {
    cls: "editable",
    entity: "work_order",
    entity_id: WO,
    fields: { site_id: SITE, title: "Belt", status: "open", assignee_id: TOM, ...extra },
    _clocks: {},
  };
}

function person(id: string, hourly_rate: number | null): EditableState {
  return {
    cls: "editable",
    entity: "person",
    entity_id: id,
    fields: { name: id, hourly_rate },
    _clocks: {},
  };
}

function row(
  entity: string,
  id: string,
  fields: Record<string, unknown>,
  retractedBy: string | null = null,
): AppendRow {
  return {
    cls: "row",
    entity,
    entity_id: id,
    op_id: id,
    hlc: id,
    actor_id: "p",
    fields: { site_id: SITE, work_order_id: WO, by: TOM, at: 1_000, ...fields },
    retracted_by: retractedBy,
  };
}

const actor = (role: Actor["role"], person_id = TOM): Actor => ({
  person_id,
  role,
  site_ids: [SITE],
});

describe("rows from the replica", () => {
  it("entries oldest first, the retracted one marked, the cancelling copy left out", () => {
    const rows = [
      row("labor_entry", "e2", {
        person_id: TOM,
        minutes: 30,
        rate_at: 30,
        worked_on: 500,
        at: 2_000,
      }),
      row(
        "labor_entry",
        "e1",
        { person_id: OLGA, minutes: 90, rate_at: null, worked_on: 500 },
        "r1",
      ),
      row("labor_entry", "r1", {
        person_id: OLGA,
        minutes: 90,
        rate_at: null,
        worked_on: 500,
        retracts: "e1",
        at: 3_000,
      }),
      row("labor_entry", "x", { person_id: TOM, minutes: 10, worked_on: 1, work_order_id: OTHER }),
    ];
    const entries = laborEntriesOf(rows, WO);
    expect(entries.map((e) => [e.id, e.minutes, e.rate_at, e.retracted])).toEqual([
      ["e1", 90, null, true],
      ["e2", 30, 30, false],
    ]);
    const costs = costsOf(
      [
        row("additional_cost", "c1", { amount: 250, label: "Crane hire", note: "Half a day" }),
        row("additional_cost", "c0", { amount: 5, label: "Taxi", retracts: "zz" }),
      ],
      WO,
    );
    expect(costs).toHaveLength(1);
    expect(costs[0]).toMatchObject({ label: "Crane hire", amount: 250, note: "Half a day" });
  });

  it("parts: the work order's consumption and return movements, nothing else (contracts §36)", () => {
    const parts = partsUsesOf(
      [
        row("inventory_movement", "m1", {
          part_id: "p",
          delta: -2,
          reason: "consumption",
          unit_cost_at: 12.5,
        }),
        row("inventory_movement", "m2", {
          part_id: "p",
          delta: 1,
          reason: "return",
          unit_cost_at: 12.5,
          at: 1_001,
        }),
        row("inventory_movement", "m3", {
          part_id: "p",
          delta: 5,
          reason: "receipt",
          unit_cost_at: 1,
        }),
        row("inventory_movement", "m4", {
          part_id: "p",
          delta: -1,
          reason: "consumption",
          work_order_id: OTHER,
        }),
        row("inventory_movement", "m5", { part_id: "p", delta: -1, reason: "consumption" }, "r"),
      ],
      WO,
    );
    expect(parts.map((p) => [p.id, p.delta])).toEqual([
      ["m1", -2],
      ["m2", 1],
    ]);
    const totals = totalsOf(
      laborEntriesOf(
        [row("labor_entry", "e", { person_id: TOM, minutes: 90, rate_at: 30, worked_on: 1 })],
        WO,
      ),
      parts,
      costsOf([row("additional_cost", "c", { amount: 250, label: "Crane" })], WO),
    );
    expect(totals).toMatchObject({
      labor_cost: 45,
      parts_cost: 12.5,
      other_cost: 250,
      total: 307.5,
    });
    expect(totals.incomplete).toBe(false);
  });
});

describe("the matrix in the UI", () => {
  it("helpers: the assignee and managers edit them, an operator assignee or another technician does not", () => {
    expect(mayEditHelpers(actor("technician", TOM), wo())).toBe(true);
    expect(mayEditHelpers(actor("manager", MIA), wo())).toBe(true);
    expect(mayEditHelpers(actor("technician", OTHER), wo())).toBe(false);
    expect(mayEditHelpers(actor("operator", TOM), wo())).toBe(false);
    expect(mayEditHelpers(null, wo())).toBe(false);
    expect(worksOn(wo({ helper_ids: [OLGA] }), OLGA)).toBe(true);
    expect(worksOn(wo(), OLGA)).toBe(false);
    expect(helpersOf(wo({ helper_ids: [OLGA, 7, "x"] }))).toEqual([OLGA, "x"]);
    expect(helpersOf(wo())).toEqual([]);
  });

  it("time: whose time the form offers; costs and retracts", () => {
    const members = [MIA, OLGA, TOM, OTHER];
    const helped = wo({ helper_ids: [OLGA] });
    expect(peopleForTime(actor("manager", MIA), helped, members)).toEqual(members);
    expect(peopleForTime(actor("technician", TOM), helped, members)).toEqual([TOM, OLGA]);
    // a technician who is not on it logs their own time or the people's on it
    expect(peopleForTime(actor("technician", OTHER), helped, members)).toEqual([OTHER, TOM, OLGA]);
    // an operator never sees the section, and the matrix agrees for the form
    expect(peopleForTime(actor("operator", OLGA), helped, members)).toEqual([]);
    expect(mayLogTime(actor("technician", TOM), helped, MIA)).toBe(false);
    expect(mayLogTime(actor("manager", MIA), helped, OTHER)).toBe(true);
    expect(mayAddCost(actor("technician", OTHER), helped)).toBe(true);
    expect(mayAddCost(actor("operator", OLGA), helped)).toBe(false);
    expect(mayRetractCost(actor("technician", TOM), helped)).toBe(false);
    expect(mayRetractCost(actor("manager", MIA), helped)).toBe(true);
    expect(mayRetractCost(actor("manager", MIA), wo({ site_id: OTHER }))).toBe(false);
  });
});

describe("the day worked", () => {
  it("is the start of the chosen date in the site's zone, and today reads back", () => {
    // 2026-09-27 00:00 in Los Angeles = 07:00 UTC
    expect(dayStartMs("2026-09-27", LA)).toBe(Date.UTC(2026, 8, 27, 7));
    expect(dayStartMs("2026-09-27", "UTC")).toBe(Date.UTC(2026, 8, 27));
    expect(dayInZone(Date.UTC(2026, 8, 27, 17), LA)).toBe("2026-09-27");
    expect(dayInZone(Date.UTC(2026, 8, 28, 5), LA)).toBe("2026-09-27");
    expect(dayInZone(dayStartMs("2026-02-28", LA) ?? 0, LA)).toBe("2026-02-28");
    for (const bad of ["", "2026-13-01", "2026-02-30", "yesterday", "26-09-27"]) {
      expect(dayStartMs(bad, LA), bad).toBeNull();
    }
  });
});

describe("forms and payloads", () => {
  it("checks the time form: a person, hours and minutes (empty = 0, at least a minute), a day", () => {
    const ok = { person_id: TOM, hours: "1", minutes: "30", worked_on: "2026-09-27", note: "" };
    expect(checkLaborForm(ok, LA)).toBeNull();
    expect(checkLaborForm({ ...ok, person_id: "" }, LA)).toBe("person_required");
    // either field may stay empty; both empty or both zero is no time at all
    expect(checkLaborForm({ ...ok, hours: "" }, LA)).toBeNull();
    expect(checkLaborForm({ ...ok, minutes: "" }, LA)).toBeNull();
    expect(checkLaborForm({ ...ok, hours: "", minutes: "" }, LA)).toBe("duration_zero");
    expect(checkLaborForm({ ...ok, hours: "0", minutes: "0" }, LA)).toBe("duration_zero");
    // minutes 0–59, hours whole, a day at most
    expect(checkLaborForm({ ...ok, minutes: "60" }, LA)).toBe("minutes_invalid");
    expect(checkLaborForm({ ...ok, minutes: "1.5" }, LA)).toBe("minutes_invalid");
    expect(checkLaborForm({ ...ok, hours: "1.5" }, LA)).toBe("hours_invalid");
    expect(checkLaborForm({ ...ok, hours: "25", minutes: "" }, LA)).toBe("hours_invalid");
    expect(checkLaborForm({ ...ok, hours: "24", minutes: "" }, LA)).toBeNull();
    expect(checkLaborForm({ ...ok, hours: "24", minutes: "1" }, LA)).toBe("duration_too_long");
    expect(checkLaborForm({ ...ok, worked_on: "" }, LA)).toBe("day_invalid");
  });

  it("the pair makes the total minutes stored as before", () => {
    expect(durationOf("1", "30")).toEqual({ minutes: 90 });
    expect(durationOf("", "45")).toEqual({ minutes: 45 });
    expect(durationOf(" 2 ", "")).toEqual({ minutes: 120 });
    expect(durationOf("0", "1")).toEqual({ minutes: 1 });
    expect(durationOf("24", "0")).toEqual({ minutes: 1440 });
  });

  it("checks the cost form: a label of 1–80, an amount of 0 or more (a comma decimal accepted)", () => {
    const ok = { label: "Crane hire", amount: "250", note: "" };
    expect(checkCostForm(ok)).toBeNull();
    expect(checkCostForm({ ...ok, label: "  " })).toBe("label_required");
    expect(checkCostForm({ ...ok, label: "x".repeat(81) })).toBe("label_too_long");
    expect(checkCostForm({ ...ok, amount: "-1" })).toBe("amount_invalid");
    expect(checkCostForm({ ...ok, amount: "abc" })).toBe("amount_invalid");
    expect(parseAmount("12,50")).toBe(12.5);
    expect(parseAmount("1 250")).toBe(1250);
    expect(parseAmount("0")).toBe(0);
    expect(parseAmount("12.345")).toBe(12.35);
    expect(parseAmount("")).toBeNull();
  });

  it("the entry copies the person's rate (null without one) and the day; only a typed note travels", () => {
    const values = {
      person_id: TOM,
      hours: "1",
      minutes: "30",
      worked_on: "2026-09-27",
      note: "  ",
    };
    expect(laborPayload(values, wo(), person(TOM, 38), LA)).toEqual({
      site_id: SITE,
      work_order_id: WO,
      person_id: TOM,
      minutes: 90,
      rate_at: 38,
      worked_on: Date.UTC(2026, 8, 27, 7),
    });
    expect(
      laborPayload({ ...values, note: " Late shift " }, wo(), person(TOM, null), LA),
    ).toMatchObject({
      rate_at: null,
      note: "Late shift",
    });
    expect(laborPayload(values, wo(), undefined, LA).rate_at).toBeNull();
    expect(() =>
      laborPayload({ ...values, hours: "", minutes: "" }, wo(), undefined, LA),
    ).toThrow();
    expect(costPayload({ label: " Crane hire ", amount: "250,50", note: "" }, wo())).toEqual({
      site_id: SITE,
      work_order_id: WO,
      amount: 250.5,
      label: "Crane hire",
    });
  });

  it("a retract is the copy plus retracts; the helpers patch drops the assignee and duplicates, null when empty", () => {
    const [entry] = laborEntriesOf(
      [
        row("labor_entry", "e1", {
          person_id: OLGA,
          minutes: 45,
          rate_at: null,
          worked_on: 500,
          note: "n",
        }),
      ],
      WO,
    );
    if (!entry) throw new Error("no entry");
    expect(laborRetractPayload(entry, SITE)).toEqual({
      site_id: SITE,
      work_order_id: WO,
      person_id: OLGA,
      minutes: 45,
      rate_at: null,
      worked_on: 500,
      note: "n",
      retracts: "e1",
    });
    const [cost] = costsOf(
      [row("additional_cost", "c1", { amount: 250, label: "Crane hire" })],
      WO,
    );
    if (!cost) throw new Error("no cost");
    expect(costRetractPayload(cost, SITE)).toEqual({
      site_id: SITE,
      work_order_id: WO,
      amount: 250,
      label: "Crane hire",
      retracts: "c1",
    });
    expect(helpersPatch([OLGA, TOM, OLGA, ""], TOM)).toEqual({ helper_ids: [OLGA] });
    expect(helpersPatch([TOM], TOM)).toEqual({ helper_ids: null });
    expect(helpersPatch([], null)).toEqual({ helper_ids: null });
  });

  it("money reads in the org's currency; an unknown code still shows the number", () => {
    expect(formatMoney(45, "USD", "en-US")).toBe("$45.00");
    expect(formatMoney(1250.5, "EUR", "es")).toMatch(/1250,50|1\.250,50/);
    expect(formatMoney(3, "NOPE", "en")).toBe("NOPE 3.00");
  });
});
