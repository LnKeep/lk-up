// One map of parents (contracts §182.2): for every screen, the screen above it. The phone's rail
// shows «‹ Parent» from it (§182.3), the desktop's header the whole chain (§182.4). A page whose
// parent is a record (an asset's location, a meter's machine) says so itself with `useCrumbs`; this
// table is what every other screen, and each page before its data has loaded, falls back to.
//
// Keyed and matched like `help/routes.ts`: the pattern as written in `router.tsx` without the
// leading slash, React Router's own ranking decides (a static segment beats `:id`).

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { matchRoutes } from "react-router";

/**
 * Where a screen leads up to: a static path (the label is that screen's `title`), `"back"` (the
 * screen before it, else Home) or nothing (a root: Home, Scan, the sign-in pages).
 */
export type ParentRef = { to: string } | "back" | null;

export interface ParentEntry {
  parent: ParentRef;
  /** What the screen is called when it is somebody's parent; every `{ to }` must reach one. */
  title?: MessageDescriptor;
}

const HOME = { to: "/" } as const;
const ASSETS = { to: "/assets" } as const;
const SETTINGS = { to: "/settings" } as const;

/** Route pattern (as written in the router, without the leading slash) → its parent. */
export const PARENT_ROUTES: Readonly<Record<string, ParentEntry>> = {
  "": { parent: null, title: msg`Home` },
  assets: { parent: HOME, title: msg`Assets` },
  "assets/new": { parent: ASSETS },
  "assets/import": { parent: ASSETS },
  "assets/from-template": { parent: ASSETS },
  "assets/labels": { parent: ASSETS },
  "assets/:id": { parent: ASSETS },
  "assets/:id/edit": { parent: ASSETS },
  "locations/new": { parent: ASSETS },
  "locations/labels": { parent: ASSETS },
  "locations/:id": { parent: ASSETS },
  "locations/:id/edit": { parent: ASSETS },
  "components/new": { parent: ASSETS },
  "components/:id": { parent: ASSETS },
  "components/:id/edit": { parent: ASSETS },
  documents: { parent: HOME, title: msg`Documents` },
  "documents/new": { parent: { to: "/documents" } },
  "documents/restricted/new": { parent: { to: "/documents" } },
  "documents/restricted/:id": { parent: { to: "/documents" } },
  "documents/:id": { parent: { to: "/documents" } },
  free: { parent: HOME },
  "work-orders": { parent: HOME, title: msg`Work orders` },
  "work-orders/new": { parent: { to: "/work-orders" } },
  "work-orders/import": { parent: { to: "/work-orders" } },
  "work-orders/:id": { parent: { to: "/work-orders" } },
  "work-orders/:id/edit": { parent: { to: "/work-orders" } },
  "downtime/import": { parent: { to: "/reports" } },
  calendar: { parent: HOME },
  requests: { parent: HOME, title: msg`Requests` },
  "requests/new": { parent: { to: "/requests" } },
  "requests/:id": { parent: { to: "/requests" } },
  "remarks/new": { parent: { to: "/requests" } },
  "inspections/new": { parent: ASSETS },
  "inspections/:id": { parent: ASSETS },
  notifications: { parent: "back" },
  pm: { parent: HOME, title: msg`PM` },
  "pm/new": { parent: { to: "/pm" } },
  "pm/import": { parent: { to: "/pm" } },
  "pm/:id": { parent: { to: "/pm" } },
  procedures: { parent: HOME, title: msg`Procedures` },
  "procedures/new": { parent: { to: "/procedures" } },
  "procedures/:id": { parent: { to: "/procedures" } },
  "meters/:id": { parent: ASSETS },
  parts: { parent: HOME, title: msg`Parts` },
  "parts/new": { parent: { to: "/parts" } },
  "parts/import": { parent: { to: "/parts" } },
  "parts/labels": { parent: { to: "/parts" } },
  "parts/counts": { parent: { to: "/parts" }, title: msg`Stock counts` },
  "parts/counts/:id": { parent: { to: "/parts/counts" } },
  "parts/:id": { parent: { to: "/parts" } },
  "parts/:id/edit": { parent: { to: "/parts" } },
  tools: { parent: HOME },
  "purchase-orders": { parent: { to: "/parts" }, title: msg`Purchase orders` },
  "purchase-orders/:id": { parent: { to: "/purchase-orders" } },
  scan: { parent: null },
  reports: { parent: HOME, title: msg`Reports` },
  "reports/new": { parent: { to: "/reports" } },
  "reports/saved/:id": { parent: { to: "/reports" } },
  "reports/dashboards/:id": { parent: { to: "/reports" } },
  search: { parent: "back" },
  settings: { parent: HOME, title: msg`Settings` },
  "settings/server": { parent: SETTINGS },
  "settings/organization": { parent: SETTINGS },
  "settings/modules": { parent: SETTINGS },
  "settings/electronic-records": { parent: SETTINGS },
  "settings/categories": { parent: SETTINGS },
  "settings/budgets": { parent: SETTINGS },
  "settings/failure-codes": { parent: SETTINGS },
  "settings/teams": { parent: SETTINGS },
  "settings/skills": { parent: SETTINGS },
  "certificates/:personId": { parent: SETTINGS },
  "settings/shifts": { parent: SETTINGS },
  "settings/storerooms": { parent: SETTINGS },
  "settings/templates": { parent: SETTINGS },
  "settings/hold-reasons": { parent: SETTINGS },
  "settings/vendors": { parent: SETTINGS, title: msg`Vendors` },
  "settings/vendors/:id": { parent: { to: "/settings/vendors" } },
  "settings/downtime-reasons": { parent: SETTINGS },
  "settings/asset-templates": { parent: SETTINGS },
  "settings/custom-fields": { parent: SETTINGS },
  "settings/documents": { parent: SETTINGS },
  "settings/export": { parent: SETTINGS },
  "settings/roles": { parent: SETTINGS, title: msg`Roles` },
  "settings/roles/new": { parent: { to: "/settings/roles" } },
  "settings/roles/:id": { parent: { to: "/settings/roles" } },
  "settings/people": { parent: SETTINGS, title: msg`People` },
  "settings/people/import": { parent: { to: "/settings/people" } },
  "settings/people/:id": { parent: { to: "/settings/people" } },
  "settings/devices": { parent: SETTINGS },
  "settings/security": { parent: SETTINGS },
  "settings/api": { parent: SETTINGS },
  "settings/lk-devices": { parent: SETTINGS },
  "settings/sign-in": { parent: SETTINGS },
  "settings/notifications": { parent: SETTINGS },
  "settings/mail-templates": { parent: SETTINGS },
  "settings/webhooks": { parent: SETTINGS, title: msg`Webhooks` },
  "settings/webhooks/:id": { parent: { to: "/settings/webhooks" } },
  "settings/report-schedules": { parent: SETTINGS },
  "settings/automations": { parent: SETTINGS, title: msg`Automations` },
  "settings/automations/:id": { parent: { to: "/settings/automations" } },
  "settings/my-notifications": { parent: SETTINGS },
  "settings/my-security": { parent: SETTINGS },
  "settings/appearance": { parent: SETTINGS },
  "settings/about": { parent: SETTINGS, title: msg`About` },
  "whats-new": { parent: { to: "/settings/about" } },
  features: { parent: { to: "/settings/about" } },
  trust: { parent: HOME },
  connect: { parent: HOME },
  probe: { parent: HOME },
  "sign-in": { parent: null },
  "sign-in/reset": { parent: null },
  "sign-in/sso": { parent: null },
  sync: { parent: HOME },
  "*": { parent: "back" },
  // Screens outside the shell, with frames of their own: no rail of this app.
  station: { parent: null },
  board: { parent: null },
  report: { parent: null },
  "c/:token": { parent: null },
  "s/:token": { parent: null },
};

