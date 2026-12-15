// The pure side of components (contracts §37): the batch a Replace, an Install and a Remove
// write, in the contract's order; what is installed in a position; the serial check; the
// histories of a position and of a component; the search; and the unit at repair (contracts §164):
// which status allows which action, the note line, the two plans.

import { COMPONENT_NOTE_MAX, COMPONENT_STATUSES } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  backInStockLine,
  backInStockPlan,
  type ComponentRow,
  componentHistory,
  componentsOf,
  type InstallationRow,
  installationsOf,
  installedIn,
  mayEditComponent,
  mayWriteComponents,
  noteWithFirstLine,
  positionHistory,
  REPAIR_DONE_MAX,
  REPAIR_RMA_MAX,
  REPAIR_WHERE_MAX,
  type RepairWords,
  repairActionsFor,
  replacePlan,
  searchComponents,
  sendForRepairPlan,
  sentForRepairLine,
  serialTaken,
  sparesOf,
} from "./components.ts";

const SITE = "01J000000000000000000SITE1";
const OTHER = "01J000000000000000000SITE2";
const POSITION = "01J00000000000000000000POS";
const WO = "01J000000000000000000000WO";
const T0 = 1_790_000_000_000;

function component(id: string, extra: Partial<ComponentRow> = {}): ComponentRow {
  return {
    id,
    site_id: SITE,
    serial: `SN-${id.slice(-2)}`,
    name: "Motor 2.2 kW",
    part_id: null,
    manufacturer: null,
    model: null,
    status: "spare",
    position_id: null,
    installed_at: null,
    note: null,
    deleted: false,
    ...extra,
  };
}

function record(
  id: string,
  instance_id: string,
  action: "installed" | "removed",
  at: number,
  extra: Partial<InstallationRow> = {},
): InstallationRow {
  return {
    id,
    site_id: SITE,
    instance_id,
    position_id: POSITION,
    action,
    work_order_id: null,
    note: null,
    by: "p1",
    at,
    ...extra,
  };
}

const old = component("01J000000000000000000000A1", {
  status: "installed",
  position_id: POSITION,
  installed_at: T0 - 1000,
});
const spare = component("01J000000000000000000000A2");

describe("replacePlan (contracts §37)", () => {
  const position = { id: POSITION, site_id: SITE };

  it("Replace with a spare: the removal record, the old one removed, the record, the new one installed", () => {
    const writes = replacePlan({
      position,
      remove: old,
      install: { id: spare.id, existing: true },
      workOrderId: WO,
      note: "  Bearing noise ",
      now: T0,
    });
    expect(writes.map((w) => `${w.entity}:${w.kind}`)).toEqual([
      "installation_record:append",
      "component_instance:update",
      "installation_record:append",
      "component_instance:update",
    ]);
    expect(writes[0]?.payload).toEqual({
      site_id: SITE,
      instance_id: old.id,
      position_id: POSITION,
      action: "removed",
      work_order_id: WO,
      note: "Bearing noise",
    });
    expect(writes[1]).toEqual({
      entity: "component_instance",
      entity_id: old.id,
      kind: "update",
      payload: { status: "removed", position_id: null, installed_at: null },
    });
    expect(writes[2]?.payload).toMatchObject({
      instance_id: spare.id,
      position_id: POSITION,
      action: "installed",
      work_order_id: WO,
    });
    expect(writes[3]).toEqual({
      entity: "component_instance",
      entity_id: spare.id,
      kind: "update",
      payload: { status: "installed", position_id: POSITION, installed_at: T0 },
    });
  });

  it("a new component is created first, as a spare, with what was typed and nothing empty", () => {
    const writes = replacePlan({
      position,
      remove: null,
      install: {
        id: "01J000000000000000000000A9",
        existing: false,
        spec: { serial: " M-9 ", name: " Motor ", manufacturer: "", model: null, part_id: null },
      },
      workOrderId: null,
      note: null,
      now: T0,
    });
    expect(writes.map((w) => `${w.entity}:${w.kind}`)).toEqual([
      "component_instance:create",
      "installation_record:append",
      "component_instance:update",
    ]);
    expect(writes[0]).toEqual({
      entity: "component_instance",
      entity_id: "01J000000000000000000000A9",
      kind: "create",
      payload: { site_id: SITE, serial: "M-9", name: "Motor", status: "spare" },
    });
    // no work order, no note: the record carries neither key
    expect(writes[1]?.payload).toEqual({
      site_id: SITE,
      instance_id: "01J000000000000000000000A9",
      position_id: POSITION,
      action: "installed",
    });
  });

  it("Remove alone writes the record and the update; Install on an empty position skips the removal", () => {
    const remove = replacePlan({
      position,
      remove: old,
      install: null,
      workOrderId: null,
      note: "Scrapped",
      now: T0,
    });
    expect(remove.map((w) => w.kind)).toEqual(["append", "update"]);
    expect(remove[0]?.payload).toMatchObject({ action: "removed", note: "Scrapped" });
    const install = replacePlan({
      position,
      remove: null,
      install: { id: spare.id, existing: true },
      workOrderId: null,
      note: null,
      now: T0,
    });
    expect(install.map((w) => w.kind)).toEqual(["append", "update"]);
    expect(install[0]?.payload).toMatchObject({ action: "installed", instance_id: spare.id });
  });

  it("every op names the position's site; the records come before the updates they explain", () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), fc.boolean(), (hasOld, hasNew, isNew) => {
        const writes = replacePlan({
          position,
          remove: hasOld ? old : null,
          install: hasNew
            ? isNew
              ? {
                  id: "01J000000000000000000000B1",
                  existing: false,
                  spec: { serial: "X", name: "Y" },
                }
              : { id: spare.id, existing: true }
            : null,
          workOrderId: null,
          note: null,
          now: T0,
        });
        const kinds = writes.map((w) => `${w.entity}:${w.kind}`);
        const expected = [
          ...(hasOld ? ["installation_record:append", "component_instance:update"] : []),
          ...(hasNew
            ? [
                ...(isNew ? ["component_instance:create"] : []),
                "installation_record:append",
                "component_instance:update",
              ]
            : []),
        ];
        return (
          JSON.stringify(kinds) === JSON.stringify(expected) &&
          writes.every((w) => w.kind === "update" || w.payload.site_id === SITE)
        );
      }),
    );
  });
});

