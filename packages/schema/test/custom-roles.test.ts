// Contracts §118: the catalog of switches, the derivation of a person's switches from their
// memberships (`siteSwitchesOf`, one function for the server and the device) and the money columns.

import { getTableColumns } from "drizzle-orm";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  closedSwitches,
  isRoleSwitch,
  knownSwitches,
  MONEY_FIELDS,
  OFFERED_SWITCHES,
  ROLE_SWITCHES,
  SWITCH_BASES,
  SWITCH_GROUP,
  SWITCH_GROUPS,
  SWITCH_IMPLIES,
  SWITCH_MODULE,
  SWITCH_OFFERED,
  SWITCH_PHRASES,
  siteSwitchesOf,
  switchApplies,
  withoutMoney,
} from "../src/custom-roles.ts";
import { ENTITY_NAMES, TABLES } from "../src/registry.ts";
import { ORG_MODULES } from "../src/tables/core.ts";
import { CUSTOM_ROLE_BASES, ROLES } from "../src/tables/people.ts";
import {
  CustomRoleInsertSchema,
  CustomRoleUpdateSchema,
  MembershipInsertSchema,
  MembershipUpdateSchema,
  parsePayload,
} from "../src/zod/index.ts";
import { IDS, ROWS, T0 } from "./helpers.ts";

const A = IDS.siteA;
const B = IDS.siteB;
const ME = IDS.technician;

const membership = (site: string, role: string, customRoleId: unknown, extra = {}) => ({
  id: `m-${site}-${role}-${customRoleId}`,
  person_id: ME,
  site_id: site,
  role,
  custom_role_id: customRoleId,
  deleted_at: null,
  ...extra,
});
const customRoles: Record<string, Record<string, unknown>> = {
  noParts: { id: "noParts", base_role: "technician", switches: ["use_parts"], deleted_at: null },
  noCosts: { id: "noCosts", base_role: "technician", switches: ["see_costs", "use_parts"] },
  gone: { id: "gone", base_role: "technician", switches: ["edit_pm"], deleted_at: T0 },
  json: { id: "json", base_role: "manager", switches: '["close_work_orders","nonsense"]' },
  none: { id: "none", base_role: "technician", switches: [] },
};
const lookup = (id: string) => customRoles[id];

