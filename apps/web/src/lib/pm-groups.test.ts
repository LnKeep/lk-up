// Nested PM on the web (contracts §98): the replica as the shared rule's view, the forecast that
// leaves out what an absorber takes (the calendar and the technician load read the same
// `scheduleOccurrences`), the form's Absorbs ↔ payload, and the list's «absorbed by».

import { mergeAbsorbed } from "@lkup/schema";
import { describe, expect, it } from "vitest";
import { scheduleOccurrences } from "./calendar.ts";
import { createPmPayload, emptyPmForm, pmPatchFor } from "./pm.ts";
import { absorbedByIndex, absorbOptions, pmGroupsOf } from "./pm-groups.ts";
import { endOfDayMs } from "./wo-form.ts";

const ZONE = "UTC";
const SITE = "01J0000000000000000000SITE";
const ASSET = "01J000000000000000000ASSET";
const M = "01J00000000000000000000MMM";
const W = "01J00000000000000000000WWW";
const day = (d: string) => endOfDayMs(d, ZONE) ?? 0;

function schedule(over: Record<string, unknown>) {
  return {
    site_id: SITE,
    asset_id: ASSET,
    title: "PM",
    interval_count: 1,
    interval_unit: "week",
    mode: "fixed",
    start_at: day("2026-10-05"),
    lead_days: 3,
    active: true,
    ...over,
  };
}

const monthly = schedule({
  title: "Monthly service",
  interval_unit: "month",
  start_at: day("2026-11-02"),
  absorbs_ids: [W],
});
const weekly = schedule({ title: "Weekly lube" });

function forecast(
  rows: Array<{ entity_id: string; fields: Record<string, unknown> }>,
  wos: Array<{ entity_id: string; fields: Record<string, unknown> }> = [],
) {
  const groups = pmGroupsOf(
    rows,
    wos,
    () => ZONE,
    () => undefined,
  );
  const at = (id: string) =>
    scheduleOccurrences(
      id,
      rows.find((r) => r.entity_id === id)?.fields ?? {},
      () => undefined,
      () => [],
      ZONE,
      day("2026-10-01"),
      day("2026-12-31"),
      groups,
    ).map((o) => new Date(o.at).toISOString().slice(0, 10));
  return { groups, at };
}

describe("the forecast leaves out what an absorber takes (contracts §98.2)", () => {
  it("the weekly dates in the monthly's window are gone; the monthly's stay", () => {
    const { groups, at } = forecast([
      { entity_id: M, fields: monthly },
      { entity_id: W, fields: weekly },
    ]);
    expect(groups).not.toBeNull();
    expect(at(M)).toEqual(["2026-11-02", "2026-12-02"]);
    const weeks = at(W);
    expect(weeks).not.toContain("2026-11-02");
    // 30 Nov is within three days of 2 Dec
    expect(weeks).not.toContain("2026-11-30");
    expect(weeks).toContain("2026-10-26");
    expect(weeks).toContain("2026-11-09");
    expect(weeks).toContain("2026-12-07");
  });

  it("no absorption: no view, the forecast as before", () => {
    const { groups, at } = forecast([
      { entity_id: M, fields: { ...monthly, absorbs_ids: null } },
      { entity_id: W, fields: weekly },
    ]);
    expect(groups).toBeNull();
    expect(at(W)).toContain("2026-11-02");
  });

  it("a date an absorber's work order took (listed) is gone too, even after the absorber moved on", () => {
    const snapshot = mergeAbsorbed(null, [
      { pm_id: W, title: "Weekly lube", items: [], dues: [day("2026-11-02")] },
    ]);
    const { at } = forecast(
      [
        // the monthly generated 2 Nov already: its current date is 2 Dec
        { entity_id: M, fields: { ...monthly, next_due_at: day("2026-12-02") } },
        { entity_id: W, fields: { ...weekly, next_due_at: day("2026-11-02") } },
      ],
      [
        {
          entity_id: "01J0000000000000000000WO01",
          fields: { source_pm_id: M, checklist_snapshot: snapshot },
        },
      ],
    );
    expect(at(W)[0]).toBe("2026-11-09");
  });
});

describe("the form and the list", () => {
  const rows = [
    { entity_id: M, fields: monthly },
    { entity_id: W, fields: weekly },
    {
      entity_id: "01J0000000000000000000OTHR",
      fields: schedule({ asset_id: "01J00000000000000000ASSET2" }),
    },
    { entity_id: "01J0000000000000000000YEAR", fields: schedule({ interval_unit: "year" }) },
  ];

  it("Absorbs offers the shorter calendar schedules of the same asset, never itself", () => {
    expect(absorbOptions(M, monthly, rows).map((o) => o.title)).toEqual(["Weekly lube"]);
    expect(absorbOptions(W, weekly, rows)).toEqual([]);
    // one named already that no longer fits stays, to be taken off
    expect(
      absorbOptions(W, { ...weekly, absorbs_ids: ["01J0000000000000000000YEAR"] }, rows).map(
        (o) => o.title,
      ),
    ).toEqual(["PM"]);
  });

  it("the payload carries absorbs_ids; an edit writes the whole list; a meter schedule none", () => {
    const values = {
      ...emptyPmForm(SITE),
      title: "Monthly service",
      asset_id: ASSET,
      start_date: "2026-11-02",
      absorbs_ids: [W],
    };
    expect(createPmPayload(values, ZONE).absorbs_ids).toEqual([W]);
    expect(createPmPayload({ ...values, absorbs_ids: [] }, ZONE)).not.toHaveProperty("absorbs_ids");
    expect(pmPatchFor({ ...values, absorbs_ids: [] }, values, ZONE, 0)).toEqual({
      absorbs_ids: [W],
    });
    expect(pmPatchFor(values, { ...values, absorbs_ids: [] }, ZONE, 0)).toEqual({
      absorbs_ids: null,
    });
    const meter = { ...values, trigger: { ...values.trigger, trigger: "meter" as const } };
    expect(createPmPayload(meter, ZONE)).not.toHaveProperty("absorbs_ids");
  });

  it("«absorbed by» names the absorbers whose absorption still fits", () => {
    const index = absorbedByIndex([
      ...rows,
      {
        entity_id: "01J0000000000000000000QUAR",
        fields: schedule({
          title: "Quarterly",
          interval_unit: "month",
          interval_count: 3,
          absorbs_ids: [W, M],
        }),
      },
      {
        entity_id: "01J0000000000000000000GONE",
        fields: schedule({ title: "Gone", interval_unit: "year", absorbs_ids: [W], deleted_at: 1 }),
      },
    ]);
    expect(index.get(W)).toEqual(["Monthly service", "Quarterly"]);
    expect(index.get(M)).toEqual(["Quarterly"]);
  });
});
