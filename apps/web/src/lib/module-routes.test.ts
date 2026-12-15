// Contracts §95.1: which pages and help entries each module takes with it. Every listed pattern
// is a page of the router (through the help map, which `help.test.ts` keeps equal to the router),
// the router's ranking decides (`/pm/new` is PM, `/assets/new` is nobody's), Parts keep their own
// gate, and the hidden help keys are exactly those of the modules that are off.

import { newOrgModules, ORG_MODULES, type OrgModule } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HELP_ROUTES } from "../help/routes.ts";
import {
  closedModuleAt,
  HELP_MODULES,
  hiddenHelpKeys,
  MODULE_ROUTES,
  moduleOfPath,
} from "./module-routes.ts";
import { type Modules, modulesOf } from "./modules.ts";

const ALL_ON: Modules = modulesOf(undefined);
const switches = fc.record(
  Object.fromEntries(ORG_MODULES.map((k) => [k, fc.boolean()])) as Record<
    OrgModule,
    fc.Arbitrary<boolean>
  >,
);

describe("module routes (contracts §95.1)", () => {
  it("lists only routes the router has", () => {
    for (const path of Object.keys(MODULE_ROUTES)) {
      expect(Object.hasOwn(HELP_ROUTES, path), path).toBe(true);
    }
  });

  it("finds the module of a location by the router's ranking", () => {
    expect(moduleOfPath("/pm")).toBe("pm");
    expect(moduleOfPath("/pm/new")).toBe("pm");
    expect(moduleOfPath("/pm/01JABC")).toBe("pm");
    expect(moduleOfPath("/procedures/01JABC")).toBe("procedures");
    expect(moduleOfPath("/meters/01JABC")).toBe("meters");
    expect(moduleOfPath("/documents/restricted/new")).toBe("documents");
    expect(moduleOfPath("/settings/vendors/01JABC")).toBe("vendors");
    expect(moduleOfPath("/certificates/01JABC")).toBe("certifications");
    expect(moduleOfPath("/assets/from-template")).toBe("asset_templates");
    // the core and the rest belong to nobody
    for (const path of ["/", "/work-orders", "/work-orders/new", "/assets", "/assets/new"]) {
      expect(moduleOfPath(path), path).toBeNull();
    }
    for (const path of ["/assets/01JABC", "/requests/new", "/settings", "/settings/modules"]) {
      expect(moduleOfPath(path), path).toBeNull();
    }
    expect(moduleOfPath("/station")).toBeNull();
    expect(moduleOfPath("/nowhere/at/all")).toBeNull();
  });

  it("closes a page exactly when its module is off, never Parts (their own gate)", () => {
    fc.assert(
      fc.property(switches, fc.constantFrom(...Object.keys(MODULE_ROUTES)), (modules, path) => {
        const concrete = `/${path.replaceAll(/:[a-zA-Z]+/g, "01JABCDEF")}`;
        const module = MODULE_ROUTES[path] as OrgModule;
        const expected = module !== "parts" && !modules[module] ? module : null;
        expect(closedModuleAt(concrete, modules)).toBe(expected);
      }),
    );
    for (const path of Object.keys(MODULE_ROUTES)) {
      expect(closedModuleAt(`/${path}`, ALL_ON), path).toBeNull();
    }
  });

  it("gives each module's help to the module, and shared help to nobody", () => {
    expect(HELP_MODULES.pm).toBe("pm");
    expect(HELP_MODULES["pm-schedule"]).toBe("pm");
    expect(HELP_MODULES.documents).toBe("documents");
    expect(HELP_MODULES["restricted-document"]).toBe("documents");
    expect(HELP_MODULES.parts).toBe("parts");
    expect(HELP_MODULES.station).toBe("stations");
    expect(HELP_MODULES["settings-teams"]).toBe("teams");
    expect(HELP_MODULES.skills).toBe("certifications");
    expect(HELP_MODULES["assets-from-template"]).toBe("asset_templates");
    // the label sheets serve assets and locations too; the modules page is everybody's
    expect(HELP_MODULES.labels).toBeUndefined();
    expect(HELP_MODULES["settings-modules"]).toBeUndefined();
    expect(HELP_MODULES["work-orders"]).toBeUndefined();
  });

  it("hides exactly the help of the modules that are off", () => {
    fc.assert(
      fc.property(switches, (modules) => {
        const hidden = hiddenHelpKeys(modules);
        for (const key of new Set(Object.values(HELP_ROUTES))) {
          const module = HELP_MODULES[key];
          expect(hidden.has(key), key).toBe(module !== undefined && !modules[module]);
        }
      }),
    );
    expect(hiddenHelpKeys(ALL_ON).size).toBe(0);
    const fresh = hiddenHelpKeys(modulesOf({ modules: newOrgModules() }));
    for (const key of ["pm", "procedures", "documents", "parts", "station", "settings-vendors"]) {
      expect(fresh.has(key), key).toBe(true);
    }
  });
});