describe("the catalog (contracts §118.2)", () => {
  it("sixteen keys in the order of the table; every key has bases, a group, a phrase", () => {
    expect(ROLE_SWITCHES).toEqual([
      "create_work_orders",
      "close_work_orders",
      "reopen_work_orders",
      "edit_finished_work_orders",
      "approve_work_orders",
      "delete_records",
      "triage_requests",
      "use_parts",
      "adjust_stock",
      "edit_parts",
      "write_purchase_orders",
      "approve_purchase_orders",
      "edit_pm",
      "edit_assets",
      "edit_vendors",
      "see_costs",
    ]);
    for (const key of ROLE_SWITCHES) {
      expect(SWITCH_BASES[key].length).toBeGreaterThan(0);
      for (const base of SWITCH_BASES[key]) expect(CUSTOM_ROLE_BASES).toContain(base);
      expect(SWITCH_GROUPS).toContain(SWITCH_GROUP[key]);
      expect(SWITCH_PHRASES[key].length).toBeGreaterThan(0);
      expect(SWITCH_PHRASES[key]).not.toMatch(/^change/i);
      const module = SWITCH_MODULE[key];
      if (module) expect(ORG_MODULES).toContain(module);
    }
  });

  it("the groups are contiguous in catalog order (Settings lists them as they come)", () => {
    const seen: string[] = [];
    for (const key of ROLE_SWITCHES) {
      const group = SWITCH_GROUP[key];
      if (seen[seen.length - 1] !== group) seen.push(group);
    }
    expect(seen).toEqual([...SWITCH_GROUPS]);
  });

  it("«See costs» is not offered in this wave: stored and valid, offered: false, implying nothing (review M3)", () => {
    expect(OFFERED_SWITCHES).toEqual(ROLE_SWITCHES.filter((k) => k !== "see_costs"));
    for (const key of ROLE_SWITCHES) expect(SWITCH_OFFERED[key], key).toBe(key !== "see_costs");
    // the key stays in the catalog, with its bases, phrase and group, so a stored value stays valid
    expect(isRoleSwitch("see_costs")).toBe(true);
    expect(SWITCH_BASES.see_costs).toEqual(["viewer", "technician", "manager"]);
    expect(SWITCH_GROUP.see_costs).toBe("money");
    expect(Object.hasOwn(SWITCH_IMPLIES, "see_costs")).toBe(false);
    // the two approval switches stand alone: neither is taken with it, a stored list of any shape is closed
    expect(closedSwitches("manager", ["see_costs"])).toEqual(["see_costs"]);
    expect(closedSwitches("manager", ["approve_work_orders"])).toEqual(["approve_work_orders"]);
    expect(
      closedSwitches("manager", ["see_costs", "approve_work_orders", "approve_purchase_orders"]),
    ).toEqual(["approve_work_orders", "approve_purchase_orders", "see_costs"]);
    // a stored value from before this decision (the closure with its approvals) still reads as it was
    expect(knownSwitches(["approve_work_orders", "approve_purchase_orders", "see_costs"])).toEqual([
      "approve_work_orders",
      "approve_purchase_orders",
      "see_costs",
    ]);
    expect(
      CustomRoleUpdateSchema.safeParse({ updated_at: T0, switches: ["see_costs"] }).success,
    ).toBe(true);
  });

  it("the bases are the built-in roles but admin", () => {
    expect(CUSTOM_ROLE_BASES).toEqual(ROLES.filter((r) => r !== "admin"));
    expect(switchApplies("approve_work_orders", "manager")).toBe(true);
    expect(switchApplies("approve_work_orders", "technician")).toBe(false);
    expect(switchApplies("use_parts", "admin")).toBe(false);
    expect(switchApplies("see_costs", "operator")).toBe(false);
    expect(switchApplies("close_work_orders", "viewer")).toBe(false);
  });

  it("isRoleSwitch knows exactly the sixteen keys", () => {
    for (const key of ROLE_SWITCHES) expect(isRoleSwitch(key)).toBe(true);
    for (const x of ["admin", "", "toString", "constructor", null, undefined, 3, {}, ["use_parts"]])
      expect(isRoleSwitch(x)).toBe(false);
  });

  it("closedSwitches: unknown and not-applicable keys dropped, the implications added, catalog order", () => {
    // No PO writing ⇒ no PO approval — only where it applies. «See costs» is not offered in this wave
    // (review M3): it implies nothing, the two approval switches stand alone.
    expect(closedSwitches("manager", ["see_costs"])).toEqual(["see_costs"]);
    expect(closedSwitches("manager", ["write_purchase_orders"])).toEqual([
      "write_purchase_orders",
      "approve_purchase_orders",
    ]);
    // a technician has neither approval: nothing to add
    expect(closedSwitches("technician", ["see_costs"])).toEqual(["see_costs"]);
    expect(
      closedSwitches("technician", ["write_purchase_orders", "write_purchase_orders"]),
    ).toEqual(["write_purchase_orders"]);
    expect(closedSwitches("viewer", ["use_parts", "fly", "see_costs", 3])).toEqual(["see_costs"]);
    expect(closedSwitches("manager", [])).toEqual([]);
  });

  it("closedSwitches is idempotent, applicable, catalog-ordered and implication-closed (property)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ROLES),
        fc.subarray([...ROLE_SWITCHES, "bogus"]),
        (base, keys) => {
          const closed = closedSwitches(base, keys);
          expect(closedSwitches(base, closed)).toEqual(closed);
          expect(closed).toEqual(ROLE_SWITCHES.filter((k) => closed.includes(k)));
          for (const key of closed) {
            expect(switchApplies(key, base)).toBe(true);
            for (const implied of SWITCH_IMPLIES[key] ?? [])
              if (switchApplies(implied, base)) expect(closed).toContain(implied);
          }
          for (const key of keys) {
            if (isRoleSwitch(key) && switchApplies(key, base)) expect(closed).toContain(key);
          }
        },
      ),
    );
  });

  it("knownSwitches reads an array or its JSON text, drops the unknown, keeps catalog order", () => {
    expect(knownSwitches(["use_parts", "close_work_orders", "use_parts", "nope"])).toEqual([
      "close_work_orders",
      "use_parts",
    ]);
    expect(knownSwitches('["edit_pm","create_work_orders"]')).toEqual([
      "create_work_orders",
      "edit_pm",
    ]);
    for (const bad of [null, undefined, 3, "x", "{", "{}", {}, '{"a":1}'])
      expect(knownSwitches(bad)).toEqual([]);
  });
});

