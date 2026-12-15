import { newOrgModules, ORG_MODULES, type OrgModule } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEVICE_LINKS,
  type NavKey,
  navGroup,
  navLayout,
  sheetGroups,
  sidebarLinks,
} from "./nav-layout.ts";

// docs/DESIGN_NAV.md item 3, decided 2026-09-26: the table of tabs by role.
describe("navigation by role", () => {
  it("puts two role tabs, Scan, one more role tab on the phone bar", () => {
    expect(navLayout("operator").bar).toEqual(["home", "report", "scan", "my-requests"]);
    expect(navLayout("technician").bar).toEqual(["home", "work-orders", "scan", "assets"]);
    expect(navLayout("manager").bar).toEqual(["home", "work-orders", "scan", "requests"]);
    expect(navLayout("admin").bar).toEqual(navLayout("manager").bar);
  });

  it("gives a viewer the technician's screens without «Report a problem» (contracts §68.1)", () => {
    expect(navLayout("viewer").bar).toEqual(navLayout("technician").bar);
    expect(navLayout("viewer").more).toEqual(
      navLayout("technician").more.filter((key) => key !== "report"),
    );
    expect(sidebarLinks("viewer")).not.toContain("report");
    expect(sidebarLinks("viewer")).not.toContain("people");
  });

  it("keeps the manager's layout while the role is not known yet", () => {
    expect(navLayout(null)).toEqual(navLayout("manager"));
  });

  it("reaches every screen of the role once, from the bar or from More", () => {
    for (const role of ["viewer", "operator", "technician", "manager", "admin"] as const) {
      const layout = navLayout(role);
      const all = [...layout.bar, ...layout.more, ...DEVICE_LINKS];
      expect(new Set(all).size, role).toBe(all.length);
      // the bar leads the sidebar in its order; the Calendar sits right after Work orders
      expect(
        sidebarLinks(role)
          .filter((key) => key !== "calendar")
          .slice(0, 4),
        role,
      ).toEqual([...layout.bar]);
      expect(new Set(sidebarLinks(role)), role).toEqual(new Set([...layout.bar, ...layout.more]));
    }
    expect(navLayout("technician").more).toEqual([
      "calendar",
      "documents",
      "parts",
      "tools",
      "requests",
      "procedures",
      "pm",
      "report",
    ]);
    expect(navLayout("manager").more).toEqual([
      "calendar",
      "assets",
      "documents",
      "parts",
      "tools",
      "procedures",
      "pm",
      "reports",
      "people",
      "report",
    ]);
    expect(navLayout("operator").more).toEqual(["assets", "documents"]);
  });

  it("puts the Calendar first in More and right after Work orders in the sidebar for technicians and up, never for operators (contracts §63)", () => {
    expect(navLayout("operator").more).not.toContain("calendar");
    expect(sidebarLinks("operator")).not.toContain("calendar");
    for (const role of ["technician", "manager", "admin", null] as const) {
      expect(navLayout(role).more[0], String(role)).toBe("calendar");
      const links = sidebarLinks(role);
      expect(links.indexOf("calendar"), String(role)).toBe(links.indexOf("work-orders") + 1);
      expect(
        links.filter((key) => key === "calendar"),
        String(role),
      ).toHaveLength(1);
    }
    expect(sidebarLinks("manager")).toEqual([
      "home",
      "work-orders",
      "calendar",
      "scan",
      "requests",
      "assets",
      "documents",
      "parts",
      "tools",
      "procedures",
      "pm",
      "reports",
      "people",
      "report",
    ]);
    expect(sidebarLinks("technician", { parts: false })).toEqual([
      "home",
      "work-orders",
      "calendar",
      "scan",
      "assets",
      "documents",
      "tools",
      "requests",
      "procedures",
      "pm",
      "report",
    ]);
  });

  it("puts Procedures right before PM for technicians and up, never for operators (contracts §53)", () => {
    expect(sidebarLinks("operator")).not.toContain("procedures");
    for (const role of ["technician", "manager", "admin"] as const) {
      const links = sidebarLinks(role);
      expect(links.indexOf("procedures"), role).toBe(links.indexOf("pm") - 1);
    }
  });

  it("puts Parts right after Documents for technicians and up, never for operators (contracts §35)", () => {
    expect(navLayout("operator").more).not.toContain("parts");
    expect(sidebarLinks("operator")).not.toContain("parts");
    for (const role of ["technician", "manager", "admin"] as const) {
      expect(navLayout(role).more, role).toContain("parts");
      const links = sidebarLinks(role);
      expect(links.indexOf("parts"), role).toBe(links.indexOf("documents") + 1);
    }
  });

  // ----- contracts §45 (track UX): the Parts module switch -----
  it("drops Parts from More and the sidebar when the module is off, and nothing else (contracts §45)", () => {
    for (const role of ["technician", "manager", "admin"] as const) {
      const on = navLayout(role);
      const off = navLayout(role, { parts: false });
      expect(off.bar, role).toEqual(on.bar);
      expect(off.more, role).toEqual(on.more.filter((key) => key !== "parts"));
      expect(off.more, role).not.toContain("parts");
      expect(sidebarLinks(role, { parts: false }), role).toEqual(
        sidebarLinks(role).filter((key) => key !== "parts"),
      );
      expect(sidebarLinks(role, { parts: false }), role).not.toContain("parts");
      // absent and true both mean on
      expect(navLayout(role, {}), role).toEqual(on);
      expect(navLayout(role, { parts: true }), role).toEqual(on);
    }
    // the operator never had it: the layout is the very same object
    expect(navLayout("operator", { parts: false })).toBe(navLayout("operator"));
    expect(navLayout(null, { parts: false }).more).not.toContain("parts");
  });
  // ----- end contracts §45 -----

  // ----- contracts §95.1 (track MOD): every module switch -----
  const MENU_MODULES = {
    parts: "parts",
    pm: "pm",
    procedures: "procedures",
    documents: "documents",
    // Contracts §106.5: the tool list.
    tools: "tools",
  };
  it("drops exactly the screens of the modules that are off; the bar never changes (contracts §95.1)", () => {
    const roles = ["viewer", "operator", "technician", "manager", "admin", null] as const;
    const switchValue = fc.oneof(fc.constant(undefined), fc.boolean());
    fc.assert(
      fc.property(
        fc.constantFrom(...roles),
        fc.record(
          Object.fromEntries(ORG_MODULES.map((k) => [k, switchValue])) as Record<
            OrgModule,
            typeof switchValue
          >,
        ),
        (role, modules) => {
          const off = new Set(
            Object.entries(MENU_MODULES)
              .filter(([module]) => modules[module as OrgModule] === false)
              .map(([, key]) => key),
          );
          const base = navLayout(role);
          const layout = navLayout(role, modules);
          expect(layout.bar).toEqual(base.bar);
          expect(layout.more).toEqual(base.more.filter((key) => !off.has(key)));
          expect(sidebarLinks(role, modules)).toEqual(
            sidebarLinks(role).filter((key) => !off.has(key)),
          );
        },
      ),
    );
  });

  it("a new plant's menu is the core only (contracts §95.1)", () => {
    const fresh = newOrgModules();
    expect(sidebarLinks("admin", fresh)).toEqual([
      "home",
      "work-orders",
      "calendar",
      "scan",
      "requests",
      "assets",
      "reports",
      "people",
      "report",
    ]);
    expect(navLayout("technician", fresh).more).toEqual(["calendar", "requests", "report"]);
    expect(navLayout("operator", fresh).more).toEqual(["assets"]);
  });
  // ----- end contracts §95.1 -----

  it("puts Reports right after PM for managers and admins, never for technicians or operators (contracts §42)", () => {
    for (const role of ["viewer", "operator", "technician"] as const) {
      expect(navLayout(role).more, role).not.toContain("reports");
      expect(sidebarLinks(role), role).not.toContain("reports");
    }
    for (const role of ["manager", "admin"] as const) {
      const links = sidebarLinks(role);
      expect(links.indexOf("reports"), role).toBe(links.indexOf("pm") + 1);
    }
  });

  it("puts Documents in More for every role and right after Assets in the sidebar (contracts §27)", () => {
    for (const role of ["operator", "technician", "manager", "admin"] as const) {
      expect(navLayout(role).more, role).toContain("documents");
      const links = sidebarLinks(role);
      expect(links.indexOf("documents"), role).toBe(links.indexOf("assets") + 1);
    }
  });
});

