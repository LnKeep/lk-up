// How wide a page's text may be (contracts §188.5): a record or a form holds to 1 100 px, on the
// left beside the sidebar, where the lists start; Home, the lists, the calendar and the reports
// take the whole content width. One table, not a class each page sets, so pages change nothing:
// `FullShell` passes the answer to `AppShell` (`width="narrow"`), which marks `<main>`.
//
// Keyed and matched like `parents.ts`: the pattern as written in `router.tsx` without the leading
// slash, React Router's own ranking decides (a static segment beats `:id`). A page with no entry
// is wide.

import { matchRoutes } from "react-router";

export type PageWidth = "narrow" | "wide";

/** Records, forms, Settings and the screens of a single task: at most 1 100 px of text. */
export const NARROW_ROUTES: readonly string[] = [
  // records
  "assets/:id",
  "locations/:id",
  "components/:id",
  "documents/:id",
  "documents/restricted/:id",
  "work-orders/:id",
  "requests/:id",
  "inspections/:id",
  "pm/:id",
  "procedures/:id",
  "meters/:id",
  "parts/:id",
  "parts/counts/:id",
  "purchase-orders/:id",
  "certificates/:personId",
  // forms
  "assets/new",
  "assets/from-template",
  "locations/new",
  "components/new",
  "documents/new",
  "documents/restricted/new",
  "work-orders/new",
  "requests/new",
  "remarks/new",
  "inspections/new",
  "pm/new",
  "procedures/new",
  "parts/new",
  "assets/:id/edit",
  "locations/:id/edit",
  "components/:id/edit",
  "work-orders/:id/edit",
  "parts/:id/edit",
  // Settings: the hub and every page under it
  "settings",
  "settings/server",
  "settings/organization",
  "settings/modules",
  "settings/electronic-records",
  "settings/categories",
  "settings/budgets",
  "settings/failure-codes",
  "settings/teams",
  "settings/skills",
  "settings/shifts",
  "settings/storerooms",
  "settings/templates",
  "settings/hold-reasons",
  "settings/vendors",
  "settings/vendors/:id",
  "settings/downtime-reasons",
  "settings/asset-templates",
  "settings/custom-fields",
  "settings/documents",
  "settings/export",
  "settings/roles",
  "settings/roles/new",
  "settings/roles/:id",
  "settings/people",
  "settings/people/:id",
  "settings/devices",
  "settings/security",
  "settings/api",
  "settings/lk-devices",
  "settings/sign-in",
  "settings/notifications",
  "settings/mail-templates",
  "settings/webhooks",
  "settings/webhooks/:id",
  "settings/report-schedules",
  "settings/automations",
  "settings/automations/:id",
  "settings/my-notifications",
  "settings/my-security",
  "settings/appearance",
  "settings/about",
  // the screens of one task
  "sign-in",
  "sign-in/reset",
  "sign-in/sso",
  "trust",
  "connect",
  "probe",
  "scan",
  "sync",
  "whats-new",
  "features",
];

/**
 * Wide pages that sit beside a narrow `:id` page: a list, a CSV preview or a label sheet that the
 * `:id` pattern would take for a record. Saying «wide» out loud is what makes them win the
 * ranking. Every other wide page (Home, the lists, `free`, `search`, `notifications`, `reports`
 * and `reports/*`, `calendar`) has no entry.
 */
export const WIDE_ROUTES: readonly string[] = [
  "assets/import",
  "assets/labels",
  "locations/labels",
  "work-orders/import",
  "pm/import",
  "parts/import",
  "parts/labels",
  "parts/counts",
  "settings/people/import",
];

const MATCHERS = [
  ...NARROW_ROUTES.map((path) => ({ path: `/${path}`, handle: "narrow" as PageWidth })),
  ...WIDE_ROUTES.map((path) => ({ path: `/${path}`, handle: "wide" as PageWidth })),
];

/** The width of a location, by React Router's own ranking; a page with no entry is wide. */
export function pageWidth(pathname: string): PageWidth {
  const matches = matchRoutes(MATCHERS, pathname);
  const last = matches?.[matches.length - 1];
  return (last?.route.handle as PageWidth | undefined) ?? "wide";
}
