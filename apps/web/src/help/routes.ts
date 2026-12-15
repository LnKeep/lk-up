// Contracts §93: which help page each routed page opens. Every route of `src/router.tsx` (and
// `/report`) names its help file here; pages of one family share a file (a record's form for new
// and edit, the three label sheets). `help.test.ts` checks the router against this list and that
// every key has `<key>.en.md` and `<key>.es.md` beside this file — a new route without help fails it.

import { matchRoutes } from "react-router";

/** Route pattern (as written in the router, without the leading slash) → help key. */
export const HELP_ROUTES: Readonly<Record<string, string>> = {
  "": "home",
  assets: "assets",
  "assets/new": "asset-form",
  "assets/import": "asset-import",
  "assets/from-template": "assets-from-template",
  "assets/labels": "labels",
  "assets/:id": "asset",
  "assets/:id/edit": "asset-form",
  "locations/new": "location-form",
  "locations/labels": "labels",
  "locations/:id": "location",
  "locations/:id/edit": "location-form",
  "components/new": "component-form",
  "components/:id": "component",
  "components/:id/edit": "component-form",
  documents: "documents",
  "documents/new": "document-new",
  "documents/restricted/new": "restricted-document",
  "documents/restricted/:id": "restricted-document",
  "documents/:id": "document",
  // Contracts §168: the mechanic's list of what nobody has taken yet.
  free: "free",
  "work-orders": "work-orders",
  "work-orders/new": "work-order-form",
  "work-orders/import": "work-order-import",
  "downtime/import": "downtime-import",
  "work-orders/:id": "work-order",
  "work-orders/:id/edit": "work-order-form",
  calendar: "calendar",
  requests: "requests",
  "requests/new": "request-new",
  "requests/:id": "request",
  // Contracts §165.6: an operator's remark («Tell the mechanic»).
  "remarks/new": "remark-new",
  // Contracts §170.4: the operator's check of a machine, one screen.
  "inspections/new": "inspection-new",
  // Contracts §170.5: one check (who, when, the answers, the remarks), removed by a manager.
  "inspections/:id": "inspection",
  notifications: "notifications",
  pm: "pm",
  "pm/new": "pm-schedule",
  "pm/import": "pm-import",
  "pm/:id": "pm-schedule",
  procedures: "procedures",
  "procedures/new": "procedure",
  "procedures/:id": "procedure",
  "meters/:id": "meter",
  parts: "parts",
  "parts/new": "part-form",
  "parts/import": "part-import",
  "parts/labels": "labels",
  "parts/counts": "stock-counts",
  "parts/counts/:id": "stock-counts",
  "parts/:id": "part",
  "parts/:id/edit": "part-form",
  tools: "tools",
  "purchase-orders": "purchase-orders",
  "purchase-orders/:id": "purchase-order",
  scan: "scan",
  reports: "reports",
  search: "search",
  settings: "settings",
  "settings/server": "settings-server",
  "settings/organization": "settings-organization",
  "settings/modules": "settings-modules",
  "settings/categories": "settings-categories",
  "settings/budgets": "budgets",
  "settings/failure-codes": "settings-failure-codes",
  "settings/teams": "settings-teams",
  "settings/templates": "settings-templates",
  "settings/mail-templates": "mail-templates",
  "settings/report-schedules": "report-schedules",
  // Contracts §119.19: the automation rules and one rule's page share a help page.
  "settings/automations": "settings-automations",
  "settings/automations/:id": "settings-automations",
  "reports/new": "report-builder",
  "reports/saved/:id": "report-builder",
  "reports/dashboards/:id": "report-dashboard",
  "settings/asset-templates": "asset-templates",
  "settings/skills": "skills",
  "certificates/:personId": "certificates",
  "settings/shifts": "shifts",
  "settings/storerooms": "settings-storerooms",
  station: "station",
  "settings/hold-reasons": "settings-hold-reasons",
  "settings/vendors": "settings-vendors",
  "settings/vendors/:id": "settings-vendor",
  "settings/downtime-reasons": "settings-downtime-reasons",
  "settings/custom-fields": "settings-custom-fields",
  "settings/documents": "settings-documents",
  "settings/export": "settings-export",
  "settings/roles": "settings-roles",
  "settings/roles/new": "settings-roles",
  "settings/roles/:id": "settings-roles",
  "settings/people": "settings-people",
  "settings/people/import": "settings-people-import",
  "settings/people/:id": "settings-person",
  "settings/devices": "settings-devices",
  "settings/security": "settings-security",
  "settings/api": "settings-api",
  // Contracts §146.1: the LineKeeper On devices connected to machines.
  "settings/lk-devices": "settings-lk-devices",
  // Contracts §120.13: single sign-on with the company's accounts.
  "settings/sign-in": "settings-sign-in",
  "settings/electronic-records": "settings-electronic-records",
  "settings/notifications": "settings-notifications",
  // Contracts §116.14: outgoing webhooks and one webhook's delivery log share a help page.
  "settings/webhooks": "settings-webhooks",
  "settings/webhooks/:id": "settings-webhooks",
  "settings/my-notifications": "settings-my-notifications",
  "settings/my-security": "settings-my-security",
  "settings/appearance": "settings-appearance",
  "settings/about": "settings-about",
  "whats-new": "whats-new",
  features: "features",
  trust: "trust",
  connect: "connect",
  probe: "probe",
  "sign-in": "sign-in",
  "sign-in/reset": "password-reset",
  // Contracts §120.12: the return from single sign-on shares the sign-in help.
  "sign-in/sso": "sign-in",
  sync: "sync",
  "*": "not-found",
  // The public report poster (its own layout, outside the shell).
  report: "report",
  // Contracts §160.5: the wall board — a screen with no sign-in, opened with a board device's token.
  board: "board",
  // Contracts §99.5: the contractor's page of one work order (its own layout, no account).
  "c/:token": "contractor",
  // Contracts §107.4: the requester's «Did it help?» from the mailed link (no account).
  "s/:token": "survey",
};

/** Routes of the router that are not pages: `/setup` only redirects home. */
export const NOT_PAGES: ReadonlySet<string> = new Set(["setup"]);

const MATCHERS = Object.entries(HELP_ROUTES).map(([path, key]) => ({
  path: `/${path}`,
  handle: key,
}));

/**
 * The help key of a location (`/assets/01J…/edit` → `asset-form`). React Router's own ranking
 * decides, so static segments win over `:id` exactly as in the app; anything unknown is the
 * not-found page's help.
 */
export function helpKeyFor(pathname: string): string {
  const matches = matchRoutes(MATCHERS, pathname);
  const last = matches?.[matches.length - 1];
  return (last?.route.handle as string | undefined) ?? "not-found";
}
