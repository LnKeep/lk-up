// Contracts §109.6: the storeroom-limits import — the part by code in the row's site (then shared),
// the site by name or code (empty = the part's), the storeroom by code or name of that site, the
// §71 upsert (an empty cell keeps what is stored), the problems that keep a row out, and the round
// trip: `part-storeroom-limits.csv` as the server writes it imports back without a write (property).

import { csvNumber } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseCsv } from "./csv.ts";
import type { PartRoomLimitsRow, StoreroomRow } from "./parts.tsx";
import {
  autoMapRoomLimitsColumns,
  planRoomLimitsImport,
  type RoomLimitsImportContext,
  type RoomLimitsImportPart,
} from "./room-limits-import.ts";

const S1 = "01J9Z3M4Q8R2T6V0W5X7Y9ZS01";
const S2 = "01J9Z3M4Q8R2T6V0W5X7Y9ZS02";
const HEADER = "part_code,part,site,storeroom,min_qty,max_qty";

const PARTS: RoomLimitsImportPart[] = [
  { id: "P1", site_id: S1, code: "P-0001", unit: "pc" },
  { id: "P2", site_id: null, code: "P-0002", unit: "L" },
  { id: "P3", site_id: S2, code: "P-0003", unit: "pc" },
  { id: "P4", site_id: S1, code: "P-0004", unit: "pc" },
  { id: "P5", site_id: S2, code: "P-0004", unit: "pc" },
];
const ROOMS: StoreroomRow[] = [
  { id: "R1", site_id: S1, name: "Storeroom", code: "MAIN" },
  { id: "R2", site_id: S1, name: "Line 2 crib", code: "L2" },
  { id: "R3", site_id: S2, name: "Storeroom", code: "MAIN" },
  { id: "R4", site_id: S1, name: "Old cage", code: "OLD", deleted: true },
];
const SITES = [
  { id: S1, name: "Main plant", code: "MP" },
  { id: S2, name: "Planta Norte", code: null },
];

function context(
  limits: PartRoomLimitsRow[] = [],
  mayWrite = (_s: string) => true,
): RoomLimitsImportContext {
  return { parts: PARTS, storerooms: ROOMS, limits, sites: SITES, mayWrite };
}

function plan(csv: string, ctx: RoomLimitsImportContext = context()) {
  const rows = parseCsv(csv).rows;
  return planRoomLimitsImport(rows, autoMapRoomLimitsColumns(rows[0] ?? []), ctx);
}

