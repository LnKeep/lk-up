// Contracts §177.1 (c): the site's Wi-Fi names are one more column of the site and follow the
// site's own rule — the administrator writes, the manager of that site updates, technician,
// operator and viewer only read. No field-level rule: nothing here is a secret.

import { describe, expect, it } from "vitest";
import { canRead, canWrite } from "../src/permissions.ts";
import { actor, IDS, ROWS, siteActor } from "./helpers.ts";

const NAMES = { wifi_ssids: ["Plant", "Plant guest"] };
const row = { ...ROWS.siteA, ...NAMES };

describe("a site's Wi-Fi names in the matrix (contracts §177.1)", () => {
  it("every role at the site reads the site, names included; a stranger does not", () => {
    for (const role of ["viewer", "operator", "technician", "manager", "admin"] as const) {
      expect(canRead(actor(role), "site", row), role).toBe(true);
    }
    expect(canRead(actor("technician", [IDS.siteB]), "site", row)).toBe(false);
    expect(canRead(actor("operator", []), "site", row)).toBe(false);
  });

  it("the administrator sets and clears them, and creates a site that names some", () => {
    expect(canWrite(actor("admin"), "site", "update", row, NAMES).ok).toBe(true);
    expect(canWrite(actor("admin"), "site", "update", row, { wifi_ssids: null }).ok).toBe(true);
    expect(canWrite(actor("admin"), "site", "create", row, undefined).ok).toBe(true);
  });

  it("the manager of the site updates them; the manager of another site does not; a manager never creates a site", () => {
    expect(canWrite(actor("manager"), "site", "update", row, NAMES).ok).toBe(true);
    expect(canWrite(actor("manager", [IDS.siteB]), "site", "update", row, NAMES).ok).toBe(false);
    expect(canWrite(actor("manager"), "site", "create", row, undefined).ok).toBe(false);
    // a person who manages site B and only works at A reads A and cannot change it
    const split = siteActor(IDS.manager, { [IDS.siteA]: "technician", [IDS.siteB]: "manager" });
    expect(canWrite(split, "site", "update", row, NAMES).ok).toBe(false);
    expect(canWrite(split, "site", "update", ROWS.siteB, NAMES).ok).toBe(true);
  });

  it("technician, operator and viewer never write them", () => {
    for (const role of ["viewer", "operator", "technician"] as const) {
      const verdict = canWrite(actor(role), "site", "update", row, NAMES);
      expect(verdict.ok, role).toBe(false);
    }
  });
});