describe("what is where", () => {
  it("installedIn: the live installed instances of the position, newest install first", () => {
    const later = component("01J000000000000000000000A3", {
      status: "installed",
      position_id: POSITION,
      installed_at: T0,
    });
    const deleted = component("01J000000000000000000000A4", {
      status: "installed",
      position_id: POSITION,
      deleted: true,
    });
    const elsewhere = component("01J000000000000000000000A5", {
      status: "installed",
      position_id: "01J0000000000000000000OTHER",
    });
    expect(installedIn([spare, old, later, deleted, elsewhere], POSITION).map((c) => c.id)).toEqual(
      [later.id, old.id],
    );
    expect(installedIn([spare], POSITION)).toEqual([]);
  });

  it("sparesOf: the live spares of the site by serial; serialTaken: trimmed, any case, live, not itself", () => {
    const other = component("01J000000000000000000000A6", { site_id: OTHER });
    const gone = component("01J000000000000000000000A7", { serial: "SN-A2", deleted: true });
    const list = [old, spare, other, gone];
    expect(sparesOf(list, SITE)).toEqual([spare]);
    expect(serialTaken(list, SITE, " sn-a2 ")?.id).toBe(spare.id);
    expect(serialTaken(list, SITE, "SN-A2", spare.id)).toBeUndefined();
    expect(serialTaken(list, OTHER, "SN-A2")).toBeUndefined();
    expect(serialTaken(list, SITE, "")).toBeUndefined();
  });

  it("searchComponents: every word in the serial or the name, sorted by serial naturally", () => {
    const list = [
      component("01J000000000000000000000B2", { serial: "M-10", name: "Motor 2.2 kW" }),
      component("01J000000000000000000000B1", { serial: "M-2", name: "Motor 1.5 kW" }),
      component("01J000000000000000000000B3", { serial: "P-1", name: "Pump head" }),
      component("01J000000000000000000000B4", { serial: "M-3", name: "Motor", deleted: true }),
    ];
    expect(searchComponents(list, "").map((c) => c.serial)).toEqual(["M-2", "M-10", "P-1"]);
    expect(searchComponents(list, "motor 2.2").map((c) => c.serial)).toEqual(["M-10"]);
    expect(searchComponents(list, "p-1").map((c) => c.serial)).toEqual(["P-1"]);
    expect(searchComponents(list, "m-3")).toEqual([]);
  });

  it("rows from states: a missing status reads as spare; retracted records are left out", () => {
    const states = componentsOf([
      {
        cls: "editable",
        entity: "component_instance",
        entity_id: spare.id,
        fields: { site_id: SITE, serial: "SN-1", name: "Motor" },
        _clocks: {},
      },
      {
        cls: "row",
        entity: "x",
        entity_id: "r",
        op_id: "o",
        hlc: "h",
        actor_id: "a",
        fields: {},
        retracted_by: null,
      },
    ]);
    expect(states).toEqual([
      expect.objectContaining({ id: spare.id, status: "spare", position_id: null, deleted: false }),
    ]);
    const rows = installationsOf([
      {
        cls: "row",
        entity: "installation_record",
        entity_id: "r1",
        op_id: "o1",
        hlc: "h",
        actor_id: "p1",
        fields: {
          site_id: SITE,
          instance_id: spare.id,
          position_id: POSITION,
          action: "installed",
          at: T0,
        },
        retracted_by: null,
      },
      {
        cls: "row",
        entity: "installation_record",
        entity_id: "r2",
        op_id: "o2",
        hlc: "h",
        actor_id: "p1",
        fields: {
          site_id: SITE,
          instance_id: spare.id,
          position_id: POSITION,
          action: "removed",
          at: T0,
        },
        retracted_by: "r3",
      },
    ]);
    expect(rows.map((r) => r.id)).toEqual(["r1"]);
    expect(rows[0]?.by).toBe("p1");
  });
});

