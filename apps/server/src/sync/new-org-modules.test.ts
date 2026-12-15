// Contracts §95.1: a new plant starts simple. The first-run seed writes the new organization's
// `settings.modules` with every optional module off (the core — work orders, assets, requests —
// is no module); `LKUP_NEW_ORG_MODULES=all` (the e2e servers) writes no `modules` at all; an
// organization that exists already is never touched — not at a restart, not after an admin
// changed a switch. The demo plant shows every module.

import { moduleEnabled, newOrgModules, ORG_MODULES } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, NEW_ORG_MODULES, parseNewOrgModules } from "../config.ts";
import { planDemoPlant } from "../demo/plan.ts";
import { createTestServer, type TestServer } from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

function orgOf(s: TestServer): EditableState {
  const org = [...s.runtime.authority.store.scan("org")][0];
  if (org?.cls !== "editable") throw new Error("no org");
  return org;
}

describe("the new organization's modules (contracts §95.1)", () => {
  it("the first-run seed turns every optional module off", async () => {
    const s = await createTestServer();
    servers.push(s);
    const settings = orgOf(s).fields.settings as Record<string, unknown>;
    expect(settings).toEqual({ modules: newOrgModules() });
    for (const key of ORG_MODULES) expect(moduleEnabled(settings, key), key).toBe(false);
    expect(s.logs.some((l) => l.includes("modules: core only"))).toBe(true);
  });

  it("`all` writes no modules: everything is on, as on a plant made before §95", async () => {
    const s = await createTestServer({ newOrgModules: "all" });
    servers.push(s);
    expect(orgOf(s).fields.settings ?? null).toBeNull();
    for (const key of ORG_MODULES) {
      expect(moduleEnabled(orgOf(s).fields.settings, key), key).toBe(true);
    }
  });

  it("an existing organization keeps its settings at a restart, whatever the option", async () => {
    // made with everything on (no modules) — a plant of before §95
    const before = await createTestServer({ newOrgModules: "all" });
    const restarted = await before.reopen();
    servers.push(restarted);
    expect(orgOf(restarted).fields.settings ?? null).toBeNull();

    // made core-only, then an admin turned PM on: a restart changes nothing
    const fresh = await createTestServer();
    const org = orgOf(fresh);
    fresh.clock.advance(1000);
    const res = await fresh.runtime.instanceOps([
      {
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: {
          settings: { modules: { ...newOrgModules(), pm: true } },
          updated_at: fresh.clock.now(),
        },
      },
    ]);
    expect(res.rejected).toEqual([]);
    const again = await fresh.reopen();
    servers.push(again);
    const settings = orgOf(again).fields.settings;
    expect(moduleEnabled(settings, "pm")).toBe(true);
    expect(moduleEnabled(settings, "parts")).toBe(false);
  });

  it("LKUP_NEW_ORG_MODULES is core (default) or all, nothing else", () => {
    expect(parseNewOrgModules(undefined)).toBe("core");
    for (const word of NEW_ORG_MODULES) {
      expect(parseNewOrgModules(word)).toBe(word);
      expect(parseNewOrgModules(word.toUpperCase())).toBe(word);
    }
    for (const bad of ["none", "on", "1", "parts"]) {
      expect(() => parseNewOrgModules(bad)).toThrow(ConfigError);
    }
  });

  it("the demo plant's marker drops the new plant's modules: the demo shows everything", () => {
    const plan = planDemoPlant(
      {
        orgId: "01K5Z3Q0000000000000000001",
        orgSettings: { anonymous_reports: true, modules: newOrgModules() },
        siteId: "01K5Z3Q0000000000000000002",
        storeroomId: "01K5Z3Q0000000000000000004",
        admin: { id: "01K5Z3Q0000000000000000003", name: "Admin", rename: true },
      },
      { now: Date.UTC(2026, 8, 27, 17, 0, 0), seed: 408 },
    );
    const settings = plan.marker.payload.settings as Record<string, unknown>;
    expect(settings.modules).toBeUndefined();
    expect(settings.anonymous_reports).toBe(true);
    expect(settings.demo).toBe(true);
    for (const key of ORG_MODULES) expect(moduleEnabled(settings, key), key).toBe(true);
  });
});