describe("the storeroom-limits import (contracts §109.6)", () => {
  it("maps English and Spanish headers", () => {
    expect(
      autoMapRoomLimitsColumns(["Código", "Pieza", "Sitio", "Almacén", "Mínimo", "Máximo", "id"]),
    ).toEqual(["part_code", "part", "site", "storeroom", "min_qty", "max_qty", null]);
  });

  it("creates, updates the filled cells that differ, keeps the unchanged; the site from the part", () => {
    const existing: PartRoomLimitsRow = {
      id: "L1",
      site_id: S1,
      part_id: "P1",
      storeroom_id: "R2",
      min_qty: 2,
      max_qty: 8,
    };
    const out = plan(
      [
        HEADER,
        "P-0001,Belt,,L2,,10", // update max only (min kept: empty cell)
        "P-0004,Fuse,Main plant,main,1,3", // create by the storeroom's code in any case
        "P-0002,Oil,MP,Line 2 crib,0.5,2.5", // shared part, site by code, storeroom by name
        "P-0003,Gear,,MAIN,1,2", // a site part's own site
      ].join("\n"),
      context([existing]),
    );
    expect(out.map((p) => p.action)).toEqual(["update", "new", "new", "new"]);
    expect(out[0]?.writes).toEqual([{ kind: "update", entity_id: "L1", payload: { max_qty: 10 } }]);
    expect(out[1]?.writes[0]?.payload).toEqual({
      site_id: S1,
      part_id: "P4",
      storeroom_id: "R1",
      min_qty: 1,
      max_qty: 3,
    });
    expect(out[2]?.writes[0]?.payload).toMatchObject({ part_id: "P2", storeroom_id: "R2" });
    expect(out[3]?.writes[0]?.payload).toMatchObject({ site_id: S2, storeroom_id: "R3" });
    const same = plan([HEADER, "P-0001,Belt,Main plant,L2,2,8"].join("\n"), context([existing]));
    expect(same.map((p) => p.action)).toEqual(["unchanged"]);
  });

  it("keeps out what does not fit, each with its reason", () => {
    const out = plan(
      [
        HEADER,
        ",x,,L2,1,2",
        "P-0001,Belt,,,1,2",
        "P-9999,?,,L2,1,2",
        "P-0004,Fuse,,MAIN,1,2", // two sites hold P-0004
        "P-0002,Oil,,MAIN,1,2", // shared: name the site
        "P-0001,Belt,Moon base,L2,1,2",
        "P-0003,Gear,Main plant,MAIN,1,2", // site 2's part at site 1
        "P-0001,Belt,,OLD,1,2", // a removed storeroom
        "P-0001,Belt,,L2,1.5,2", // pieces are whole
        "P-0001,Belt,,L2,x,2",
        "P-0001,Belt,,MAIN,5,2",
        "P-0001,Belt,,MAIN,,",
      ].join("\n"),
    );
    expect(out.map((p) => p.problems.map((x) => x.kind))).toEqual([
      ["part_missing"],
      ["storeroom_missing"],
      ["part_not_found"],
      ["part_ambiguous"],
      ["site_missing"],
      ["unknown_site"],
      ["out_of_scope"],
      ["storeroom_not_found"],
      ["not_whole"],
      ["invalid"],
      ["max_below_min"],
      ["no_limits"],
    ]);
    // a max below the stored minimum is caught too; a manager only
    const stored: PartRoomLimitsRow = {
      id: "L1",
      site_id: S1,
      part_id: "P1",
      storeroom_id: "R2",
      min_qty: 4,
      max_qty: 8,
    };
    expect(plan([HEADER, "P-0001,Belt,,L2,,3"].join("\n"), context([stored]))[0]?.problems).toEqual(
      [{ kind: "max_below_min" }],
    );
    expect(
      plan(
        [HEADER, "P-0001,Belt,,L2,1,3"].join("\n"),
        context([], () => false),
      )[0]?.problems,
    ).toEqual([{ kind: "not_allowed" }]);
    // one part and storeroom twice: neither row
    const twice = plan([HEADER, "P-0001,Belt,,L2,1,3", "P-0001,Belt,,l2,2,4"].join("\n"));
    expect(twice.map((p) => p.problems)).toEqual([
      [{ kind: "duplicate_row", rows: [2, 3] }],
      [{ kind: "duplicate_row", rows: [2, 3] }],
    ]);
  });

  it("property: the export of any stored limits imports back without a write", () => {
    const rowArb = fc.record({
      part: fc.constantFrom("P1", "P2", "P3", "P4"),
      room: fc.constantFrom("R1", "R2", "R3"),
      min: fc.option(fc.integer({ min: 0, max: 20 }), { nil: null }),
      extra: fc.option(fc.integer({ min: 0, max: 20 }), { nil: null }),
    });
    fc.assert(
      fc.property(fc.array(rowArb, { maxLength: 8 }), (specs) => {
        const limits: PartRoomLimitsRow[] = [];
        const seen = new Set<string>();
        for (const [i, r] of specs.entries()) {
          const room = ROOMS.find((x) => x.id === r.room) as StoreroomRow;
          const part = PARTS.find((p) => p.id === r.part) as RoomLimitsImportPart;
          if (part.site_id !== null && part.site_id !== room.site_id) continue;
          if (seen.has(`${r.part}|${r.room}`)) continue;
          seen.add(`${r.part}|${r.room}`);
          const max = r.min === null || r.extra === null ? r.extra : r.min + r.extra;
          limits.push({
            id: `L${i}`,
            site_id: room.site_id,
            part_id: r.part,
            storeroom_id: r.room,
            min_qty: r.min,
            max_qty: max,
          });
        }
        // the server's columns: part_code, part, site, storeroom (code), min_qty, max_qty, id
        const lines = [
          "part_code,part,site,storeroom,min_qty,max_qty,id",
          ...limits.map((l) => {
            const part = PARTS.find((p) => p.id === l.part_id) as RoomLimitsImportPart;
            const room = ROOMS.find((x) => x.id === l.storeroom_id) as StoreroomRow;
            const site = SITES.find((s) => s.id === l.site_id)?.name ?? "";
            return [
              part.code,
              "Part",
              site,
              room.code,
              csvNumber(l.min_qty),
              csvNumber(l.max_qty),
              l.id,
            ].join(",");
          }),
        ];
        const out = plan(lines.join("\n"), context(limits));
        return out.every((p) => p.writes.length === 0 && p.problems.length === 0);
      }),
      { numRuns: 300 },
    );
  });
});