describe("history", () => {
  const records = [
    record("r1", old.id, "installed", T0 - 5000),
    record("r2", old.id, "removed", T0, { work_order_id: WO, note: "Bearing" }),
    record("r3", spare.id, "installed", T0, { work_order_id: WO }),
    record("r4", spare.id, "installed", T0 - 9000, { position_id: "01J0000000000000000000OTHER" }),
  ];

  it("positionHistory: the position's records newest first, the install above the removal of the same moment, each with its component", () => {
    const items = positionHistory(records, [old, spare], POSITION);
    expect(items.map((i) => i.record.id)).toEqual(["r3", "r2", "r1"]);
    expect(items[0]?.component?.serial).toBe(spare.serial);
    expect(items[1]?.component?.serial).toBe(old.serial);
    expect(positionHistory(records, [], POSITION)[0]?.component).toBeUndefined();
  });

  it("componentHistory: the positions a component has been in, newest first", () => {
    expect(componentHistory(records, spare.id).map((r) => r.id)).toEqual(["r3", "r4"]);
    expect(componentHistory(records, old.id).map((r) => r.id)).toEqual(["r2", "r1"]);
    expect(componentHistory(records, "nobody")).toEqual([]);
  });
});

describe("rights, as the matrix reads them", () => {
  it("technicians and up write components on their sites; editing the facts is the manager's", () => {
    const tech = { person_id: "p", role: "technician" as const, site_ids: [SITE] };
    const manager = { ...tech, role: "manager" as const };
    const operator = { ...tech, role: "operator" as const };
    expect(mayWriteComponents(tech, SITE)).toBe(true);
    expect(mayWriteComponents(tech, OTHER)).toBe(false);
    expect(mayWriteComponents(operator, SITE)).toBe(false);
    expect(mayWriteComponents(null, SITE)).toBe(false);
    expect(mayEditComponent(tech, spare)).toBe(false);
    expect(mayEditComponent(manager, spare)).toBe(true);
    expect(mayEditComponent(manager, { site_id: OTHER })).toBe(false);
  });
});

