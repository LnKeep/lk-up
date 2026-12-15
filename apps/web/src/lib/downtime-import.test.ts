import { describe, expect, it } from "vitest";
import {
  autoMapDowntimeColumns,
  type DowntimeImportContext,
  downtimeImportWrites,
  planDowntimeImport,
} from "./downtime-import.ts";
import { readWhen } from "./wo-import.ts";

const ZONE = "America/Los_Angeles";
const SITE = "site1";
const at = (text: string, end = false) => readWhen(text, ZONE, end)?.ms ?? Number.NaN;
const NOW = at("2026-10-20 12:00");

function ctx(over: Partial<DowntimeImportContext> = {}): DowntimeImportContext {
  return {
    sites: [{ id: SITE, name: "Rancho line" }],
    defaultSiteId: SITE,
    knownSites: [
      { id: SITE, name: "Rancho line", code: "RL" },
      { id: "site2", name: "Other plant", code: "OP" },
    ],
    assets: [
      { id: "a1", site_id: SITE, code: "A-0012", name: "Sealer 1" },
      { id: "a2", site_id: SITE, code: "A-0031", name: "Compressor" },
      { id: "a3", site_id: "site2", code: "A-0012", name: "Elsewhere" },
    ],
    reasonDefs: [{ id: "d1", site_id: null, label: "Waiting for parts" }],
    workOrders: [{ id: "w1", site_id: SITE, number: "WO-7", external_ref: "OLD-42" }],
    events: [],
    zones: new Map([[SITE, ZONE]]),
    now: NOW,
    ...over,
  };
}

const HEADER = ["asset", "started", "ended", "minutes", "reason", "note", "work order"];
const MAP = autoMapDowntimeColumns(HEADER);

function plan(rows: string[][], over: Partial<DowntimeImportContext> = {}) {
  return planDowntimeImport([HEADER, ...rows], MAP, ctx(over));
}

