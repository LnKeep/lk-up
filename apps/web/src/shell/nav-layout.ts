// Which screens a role reaches from where (docs/DESIGN_NAV.md, the owner's decision of 2026-09-26,
// items 2 and 3). Phone: five slots — two role tabs, the raised Scan in the middle, one more role
// tab, More. More holds the rest. Desktop: the sidebar keeps every screen for every role, in the
// role's order (its bar first, then Scan, then the rest), and the device links under a hairline.

import type { OrgModules, Role } from "@lkup/schema";

export type NavKey =
  | "home"
  | "work-orders"
  | "calendar"
  | "requests"
  | "my-requests"
  | "report"
  | "scan"
  | "assets"
  | "documents"
  | "pm"
  | "procedures"
  | "parts"
  | "tools"
  | "reports"
  | "people"
  | "sync"
  | "settings";

export interface NavLayout {
  /** The phone bar: `[tab, tab, "scan", tab]`; "More" follows. */
  bar: readonly [NavKey, NavKey, "scan", NavKey];
  /** The data screens behind More on the phone, in the role's order. */
  more: readonly NavKey[];
}

/**
 * Everyone's device and personal links; they close the More sheet and the sidebar, after
 * Notifications (which carries the unread count, so the shell draws it itself).
 */
export const DEVICE_LINKS: readonly NavKey[] = ["sync", "settings"];

// Documents (contracts §27) are in More for every role, right after Assets in the sidebar; Parts
// (contracts §35) follow Documents for technicians and up, never for operators (no inventory);
// Reports (contracts §42) come after PM for managers and admins only; Procedures (contracts §53)
// come right before PM for technicians and up, never for operators (they see only the copy on
// their work order). The Calendar (contracts §63) is for technicians and up: first in More on the
// phone (Work orders holds a tab), right after Work orders in the sidebar. Tools (contracts §106)
// follow Parts for viewers, technicians and up; operators reach a tool by its label (Scan).
const OPERATOR: NavLayout = {
  bar: ["home", "report", "scan", "my-requests"],
  more: ["assets", "documents"],
};

// Contracts §68.1: a viewer reads like a technician and writes nothing — the technician's screens
// without «Report a problem» (a viewer who sees a problem tells someone or uses the public /report).
const VIEWER: NavLayout = {
  bar: ["home", "work-orders", "scan", "assets"],
  more: ["calendar", "documents", "parts", "tools", "requests", "procedures", "pm"],
};
const TECHNICIAN: NavLayout = {
  bar: ["home", "work-orders", "scan", "assets"],
  more: ["calendar", "documents", "parts", "tools", "requests", "procedures", "pm", "report"],
};

const MANAGER: NavLayout = {
  bar: ["home", "work-orders", "scan", "requests"],
  more: [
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
  ],
};

/**
 * Which screen each module switch (contracts §45, §95.1) takes with it when it is off; the
 * modules without a screen of their own in the menu (teams, vendors, shifts…) live in Settings.
 */
const MODULE_KEYS: Readonly<Partial<Record<keyof OrgModules, NavKey>>> = {
  parts: "parts",
  pm: "pm",
  procedures: "procedures",
  documents: "documents",
  tools: "tools",
};

/** The switches as the shell sees them; a switch absent = on. */
export type NavModules = Readonly<OrgModules>;

function roleLayout(role: Role | null): NavLayout {
  switch (role) {
    case "viewer":
      return VIEWER;
    case "operator":
      return OPERATOR;
    case "technician":
      return TECHNICIAN;
    default:
      return MANAGER;
  }
}

/**
 * The layout of a role. Before the first bootstrap the role is unknown (`null`): the manager's
 * layout, which was everyone's until the decision, so nothing jumps for an administrator. A
 * module turned off for the organization (contracts §45: `settings.modules`, absent = on) leaves
 * More — its screen is never in the bar.
 */
export function navLayout(role: Role | null, modules: NavModules = {}): NavLayout {
  const layout = roleLayout(role);
  const off = new Set<NavKey>();
  for (const [module, key] of Object.entries(MODULE_KEYS) as [keyof OrgModules, NavKey][]) {
    if (modules[module] === false) off.add(key);
  }
  if (off.size === 0 || !layout.more.some((key) => off.has(key))) return layout;
  return { bar: layout.bar, more: layout.more.filter((key) => !off.has(key)) };
}

/**
 * The sidebar's primary links on a wide screen: the bar, then the role's other screens; the
 * Calendar stands right after Work orders (contracts §63.1).
 */
export function sidebarLinks(role: Role | null, modules: NavModules = {}): NavKey[] {
  const layout = navLayout(role, modules);
  const links: NavKey[] = [...layout.bar, ...layout.more.filter((key) => key !== "calendar")];
  if (layout.more.includes("calendar"))
    links.splice(links.indexOf("work-orders") + 1, 0, "calendar");
  return links;
}

/** The groups of the More sheet (contracts §182.6, mockup F): the work, the plant, and «Me». */
export type NavGroup = "work" | "plant" | "me";

/**
 * Which group of the sheet a screen belongs to. Work: the orders, requests, procedures and PM the
 * work is done by; Plant: what it is done on and with — assets, documents, parts, tools, reports,
 * people; Me: Home, Scan, Sync, Settings (the bar's and the person's own).
 */
export function navGroup(key: NavKey): NavGroup {
  switch (key) {
    case "work-orders":
    case "calendar":
    case "requests":
    case "my-requests":
    case "report":
    case "pm":
    case "procedures":
      return "work";
    case "assets":
    case "documents":
    case "parts":
    case "tools":
    case "reports":
    case "people":
      return "plant";
    default:
      return "me";
  }
}

/**
 * `layout.more` split into the sheet's Work and Plant groups, each in the role's order. «Me» is
 * the sheet's own (Settings, Sync, the language, Connect or Trust, Sign out), not a layout entry.
 */
export function sheetGroups(
  role: Role | null,
  modules: NavModules = {},
): { work: NavKey[]; plant: NavKey[] } {
  const more = navLayout(role, modules).more;
  return {
    work: more.filter((key) => navGroup(key) === "work"),
    plant: more.filter((key) => navGroup(key) === "plant"),
  };
}