const MATCHERS = Object.entries(PARENT_ROUTES).map(([path, entry]) => ({
  path: `/${path}`,
  handle: entry,
}));

/** The entry of a location, by React Router's own ranking; anything unknown is the `*` entry. */
export function entryFor(pathname: string): ParentEntry {
  const matches = matchRoutes(MATCHERS, pathname);
  const last = matches?.[matches.length - 1];
  return (last?.route.handle as ParentEntry | undefined) ?? { parent: "back" };
}

/** A screen above the open one, with its name. */
export interface Ancestor {
  to: string;
  title: MessageDescriptor;
}

/** The parent of a location: a named screen, «back» (the screen before it), or none (a root). */
export type ResolvedParent = (Ancestor & { kind: "to" }) | { kind: "back" } | null;

export function parentFor(pathname: string): ResolvedParent {
  const { parent } = entryFor(pathname);
  if (parent === null) return null;
  if (parent === "back") return { kind: "back" };
  const title = entryFor(parent.to).title;
  return title ? { kind: "to", to: parent.to, title } : { kind: "back" };
}

/**
 * Every screen above a location, root first, Home left out (contracts §182.4: Home never shows in
 * the breadcrumb line): `/settings/people/X` → Settings, People. Stops at a root, at «back» and
 * at a screen it has seen (a cycle).
 */
export function ancestorsFor(pathname: string): Ancestor[] {
  const chain: Ancestor[] = [];
  const seen = new Set<string>();
  let at = pathname;
  for (;;) {
    const parent = parentFor(at);
    if (parent === null || parent.kind === "back" || seen.has(parent.to)) break;
    seen.add(parent.to);
    if (parent.to !== "/") chain.unshift({ to: parent.to, title: parent.title });
    at = parent.to;
  }
  return chain;
}