describe("sent for repair and back in stock (contracts §164)", () => {
  const WORDS: RepairWords = {
    sent: "Sent for repair",
    rma: "RMA",
    back: "back by",
    inStock: "Back in stock",
  };

  it("which status allows which action: an installed unit none, a spare only Send, at repair only Back, a removed one both", () => {
    expect(repairActionsFor("installed")).toEqual([]);
    expect(repairActionsFor("spare")).toEqual(["send_for_repair"]);
    expect(repairActionsFor("removed")).toEqual(["send_for_repair", "back_in_stock"]);
    expect(repairActionsFor("at_repair")).toEqual(["back_in_stock"]);
    // every status is decided, and Back in stock never applies to a spare or an installed unit
    for (const status of COMPONENT_STATUSES) {
      const actions = repairActionsFor(status);
      if (status === "spare" || status === "installed") {
        expect(actions).not.toContain("back_in_stock");
      }
      if (status !== "spare" && status !== "removed") {
        expect(actions).not.toContain("send_for_repair");
      }
    }
  });

  it("a unit at repair is not a spare: Install and Replace do not offer it; Back in stock is the road home", () => {
    const away = component("01J000000000000000000000C1", { status: "at_repair", serial: "SN-C1" });
    const list = [old, spare, away];
    expect(sparesOf(list, SITE).map((c) => c.id)).toEqual([spare.id]);
    // after the Back in stock update lands, it is a spare with its own serial
    const home = { ...away, status: "spare" as const };
    expect(sparesOf([old, spare, home], SITE).map((c) => c.serial)).toEqual(["SN-A2", "SN-C1"]);
    // and its serial is still its own: the form check does not call it a clash with itself
    expect(serialTaken(list, SITE, "sn-c1", away.id)).toBeUndefined();
  });

  it("the Sent for repair line: day, where, then the RMA and the date when given", () => {
    expect(
      sentForRepairLine(
        "2026-10-21",
        { where: " Acme Drives ", rma: " 12345 ", expectedBack: "2026-11-05" },
        WORDS,
      ),
    ).toBe("Sent for repair 2026-10-21 · Acme Drives · RMA 12345 · back by 2026-11-05");
    expect(
      sentForRepairLine("2026-10-21", { where: "Acme Drives", rma: "", expectedBack: "" }, WORDS),
    ).toBe("Sent for repair 2026-10-21 · Acme Drives");
    expect(
      sentForRepairLine(
        "2026-10-21",
        { where: "Acme Drives", rma: "  ", expectedBack: "2026-11-05" },
        WORDS,
      ),
    ).toBe("Sent for repair 2026-10-21 · Acme Drives · back by 2026-11-05");
  });

  it("the Back in stock line: the day, and what was done when it was said", () => {
    expect(backInStockLine("2026-10-23", "", WORDS)).toBe("Back in stock 2026-10-23");
    expect(backInStockLine("2026-10-23", "  Rebuilt, new bearings ", WORDS)).toBe(
      "Back in stock 2026-10-23 · Rebuilt, new bearings",
    );
  });

  it("the new line is the first line of the note; the old note stays under it", () => {
    expect(noteWithFirstLine("Sent for repair 2026-10-21 · Acme", null)).toBe(
      "Sent for repair 2026-10-21 · Acme",
    );
    expect(noteWithFirstLine("L", "   ")).toBe("L");
    expect(noteWithFirstLine("L", "bearing noise")).toBe("L\nbearing noise");
    expect(noteWithFirstLine("L2", "L1\nbearing noise")).toBe("L2\nL1\nbearing noise");
  });

  it("the note never goes over the limit: the old note is cut at the end and marked, the new line stays whole", () => {
    const line = sentForRepairLine(
      "2026-10-21",
      {
        where: "w".repeat(REPAIR_WHERE_MAX),
        rma: "r".repeat(REPAIR_RMA_MAX),
        expectedBack: "2026-11-05",
      },
      WORDS,
    );
    expect(line.length).toBeLessThan(COMPONENT_NOTE_MAX / 2);
    const cut = noteWithFirstLine(line, "o".repeat(COMPONENT_NOTE_MAX * 2));
    expect(cut.length).toBe(COMPONENT_NOTE_MAX);
    expect(cut.startsWith(`${line}\n`)).toBe(true);
    expect(cut.endsWith("…")).toBe(true);
    // a Back in stock line at its limit fits too
    expect(backInStockLine("2026-10-23", "d".repeat(REPAIR_DONE_MAX), WORDS).length).toBeLessThan(
      COMPONENT_NOTE_MAX / 2,
    );
    // a line that alone leaves no room keeps the line and drops the old note
    expect(noteWithFirstLine("x".repeat(50), "old", 51)).toBe("x".repeat(50));
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), fc.string({ maxLength: 4000 }), (l, o) => {
        const out = noteWithFirstLine(l, o);
        expect(out.length).toBeLessThanOrEqual(Math.max(COMPONENT_NOTE_MAX, l.length));
        expect(out.startsWith(l)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it("each plan is one update of the unit: the status and the note, nothing about its place", () => {
    const away = component("01J000000000000000000000C2", { status: "removed", note: "Worn" });
    const send = sendForRepairPlan(away, "Sent for repair 2026-10-21 · Acme");
    expect(send).toEqual([
      {
        entity: "component_instance",
        entity_id: away.id,
        kind: "update",
        payload: { status: "at_repair", note: "Sent for repair 2026-10-21 · Acme\nWorn" },
      },
    ]);
    const atRepair = {
      ...away,
      status: "at_repair" as const,
      note: "Sent for repair 2026-10-21 · Acme",
    };
    const back = backInStockPlan(atRepair, "Back in stock 2026-10-23");
    expect(back).toEqual([
      {
        entity: "component_instance",
        entity_id: away.id,
        kind: "update",
        payload: {
          status: "spare",
          note: "Back in stock 2026-10-23\nSent for repair 2026-10-21 · Acme",
        },
      },
    ]);
    for (const write of [...send, ...back]) {
      expect(Object.keys(write.payload as object)).not.toContain("position_id");
    }
  });

  it("a status this build does not know reads as spare (what an older phone does with at_repair)", () => {
    const [row] = componentsOf([
      {
        cls: "editable",
        entity: "component_instance",
        entity_id: spare.id,
        fields: { site_id: SITE, serial: "SN-1", name: "Motor", status: "from_the_future" },
        _clocks: {},
      },
    ]);
    expect(row?.status).toBe("spare");
    const [known] = componentsOf([
      {
        cls: "editable",
        entity: "component_instance",
        entity_id: spare.id,
        fields: { site_id: SITE, serial: "SN-1", name: "Motor", status: "at_repair" },
        _clocks: {},
      },
    ]);
    expect(known?.status).toBe("at_repair");
  });
});