describe("siteSwitchesOf (contracts §118.3)", () => {
  it("a person without a custom role has none: {} (so their actor stays deep-equal)", () => {
    expect(siteSwitchesOf(ME, [membership(A, "technician", null)], lookup)).toEqual({});
    expect(siteSwitchesOf(ME, [], lookup)).toEqual({});
  });

  it("each live membership with a custom role: the row's keys by site, catalog order", () => {
    const got = siteSwitchesOf(
      ME,
      [membership(A, "technician", "noCosts"), membership(B, "manager", "json")],
      lookup,
    );
    expect(got).toEqual({ [A]: ["use_parts", "see_costs"], [B]: ["close_work_orders"] });
  });

  it("a role with no switch off leaves its site out", () => {
    expect(siteSwitchesOf(ME, [membership(A, "technician", "none")], lookup)).toEqual({});
  });

  it("a deleted custom role still takes away (the invariants keep memberships off it)", () => {
    expect(siteSwitchesOf(ME, [membership(A, "technician", "gone")], lookup)).toEqual({
      [A]: ["edit_pm"],
    });
  });

  it("skips: a missing role row, a deleted membership, another person, an admin, an unknown role", () => {
    const rows = [
      membership(A, "technician", "missing"),
      membership(B, "technician", "noParts", { deleted_at: T0 }),
      { ...membership(B, "technician", "noParts"), person_id: IDS.manager },
      membership("S3", "admin", "noParts"),
      membership("S4", "boss", "noParts"),
      membership("S5", "technician", 7),
      { ...membership("S6", "technician", "noParts"), site_id: null },
    ];
    expect(siteSwitchesOf(ME, rows, lookup)).toEqual({});
  });

  it("the base role of the custom role is not consulted: the membership's own role decides what is skipped", () => {
    // a custom role built on `technician` named by a manager membership still applies (fail closed)
    expect(siteSwitchesOf(ME, [membership(A, "manager", "noParts")], lookup)).toEqual({
      [A]: ["use_parts"],
    });
  });

  it("two memberships on one site: the higher role's keys; equal roles: the union", () => {
    const higher = siteSwitchesOf(
      ME,
      [membership(A, "technician", "noParts"), membership(A, "manager", "json")],
      lookup,
    );
    expect(higher).toEqual({ [A]: ["close_work_orders"] });
    // the higher membership has no custom role: nothing is taken away at that site
    expect(
      siteSwitchesOf(
        ME,
        [membership(A, "technician", "noParts"), membership(A, "manager", null)],
        lookup,
      ),
    ).toEqual({});
    // an admin membership on the site ends it
    expect(
      siteSwitchesOf(
        ME,
        [membership(A, "technician", "noParts"), membership(A, "admin", null)],
        lookup,
      ),
    ).toEqual({});
    const union = siteSwitchesOf(
      ME,
      [membership(A, "technician", "noParts"), membership(A, "technician", "noCosts")],
      lookup,
    );
    expect(union).toEqual({ [A]: ["use_parts", "see_costs"] });
  });

  it("is independent of the order of the memberships (property)", () => {
    const all = [
      membership(A, "technician", "noParts"),
      membership(A, "manager", "json"),
      membership(A, "technician", "noCosts"),
      membership(B, "technician", "noCosts"),
      membership(B, "viewer", "none"),
      membership("S3", "manager", "gone"),
    ];
    const expected = siteSwitchesOf(ME, all, lookup);
    fc.assert(
      fc.property(fc.shuffledSubarray(all, { minLength: all.length }), (shuffled) => {
        expect(siteSwitchesOf(ME, shuffled, lookup)).toEqual(expected);
      }),
    );
  });

  it("accepts any iterable of rows", () => {
    function* rows() {
      yield membership(A, "technician", "noParts");
    }
    expect(siteSwitchesOf(ME, rows(), lookup)).toEqual({ [A]: ["use_parts"] });
    expect(siteSwitchesOf(ME, new Set([membership(B, "technician", "noParts")]), lookup)).toEqual({
      [B]: ["use_parts"],
    });
  });
});

