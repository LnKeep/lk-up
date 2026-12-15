// Contracts §84: the vendor helpers of the app — the warranty's states (the badge) and the asset
// list's Warranty filter, the vendors a record of a scope may name, the name check the authority
// repeats, the form's patch, and the one-tap links (never a script).

import { type Actor, ROLES, type Role, roleAt, roleAtLeast } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  checkVendorForm,
  mailHref,
  mayEditVendor,
  telHref,
  type VendorRow,
  vendorData,
  vendorFits,
  vendorForm,
  vendorNameProblem,
  vendorPatch,
  vendorScopes,
  vendorsInScope,
  WARRANTY_ENDED_SHOWN_DAYS,
  WARRANTY_REMIND_DAYS,
  warrantyMatches,
  warrantyState,
  websiteHref,
} from "./vendors.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 9, 2, 15, 0);

function vendor(id: string, site_id: string | null, name: string, deleted = false): VendorRow {
  return {
    id,
    site_id,
    name,
    contact: null,
    phone: null,
    email: null,
    website: null,
    note: null,
    deleted,
  };
}

describe("the warranty badge's states (contracts §84.2)", () => {
  it("under warranty until the end, amber in its last 30 days, ended for 90 days, then nothing", () => {
    expect(warrantyState(null, NOW)).toEqual({ kind: "none" });
    expect(warrantyState(undefined, NOW)).toEqual({ kind: "none" });
    expect(warrantyState(NOW + 31 * DAY, NOW)).toEqual({
      kind: "active",
      until: NOW + 31 * DAY,
      endingSoon: false,
    });
    expect(warrantyState(NOW + WARRANTY_REMIND_DAYS * DAY, NOW)).toMatchObject({
      kind: "active",
      endingSoon: true,
    });
    expect(warrantyState(NOW, NOW)).toMatchObject({ kind: "active", endingSoon: true });
    expect(warrantyState(NOW - 1, NOW)).toEqual({ kind: "ended", until: NOW - 1 });
    expect(warrantyState(NOW - WARRANTY_ENDED_SHOWN_DAYS * DAY, NOW).kind).toBe("ended");
    expect(warrantyState(NOW - WARRANTY_ENDED_SHOWN_DAYS * DAY - 1, NOW)).toEqual({
      kind: "none",
    });
  });

  it("property: the filter's values agree with the badge (active/ending/ended/none)", () => {
    fc.assert(
      fc.property(
        fc.option(fc.integer({ min: -400 * DAY, max: 400 * DAY }), { nil: null }),
        (offset) => {
          const until = offset === null ? null : NOW + offset;
          const state = warrantyState(until, NOW);
          const none = warrantyMatches(until, "none", NOW);
          const active = warrantyMatches(until, "active", NOW);
          const ending = warrantyMatches(until, "ending", NOW);
          const ended = warrantyMatches(until, "ended", NOW);
          // exactly one of none / active / ended; ending is the active ones in their last 30 days
          if ([none, active, ended].filter(Boolean).length !== 1) return false;
          if (ending !== (state.kind === "active" && state.endingSoon)) return false;
          if (active !== (state.kind === "active")) return false;
          // the badge says nothing once a warranty ended more than 90 days ago, the filter still knows
          if (state.kind === "ended" && !ended) return false;
          return until === null ? none : !none;
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe("vendors in scope, names and rights (contracts §84.1)", () => {
  const data = vendorData([]);
  const list = [
    vendor("V-ORG", null, "Global"),
    vendor("V-A", "S-A", "Acme"),
    vendor("V-B", "S-B", "Acme"),
    vendor("V-GONE", "S-A", "Old", true),
  ];
  const byId = {
    ...data,
    all: list,
    live: list.filter((v) => !v.deleted),
    byId: new Map(list.map((v) => [v.id, v])),
  };

  it("a site's record names its site's and org-wide vendors; an org-wide part only org-wide ones", () => {
    expect(vendorsInScope(list, "S-A").map((v) => v.id)).toEqual(["V-ORG", "V-A"]);
    expect(vendorsInScope(list, null).map((v) => v.id)).toEqual(["V-ORG"]);
    expect(vendorFits(byId, "V-B", "S-A")).toBe(false);
    expect(vendorFits(byId, "V-GONE", "S-A")).toBe(false);
    expect(vendorFits(byId, null, "S-A")).toBe(true);
  });

  it("a name is unique among the live vendors of one scope, any case; a deleted one frees it", () => {
    expect(vendorNameProblem("  ", list, "S-A", null)).toBe("empty");
    expect(vendorNameProblem("x".repeat(121), list, "S-A", null)).toBe("too_long");
    expect(vendorNameProblem(" ACME ", list, "S-A", null)).toBe("taken");
    expect(vendorNameProblem("acme", list, "S-A", "V-A")).toBeNull();
    expect(vendorNameProblem("Acme", list, null, null)).toBeNull();
    expect(vendorNameProblem("old", list, "S-A", null)).toBeNull();
  });

  it("property: the scopes offered and the edit right follow the matrix (a manager at the site)", () => {
    const roleOrNone = fc.option(fc.constantFrom(...ROLES), { nil: undefined });
    fc.assert(
      fc.property(
        roleOrNone,
        roleOrNone,
        fc.constantFrom<string | null>(null, "S-A", "S-B"),
        (a, b, site) => {
          const site_roles: Record<string, Role> = {};
          if (a) site_roles["S-A"] = a;
          if (b) site_roles["S-B"] = b;
          const ids = Object.keys(site_roles);
          if (ids.length === 0) return true;
          const top = [a, b]
            .filter((r): r is Role => r !== undefined)
            .sort((x, y) => ROLES.indexOf(y) - ROLES.indexOf(x))[0] as Role;
          const actor: Actor = { person_id: "P", role: top, site_ids: ids, site_roles };
          const managerAt = (s: string | null) =>
            s === null
              ? ids.some((x) => roleAtLeast(roleAt(actor, x), "manager"))
              : roleAtLeast(roleAt(actor, s), "manager");
          const scopes = vendorScopes(actor);
          if (
            scopes.includes(site) !== managerAt(site) ||
            (site !== null && !ids.includes(site) && scopes.includes(site))
          )
            return false;
          return mayEditVendor(actor, { id: "V", site_id: site }) === managerAt(site);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("the vendor form (contracts §84.1)", () => {
  it("checks the email and the lengths; a create sends what is filled, an edit only what changed", () => {
    const form = { ...vendorForm(null, "S-A"), name: " Acme  Conveyors ", phone: "+1 555 0100" };
    expect(checkVendorForm({ ...form, email: "not mail" }, [], null)).toEqual({
      field: "email",
      problem: "email",
    });
    expect(checkVendorForm({ ...form, phone: "1".repeat(41) }, [], null)).toEqual({
      field: "phone",
      problem: "long",
    });
    expect(checkVendorForm(form, [], null)).toBeNull();
    expect(vendorPatch(form, null)).toEqual({
      name: "Acme Conveyors",
      site_id: "S-A",
      phone: "+1 555 0100",
    });
    const before = { ...vendor("V-A", "S-A", "Acme Conveyors"), phone: "+1 555 0100" };
    expect(vendorPatch(vendorForm(before, "S-A"), before)).toEqual({});
    expect(vendorPatch({ ...vendorForm(before, "S-A"), phone: "", site_id: null }, before)).toEqual(
      { phone: null, site_id: null },
    );
  });

  it("one tap: tel and mailto from what was typed; a website only as http(s), never a script", () => {
    expect(telHref("+1 (555) 010-0")).toBe("tel:+15550100");
    expect(telHref("ask Dana")).toBeNull();
    expect(mailHref(" service@acme.example ")).toBe("mailto:service@acme.example");
    expect(mailHref("nope")).toBeNull();
    expect(websiteHref("acme.example")).toBe("https://acme.example");
    expect(websiteHref("http://acme.example/parts")).toBe("http://acme.example/parts");
    expect(websiteHref("javascript:alert(1)")).toBeNull();
    expect(websiteHref("data:text/html,x")).toBeNull();
    expect(websiteHref("just words")).toBeNull();
  });
});