describe("the downtime import (contracts §143)", () => {
  it("matches English and Spanish headers", () => {
    expect(MAP).toEqual(["asset", "started", "ended", "minutes", "reason", "note", "work_order"]);
    expect(
      autoMapDowntimeColumns([
        "Máquina",
        "Inicio",
        "Fin",
        "Horas",
        "Motivo",
        "Comentario",
        "Planta",
        "x",
      ]),
    ).toEqual(["asset", "started", "ended", "hours", "reason", "note", "site", null]);
    expect(
      autoMapDowntimeColumns(["Equipment", "Down since", "Running again", "Duration"]),
    ).toEqual(["asset", "started", "ended", "minutes"]);
  });

  it("reads a clean row: the machine by code, the times in the site's zone, a built-in reason, the work order", () => {
    const p = plan([
      ["A-0012", "2025-03-04 08:15", "2025-03-04 16:40", "", "breakdown", "Belt torn", "WO-7"],
    ]);
    expect(p.rows[0]?.problems).toEqual([]);
    expect(p.rows[0]?.action).toBe("new");
    expect(p.creates).toEqual([
      {
        site_id: SITE,
        asset_id: "a1",
        started_at: at("2025-03-04 08:15"),
        ended_at: at("2025-03-04 16:40"),
        reason: "breakdown",
        reason_def: null,
        note: "Belt torn",
        work_order_id: "w1",
      },
    ]);
    expect(p.reasonDefs).toEqual([]);
  });

  it("the machine by name, the work order by the old ref, a day alone as a whole day", () => {
    const p = plan([["sealer 1", "2025-03-04", "2025-03-04", "", "", "", "old-42"]]);
    const c = p.creates[0];
    expect(c?.asset_id).toBe("a1");
    expect(c?.work_order_id).toBe("w1");
    expect(c?.started_at).toBe(at("2025-03-04"));
    expect(c?.ended_at).toBe(at("2025-03-04", true));
    // an empty reason cell is a stop nobody gave a reason (contracts §144)
    expect(c?.reason).toBe("unspecified");
    expect(c?.reason_def).toBeNull();
    expect(p.rows[0]?.values.reason_text).toBe("");
  });

  it("minutes or hours give the end when there is none; an end wins over them", () => {
    const p = plan([
      ["A-0012", "2025-03-04 08:00", "", "90", "", "", ""],
      ["A-0012", "2025-03-05 08:00", "2025-03-05 09:00", "600", "", "", ""],
    ]);
    expect(p.creates[0]?.ended_at).toBe(at("2025-03-04 09:30"));
    expect(p.creates[1]?.ended_at).toBe(at("2025-03-05 09:00"));
    const hours = planDowntimeImport(
      [
        ["asset", "started", "hours"],
        ["A-0031", "2025-03-04 08:00", "1,5"],
      ],
      autoMapDowntimeColumns(["asset", "started", "hours"]),
      ctx(),
    );
    expect(hours.creates[0]?.ended_at).toBe(at("2025-03-04 09:30"));
  });

  it("reasons: built-in words in two languages, an existing reason, a new one created once", () => {
    const p = plan([
      ["A-0012", "2025-03-04 08:00", "2025-03-04 09:00", "", "sin material", "", ""],
      ["A-0012", "2025-03-05 08:00", "2025-03-05 09:00", "", "Waiting for parts", "", ""],
      ["A-0012", "2025-03-06 08:00", "2025-03-06 09:00", "", "Film jam", "", ""],
      ["A-0031", "2025-03-06 08:00", "2025-03-06 09:00", "", "film JAM", "", ""],
      ["A-0031", "2025-03-07 08:00", "2025-03-07 09:00", "", "Planned stop", "", ""],
    ]);
    expect(p.creates.map((c) => [c.reason, c.reason_def])).toEqual([
      ["no_material", null],
      ["other", { id: "d1" }],
      ["other", { key: `${SITE}|film jam` }],
      ["other", { key: `${SITE}|film jam` }],
      ["planned", null],
    ]);
    expect(p.reasonDefs).toEqual([{ key: `${SITE}|film jam`, site_id: SITE, label: "Film jam" }]);
  });

  it("problems: every kind, each on its row", () => {
    const long = "x".repeat(2001);
    const p = plan([
      ["", "2025-03-04 08:00", "", "", "", "", ""],
      ["A-9999", "2025-03-04 08:00", "", "", "", "", ""],
      ["A-0012", "", "", "", "", "", ""],
      ["A-0012", "yesterday", "", "", "", "", ""],
      ["A-0012", "2027-01-01 08:00", "", "", "", "", ""],
      ["A-0012", "2025-03-04 08:00", "soon", "", "", "", ""],
      ["A-0012", "2025-03-05 08:00", "2025-03-05 07:00", "", "", "", ""],
      ["A-0012", "2025-03-06 08:00", "", "ninety", "", "", ""],
      ["A-0012", "2025-03-07 08:00", "2025-03-07 09:00", "", "", long, ""],
      ["A-0012", "2025-03-08 08:00", "2025-03-08 09:00", "", "", "", "WO-999"],
      ["A-0012", "2025-03-09 08:00", "2025-03-09 09:00", "", "", "", ""],
      ["A-0012", "2025-03-09 08:00", "2025-03-09 10:00", "", "", "", ""],
    ]);
    const kinds = p.rows.map((r) => r.problems.map((x) => x.kind));
    expect(kinds).toEqual([
      ["asset_missing"],
      ["asset_not_found"],
      ["started_missing"],
      ["date_invalid"],
      ["date_in_future"],
      ["date_invalid"],
      ["end_before_start"],
      ["duration_invalid"],
      ["too_long"],
      ["work_order_not_found"],
      ["duplicate_in_file"],
      ["duplicate_in_file"],
    ]);
    expect(p.creates).toEqual([]);
    expect(p.rows.every((r) => r.action === "problem")).toBe(true);
  });

  it("the site column: a known site, an unknown one, one the actor may not write", () => {
    const header = ["asset", "started", "ended", "site"];
    const rows = [
      header,
      ["A-0012", "2025-03-04 08:00", "2025-03-04 09:00", "RL"],
      ["A-0012", "2025-03-05 08:00", "2025-03-05 09:00", "Nowhere"],
      ["A-0012", "2025-03-06 08:00", "2025-03-06 09:00", "Other plant"],
    ];
    const p = planDowntimeImport(rows, autoMapDowntimeColumns(header), ctx());
    expect(p.rows.map((r) => r.problems.map((x) => x.kind))).toEqual([
      [],
      ["unknown_value"],
      ["not_allowed"],
    ]);
  });

  it("the words of the honest reasons, in two languages (contracts §144)", () => {
    const words: Array<[string, string]> = [
      ["not specified", "unspecified"],
      ["Unspecified", "unspecified"],
      ["unknown", "unspecified"],
      ["Sin especificar", "unspecified"],
      ["desconocido", "unspecified"],
      ["Desconocida", "unspecified"],
      ["operator error", "operator_error"],
      ["Operator", "operator_error"],
      ["error del operador", "operator_error"],
      ["Error de operador", "operator_error"],
      ["operator_error", "operator_error"],
      ["bad material", "bad_material"],
      ["Defective material", "bad_material"],
      ["material defectuoso", "bad_material"],
      ["Mal material", "bad_material"],
      ["bad_material", "bad_material"],
    ];
    const p = plan(
      words.map(([word], i) => [
        "A-0012",
        `2025-03-${String(i + 1).padStart(2, "0")} 08:00`,
        `2025-03-${String(i + 1).padStart(2, "0")} 09:00`,
        "",
        word,
        "",
        "",
      ]),
    );
    expect(p.rows.flatMap((r) => r.problems)).toEqual([]);
    expect(p.creates.map((c) => c.reason)).toEqual(words.map(([, code]) => code));
    // built-in words, so no reason of the plant's own is created
    expect(p.creates.every((c) => c.reason_def === null)).toBe(true);
    expect(p.reasonDefs).toEqual([]);
  });

  it("the update mode never overwrites a stored reason with an empty cell, and may set one from a word", () => {
    const stored = {
      id: "e1",
      site_id: SITE,
      asset_id: "a1",
      started_at: at("2025-03-04 08:00"),
      ended_at: at("2025-03-04 09:00"),
      reason: "unspecified",
      reason_def_id: null,
      note: null,
      work_order_id: null,
    };
    const empty = plan([["A-0012", "2025-03-04 08:00", "2025-03-04 09:00", "", "", "", ""]], {
      events: [{ ...stored, reason: "bad_material" }],
      mode: "update",
    });
    expect(empty.rows[0]?.action).toBe("unchanged");
    expect(empty.updates).toEqual([]);
    const named = plan(
      [["A-0012", "2025-03-04 08:00", "2025-03-04 09:00", "", "operator error", "", ""]],
      { events: [stored], mode: "update" },
    );
    expect(named.rows[0]?.changes).toEqual([
      { field: "reason", from: "unspecified", to: "operator error" },
    ]);
    expect(named.updates).toEqual([{ id: "e1", reason: "operator_error", reason_def: null }]);
  });

  it("an open stop: one per machine, none where the machine is already down", () => {
    const p = plan(
      [
        ["A-0012", "2025-03-04 08:00", "", "", "", "", ""],
        ["A-0031", "2025-03-04 08:00", "", "", "", "", ""],
        ["A-0031", "2025-03-05 08:00", "", "", "", "", ""],
      ],
      {
        events: [
          {
            id: "e1",
            site_id: SITE,
            asset_id: "a1",
            started_at: at("2025-02-01 08:00"),
            ended_at: null,
            reason: "breakdown",
            reason_def_id: null,
            note: null,
            work_order_id: null,
          },
        ],
      },
    );
    expect(p.rows.map((r) => r.problems.map((x) => x.kind))).toEqual([
      ["already_down"],
      [],
      ["already_down"],
    ]);
    expect(p.creates).toHaveLength(1);
    expect(p.creates[0]?.ended_at).toBeNull();
  });

  it("the same machine at the same start: a problem in the report mode, an update or unchanged in the update mode", () => {
    const existing = {
      id: "e1",
      site_id: SITE,
      asset_id: "a1",
      started_at: at("2025-03-04 08:00"),
      ended_at: at("2025-03-04 09:00"),
      reason: "breakdown",
      reason_def_id: null,
      note: "Belt torn",
      work_order_id: null,
    };
    const rows = [
      ["A-0012", "2025-03-04 08:00", "2025-03-04 09:30", "", "Film jam", "Belt torn", "WO-7"],
      ["A-0012", "2025-03-04 08:00", "2025-03-04 09:00", "", "breakdown", "Belt torn", ""],
    ];
    const report = plan(rows, { events: [existing] });
    expect(report.rows.map((r) => r.problems.map((x) => x.kind))).toEqual([
      ["duplicate_in_file"],
      ["duplicate_in_file"],
    ]);
    const update = plan([rows[0] ?? []], { events: [existing], mode: "update" });
    expect(update.rows[0]?.action).toBe("update");
    expect(update.rows[0]?.changes.map((c) => c.field)).toEqual(["ended", "reason", "work_order"]);
    expect(update.updates).toEqual([
      {
        id: "e1",
        ended_at: at("2025-03-04 09:30"),
        reason: "other",
        reason_def: { key: `${SITE}|film jam` },
        work_order_id: "w1",
      },
    ]);
    expect(update.reasonDefs).toHaveLength(1);
    const same = plan([rows[1] ?? []], { events: [existing], mode: "update" });
    expect(same.rows[0]?.action).toBe("unchanged");
    expect(same.updates).toEqual([]);
    const reported = plan([rows[1] ?? []], { events: [existing] });
    expect(reported.rows[0]?.problems.map((x) => x.kind)).toEqual(["exists"]);
  });

  it("the writes: the new reasons first, then the stops with their reason, then the updates", () => {
    const p = plan([
      ["A-0012", "2025-03-04 08:00", "2025-03-04 09:00", "", "Film jam", "jam", "WO-7"],
      ["A-0012", "2025-03-05 08:00", "", "45", "", "", ""],
    ]);
    let n = 0;
    const writes = downtimeImportWrites(p, () => `id${++n}`);
    expect(writes).toEqual([
      {
        entity: "downtime_reason_def",
        entity_id: "id1",
        kind: "create",
        payload: { site_id: SITE, label: "Film jam", planned: false },
      },
      {
        entity: "downtime_event",
        entity_id: "id2",
        kind: "create",
        payload: {
          site_id: SITE,
          asset_id: "a1",
          started_at: at("2025-03-04 08:00"),
          ended_at: at("2025-03-04 09:00"),
          reason: "other",
          reason_def_id: "id1",
          note: "jam",
          work_order_id: "w1",
        },
      },
      {
        entity: "downtime_event",
        entity_id: "id3",
        kind: "create",
        payload: {
          site_id: SITE,
          asset_id: "a1",
          started_at: at("2025-03-05 08:00"),
          ended_at: at("2025-03-05 08:45"),
          reason: "unspecified",
        },
      },
    ]);
  });
});
