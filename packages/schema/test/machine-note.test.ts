// Contracts §153: `asset.machine_note` — the machine's pinned note. Everyone who reads the asset
// reads it; a technician at the site may write it (an update whose patch names it and holds only the
// stamp besides), a manager and an admin write it like any column; an operator and a viewer never;
// everything else on an asset stays a manager's. A custom role without `edit_assets` loses it too.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Actor,
  canRead,
  canWrite,
  MACHINE_NOTE_FIELDS,
  type Row,
  roleAt,
} from "../src/permissions.ts";
import { MACHINE_NOTE_MAX } from "../src/tables/core.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import { AssetInsertSchema, AssetUpdateSchema } from "../src/zod/index.ts";
import { actor, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

const STAMP = { updated_at: T0 + 1 };
const NOTE = { machine_note: "Belt slips cold: run it empty for two minutes first", ...STAMP };
const asset = ROWS.assetA as Row;

const may = (a: Actor, patch: Row, row: Row = asset) =>
  canWrite(a, "asset", "update", row, patch).ok;

describe("who writes the machine note (contracts §153.2)", () => {
  it("fixtures: technician, manager and admin write the note; operator and viewer do not", () => {
    for (const role of ROLES) {
      const expected = role === "technician" || role === "manager" || role === "admin";
      expect(may(actor(role), NOTE), `${role} sets the note`).toBe(expected);
      // clearing it is the same write
      expect(may(actor(role), { machine_note: null, ...STAMP }), `${role} clears it`).toBe(
        expected,
      );
    }
    // the refusals name the role, as for any asset write
    const operator = canWrite(actor("operator"), "asset", "update", asset, NOTE);
    expect(operator).toEqual({ ok: false, reason: "operator may not update asset" });
    const viewer = canWrite(actor("viewer"), "asset", "update", asset, NOTE);
    expect(viewer.ok).toBe(false);
    expect(MACHINE_NOTE_FIELDS).toEqual(["machine_note", "updated_at"]);
  });

  it("a technician writes nothing else on an asset", () => {
    const t = actor("technician");
    for (const patch of [
      { name: "Press 2", ...STAMP },
      { status: "down", ...STAMP },
      { ...NOTE, name: "Press 2" }, // the note mixed with another field
      { ...NOTE, site_id: IDS.siteB }, // ...or a move
      STAMP, // the stamp alone is a manager's write like any other
      {},
    ]) {
      expect(may(t, patch), JSON.stringify(patch)).toBe(false);
    }
    expect(canWrite(t, "asset", "create", { ...asset, machine_note: "x" }).ok).toBe(false);
    expect(canWrite(t, "asset", "delete", asset).ok).toBe(false);
    // the managers' writes are as they were
    const m = actor("manager");
    expect(may(m, { name: "Press 2", ...STAMP })).toBe(true);
    expect(may(m, { ...NOTE, name: "Press 2" })).toBe(true);
    expect(canWrite(m, "asset", "create", { ...asset, machine_note: "x" }).ok).toBe(true);
  });

  it("only at the asset's site, by the role there", () => {
    // technician at A, operator at B: the note of a machine at B is refused
    const mixed = siteActor(IDS.technician, { [IDS.siteA]: "technician", [IDS.siteB]: "operator" });
    expect(may(mixed, NOTE, ROWS.assetA as Row)).toBe(true);
    expect(may(mixed, NOTE, ROWS.assetB as Row)).toBe(false);
    // a technician of A has no say on a machine of B
    expect(may(actor("technician"), NOTE, ROWS.assetB as Row)).toBe(false);
    // a technician at B who is a manager at A: still the note only at B
    const other = siteActor(IDS.manager, { [IDS.siteA]: "manager", [IDS.siteB]: "technician" });
    expect(may(other, NOTE, ROWS.assetB as Row)).toBe(true);
    expect(may(other, { name: "Oven 2", ...STAMP }, ROWS.assetB as Row)).toBe(false);
  });

  it("a custom role without edit_assets loses the note write too (contracts §118)", () => {
    const base = actor("technician");
    expect(may(base, NOTE)).toBe(true);
    const off: Actor = { ...base, site_switches: { [IDS.siteA]: ["edit_assets"] } };
    expect(may(off, NOTE)).toBe(false);
    // another switch changes nothing here
    const other: Actor = { ...base, site_switches: { [IDS.siteA]: ["edit_parts"] } };
    expect(may(other, NOTE)).toBe(true);
  });

  it("property: the verdict of a note write is the role's at the asset's site; naming other fields refuses a technician", () => {
    const arbActor = fc
      .record({
        role: fc.constantFrom(...ROLES),
        other: fc.option(fc.constantFrom(...ROLES), { nil: undefined }),
      })
      .map(({ role, other }) => {
        const roles: Record<string, Role> = { [IDS.siteA]: role };
        if (other) roles[IDS.siteB] = other;
        return siteActor(IDS[role], roles);
      });
    const arbPatch = fc.record(
      {
        machine_note: fc.option(fc.string({ minLength: 1, maxLength: 40 }), { nil: null }),
        name: fc.constant("Press 2"),
        status: fc.constant("down"),
        criticality: fc.constant("low"),
      },
      { requiredKeys: [] },
    );
    fc.assert(
      fc.property(arbActor, arbPatch, fc.boolean(), (a, patch, stamp) => {
        const full = { ...(stamp ? STAMP : {}), ...patch };
        const verdict = may(a, full);
        const atA = roleAt(a, IDS.siteA); // an admin anywhere is admin everywhere (§68.2)
        const names = Object.keys(patch).includes("machine_note");
        const onlyNote = Object.keys(patch).every((k) => k === "machine_note");
        if (atA === "viewer" || atA === "operator") expect(verdict).toBe(false);
        else if (atA === "manager" || atA === "admin") expect(verdict).toBe(true);
        else expect(verdict).toBe(names && onlyNote); // technician
      }),
      { numRuns: 200 },
    );
  });

  it("everyone who reads the asset reads the note (contracts §153.3)", () => {
    for (const role of ROLES) {
      expect(canRead(actor(role), "asset", { ...asset, machine_note: "x" }), role).toBe(true);
    }
    expect(canRead(actor("operator", [IDS.siteB]), "asset", { ...asset, machine_note: "x" })).toBe(
      false,
    );
  });
});

describe("the payload of the note (contracts §153.1)", () => {
  const create = { id: IDS.assetA, site_id: IDS.siteA, name: "Press" };
  const CREATE_STAMPS = { created_at: T0, updated_at: T0 };

  it("trims, takes null, refuses an empty text and more than the limit", () => {
    expect(AssetUpdateSchema.parse({ ...STAMP, machine_note: "  Belt slips  " }).machine_note).toBe(
      "Belt slips",
    );
    expect(AssetUpdateSchema.parse({ ...STAMP, machine_note: null }).machine_note).toBeNull();
    expect(
      AssetInsertSchema.parse({ ...create, ...CREATE_STAMPS, machine_note: "a\nb" }).machine_note,
    ).toBe("a\nb");
    expect(AssetInsertSchema.parse({ ...create, ...CREATE_STAMPS }).machine_note).toBeUndefined();
    expect(AssetUpdateSchema.safeParse({ ...STAMP, machine_note: "   " }).success).toBe(false);
    expect(AssetUpdateSchema.safeParse({ ...STAMP, machine_note: "" }).success).toBe(false);
    expect(
      AssetUpdateSchema.safeParse({ ...STAMP, machine_note: "x".repeat(MACHINE_NOTE_MAX) }).success,
    ).toBe(true);
    expect(
      AssetUpdateSchema.safeParse({ ...STAMP, machine_note: "x".repeat(MACHINE_NOTE_MAX + 1) })
        .success,
    ).toBe(false);
    expect(AssetUpdateSchema.safeParse({ ...STAMP, machine_note: 5 }).success).toBe(false);
    expect(MACHINE_NOTE_MAX).toBe(2000);
  });
});
