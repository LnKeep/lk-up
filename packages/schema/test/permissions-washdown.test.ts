// Contracts §171.4: «Washdown done» is a `comment` of kind `washdown` on a machine. Every role of the
// site reads it with the machine; every role but the viewer appends it, as themselves, on an asset
// only; a retract is any comment's (its writer, managers and up). A `seen` / `fixed` comment still
// sits on a remark only. The matrix is judged against an oracle built on `roleAt` (per-site roles).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canRead, canWrite, roleAt, roleAtLeast } from "../src/permissions.ts";
import { ROLES } from "../src/tables/people.ts";
import { actor, CTX, IDS, ROWS, siteActor } from "./helpers.ts";

const washdown = (by: string, extra: Record<string, unknown> = {}) => ({
  entity: "asset",
  entity_id: IDS.assetA,
  body: "Washdown done",
  kind: "washdown",
  by,
  ...extra,
});

describe("Washdown done: a comment of kind washdown on a machine (contracts §171.4)", () => {
  it("an operator, a technician, a manager and an admin append their own on a machine of their site", () => {
    for (const role of ["operator", "technician", "manager", "admin"] as const) {
      const a = actor(role);
      expect(canWrite(a, "comment", "append", washdown(IDS[role]), undefined, CTX)).toEqual({
        ok: true,
      });
    }
  });

  it("a viewer never, and nobody for someone else", () => {
    expect(
      canWrite(actor("viewer"), "comment", "append", washdown(IDS.viewer), undefined, CTX).ok,
    ).toBe(false);
    expect(
      canWrite(actor("operator"), "comment", "append", washdown(IDS.technician), undefined, CTX),
    ).toEqual({ ok: false, reason: "operator may record a washdown only as themselves" });
    expect(
      canWrite(actor("manager"), "comment", "append", washdown(IDS.operator), undefined, CTX).ok,
    ).toBe(false);
  });

  it("another site's machine is never reachable", () => {
    const row = washdown(IDS.operator, { entity_id: IDS.assetB });
    expect(canWrite(actor("operator"), "comment", "append", row, undefined, CTX).ok).toBe(false);
    // …while the same operator holding site B writes it there
    expect(
      canWrite(actor("operator", [IDS.siteB]), "comment", "append", row, undefined, CTX).ok,
    ).toBe(true);
  });

  it("never on a request, a remark or a work order", () => {
    for (const [entity, id] of [
      ["request", IDS.reqMine],
      ["request", IDS.remarkTheirs],
      ["work_order", IDS.woMine],
    ] as const) {
      const row = washdown(IDS.operator, { entity, entity_id: id });
      const decision = canWrite(actor("operator"), "comment", "append", row, undefined, CTX);
      expect(decision.ok).toBe(false);
    }
    // a technician and a manager are refused on a remark all the same
    for (const role of ["technician", "manager", "admin"] as const) {
      const row = washdown(IDS[role], { entity: "request", entity_id: IDS.remarkTheirs });
      expect(canWrite(actor(role), "comment", "append", row, undefined, CTX).ok).toBe(false);
    }
  });

  it("seen and fixed stay on remarks: on a machine they are refused", () => {
    for (const kind of ["seen", "fixed"] as const) {
      for (const role of ["operator", "technician", "manager", "admin"] as const) {
        const row = { ...washdown(IDS[role]), kind };
        expect(canWrite(actor(role), "comment", "append", row, undefined, CTX).ok).toBe(false);
      }
    }
  });

  it("a plain comment on a machine is unchanged for the operator", () => {
    const row = {
      entity: "asset",
      entity_id: IDS.assetA,
      body: "Noisy",
      by: IDS.operator,
    };
    expect(canWrite(actor("operator"), "comment", "append", row, undefined, CTX).ok).toBe(true);
  });

  it("every role of the site reads it with the machine; another site's never", () => {
    for (const role of ROLES) {
      const a = actor(role);
      expect(canRead(a, "comment", ROWS.washdownOnAsset, CTX)).toBe(true);
      expect(canRead(a, "comment", ROWS.washdownTheirs, CTX)).toBe(true);
      // outside the site: nothing
      expect(canRead(actor(role, [IDS.siteB]), "comment", ROWS.washdownOnAsset, CTX)).toBe(false);
    }
  });

  it("a retract: the writer and managers and up, not a colleague operator or a viewer", () => {
    const own = { ...ROWS.washdownOnAsset, retracts: ROWS.washdownOnAsset.id };
    expect(canWrite(actor("operator"), "comment", "retract", own, undefined, CTX).ok).toBe(true);
    expect(canWrite(actor("manager"), "comment", "retract", own, undefined, CTX).ok).toBe(true);
    expect(canWrite(actor("admin"), "comment", "retract", own, undefined, CTX).ok).toBe(true);
    const theirs = { ...ROWS.washdownTheirs, retracts: ROWS.washdownTheirs.id };
    expect(canWrite(actor("operator"), "comment", "retract", theirs, undefined, CTX).ok).toBe(
      false,
    );
    expect(canWrite(actor("viewer"), "comment", "retract", own, undefined, CTX).ok).toBe(false);
  });

  it("property: with per-site roles, appending is exactly: a role above viewer at the machine's site, as oneself", () => {
    const people = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer];
    const siteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });
    fc.assert(
      fc.property(
        fc.constantFrom(...people),
        fc.constantFrom(...people),
        siteRole,
        siteRole,
        fc.constantFrom(IDS.assetA, IDS.assetB),
        (who, by, a, b, assetId) => {
          const roles: Record<string, (typeof ROLES)[number]> = {};
          if (a) roles[IDS.siteA] = a;
          if (b) roles[IDS.siteB] = b;
          const act = siteActor(who, roles);
          const site = assetId === IDS.assetA ? IDS.siteA : IDS.siteB;
          const role = roleAt(act, site);
          const row = washdown(by, { entity_id: assetId });
          const decision = canWrite(act, "comment", "append", row, undefined, CTX).ok;
          const expected = act.site_ids.length > 0 && by === who && roleAtLeast(role, "operator");
          expect(decision).toBe(expected);
        },
      ),
      { numRuns: 300 },
    );
  });
});