describe("money (contracts §118.5)", () => {
  it("every real column named *price*, *cost*, *amount* or *rate* is in MONEY_FIELDS", () => {
    const missing: string[] = [];
    for (const entity of ENTITY_NAMES) {
      for (const [name, column] of Object.entries(getTableColumns(TABLES[entity].table))) {
        if (column.columnType !== "SQLiteReal" || !/price|cost|amount|rate/.test(name)) continue;
        if (!MONEY_FIELDS[entity]?.includes(name)) missing.push(`${entity}.${name}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("and every field in MONEY_FIELDS is a real column of its table", () => {
    for (const [entity, fields] of Object.entries(MONEY_FIELDS)) {
      const columns = getTableColumns(TABLES[entity as keyof typeof TABLES].table);
      for (const field of fields ?? []) {
        expect(columns[field]?.columnType, `${entity}.${field}`).toBe("SQLiteReal");
      }
    }
    // The eleven columns the survey of §118.5 found, and the budget's amount (contracts §122.7).
    expect(Object.values(MONEY_FIELDS).flat()).toHaveLength(12);
  });

  it("withoutMoney drops those keys and nothing else, and returns the same row when there are none", () => {
    const movement = withoutMoney("inventory_movement", ROWS.consumptionByTech);
    expect("unit_cost_at" in movement).toBe(false);
    expect(movement.delta).toBe(ROWS.consumptionByTech.delta);
    expect(Object.keys(movement)).toHaveLength(Object.keys(ROWS.consumptionByTech).length - 1);
    // the original is untouched
    expect(ROWS.consumptionByTech.unit_cost_at).toBe(12.5);
    expect(withoutMoney("work_order", ROWS.woMine)).toBe(ROWS.woMine);
    expect(withoutMoney("person", { id: "p", name: "Pat" })).toEqual({ id: "p", name: "Pat" });
    expect(withoutMoney("person", { id: "p", hourly_rate: null })).toEqual({ id: "p" });
  });
});

describe("custom_role and membership.custom_role_id payloads (contracts §118.1)", () => {
  const create = {
    id: IDS.customRoleNoParts,
    created_at: T0,
    updated_at: T0,
    name: "Technician without parts",
    base_role: "technician",
    description: "Works the floor, no stock",
    switches: ["use_parts"],
  };

  it("a role parses as written; switches default to none; the description is optional", () => {
    expect(CustomRoleInsertSchema.parse(create)).toEqual(create);
    const bare = CustomRoleInsertSchema.parse({
      ...create,
      description: undefined,
      switches: undefined,
    });
    expect(bare.switches).toEqual([]);
    expect(CustomRoleInsertSchema.safeParse({ ...create, description: null }).success).toBe(true);
  });

  it("refuses: admin as a base, unknown or repeated keys, more than sixteen, a blank or long name", () => {
    const bad = (extra: Record<string, unknown>) =>
      CustomRoleInsertSchema.safeParse({ ...create, ...extra }).success;
    expect(bad({ base_role: "admin" })).toBe(false);
    expect(bad({ base_role: "owner" })).toBe(false);
    expect(bad({ switches: ["use_parts", "use_parts"] })).toBe(false);
    expect(bad({ switches: ["fly"] })).toBe(false);
    expect(bad({ switches: [...ROLE_SWITCHES, "use_parts"] })).toBe(false);
    expect(bad({ switches: [...ROLE_SWITCHES] })).toBe(true); // the whole catalog is sixteen: the base decides which apply
    expect(bad({ name: "   " })).toBe(false);
    expect(bad({ name: "x".repeat(61) })).toBe(false);
    expect(bad({ name: "x".repeat(60) })).toBe(true);
    expect(bad({ description: "x".repeat(501) })).toBe(false);
    expect(bad({ description: "   " })).toBe(false);
    expect(bad({ site_id: IDS.siteA })).toBe(false); // org-wide: no site column (strict)
    expect(bad({ surprise: 1 })).toBe(false);
  });

  it("the name is trimmed", () => {
    expect(CustomRoleInsertSchema.parse({ ...create, name: "  Lead  " }).name).toBe("Lead");
  });

  it("an update names what changes; it never carries id or created_at, and keeps no default", () => {
    expect(
      CustomRoleUpdateSchema.safeParse({ updated_at: T0, switches: ["edit_pm"] }).success,
    ).toBe(true);
    const only = CustomRoleUpdateSchema.parse({ updated_at: T0, name: "Lead" });
    expect(only).toEqual({ updated_at: T0, name: "Lead" });
    expect(CustomRoleUpdateSchema.safeParse({ updated_at: T0, switches: ["fly"] }).success).toBe(
      false,
    );
    expect(CustomRoleUpdateSchema.safeParse({ updated_at: T0, base_role: "admin" }).success).toBe(
      false,
    );
  });

  it("is a synced entity with create, update and delete payloads", () => {
    expect(parsePayload("custom_role", "create", create).ok).toBe(true);
    expect(parsePayload("custom_role", "update", { updated_at: T0, name: "Lead" }).ok).toBe(true);
    expect(parsePayload("custom_role", "delete", { deleted_at: T0 }).ok).toBe(true);
    expect(parsePayload("custom_role", "append", create).ok).toBe(false);
  });

  it("a membership may name a custom role or null; an old payload without it still parses", () => {
    const membership = {
      id: ROWS.membershipTechnician.id,
      created_at: T0,
      updated_at: T0,
      person_id: IDS.technician,
      site_id: IDS.siteA,
      role: "technician",
    };
    expect(MembershipInsertSchema.safeParse(membership).success).toBe(true);
    expect(MembershipInsertSchema.safeParse({ ...membership, custom_role_id: null }).success).toBe(
      true,
    );
    expect(
      MembershipInsertSchema.safeParse({ ...membership, custom_role_id: IDS.customRoleNoParts })
        .success,
    ).toBe(true);
    expect(
      MembershipInsertSchema.safeParse({ ...membership, custom_role_id: "nope" }).success,
    ).toBe(false);
    expect(
      MembershipUpdateSchema.safeParse({ updated_at: T0, role: "manager", custom_role_id: null })
        .success,
    ).toBe(true);
  });
});