// Contracts §182.6, mockup F: the More sheet in groups.
const ALL_KEYS: readonly NavKey[] = [
  "home",
  "work-orders",
  "calendar",
  "requests",
  "my-requests",
  "report",
  "scan",
  "assets",
  "documents",
  "pm",
  "procedures",
  "parts",
  "tools",
  "reports",
  "people",
  "sync",
  "settings",
];

describe("the More sheet in groups (contracts §182.6)", () => {
  it("every screen belongs to Work, Plant or Me", () => {
    expect(ALL_KEYS.map((key) => [key, navGroup(key)])).toEqual([
      ["home", "me"],
      ["work-orders", "work"],
      ["calendar", "work"],
      ["requests", "work"],
      ["my-requests", "work"],
      ["report", "work"],
      ["scan", "me"],
      ["assets", "plant"],
      ["documents", "plant"],
      ["pm", "work"],
      ["procedures", "work"],
      ["parts", "plant"],
      ["tools", "plant"],
      ["reports", "plant"],
      ["people", "plant"],
      ["sync", "me"],
      ["settings", "me"],
    ]);
  });

  it("splits layout.more by group, in the role's order, and loses nothing", () => {
    for (const role of ["viewer", "operator", "technician", "manager", "admin", null] as const) {
      const { more } = navLayout(role);
      const { work, plant } = sheetGroups(role);
      expect([...work, ...plant].sort(), String(role)).toEqual([...more].sort());
      expect(work, String(role)).toEqual(more.filter((key) => navGroup(key) === "work"));
      expect(plant, String(role)).toEqual(more.filter((key) => navGroup(key) === "plant"));
      for (const key of [...work, ...plant]) expect(navGroup(key)).not.toBe("me");
    }
  });

  it("the manager's sheet: the work, then the plant", () => {
    expect(sheetGroups("manager")).toEqual({
      work: ["calendar", "procedures", "pm", "report"],
      plant: ["assets", "documents", "parts", "tools", "reports", "people"],
    });
  });

  it("an operator's sheet has only the plant; the work group is empty", () => {
    expect(sheetGroups("operator")).toEqual({ work: [], plant: ["assets", "documents"] });
  });

  it("a module turned off leaves its group (contracts §95.1)", () => {
    expect(sheetGroups("technician", { parts: false, pm: false })).toEqual({
      work: ["calendar", "requests", "procedures", "report"],
      plant: ["documents", "tools"],
    });
    const fresh = newOrgModules();
    expect(sheetGroups("technician", fresh)).toEqual({
      work: ["calendar", "requests", "report"],
      plant: [],
    });
  });
});
