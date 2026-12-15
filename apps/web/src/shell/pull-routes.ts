// Where a pull from the top of a touch screen runs Sync now (contracts §187.1): Home and the
// lists. A table of routes, not a flag each page sets, matched as `parents.ts` (§182.2) and
// `help/routes.ts` match: the pattern as written in `router.tsx` without the leading slash, React
// Router's own ranking. Record pages and forms are not in it — a pull there would meet a text
// field, a signature pad, a photo markup or a floor plan, and their data is the same replica.
// Reports is a task of its own.

import { matchRoutes } from "react-router";

/** Route pattern (as written in the router, without the leading slash) of a screen that pulls. */
export const PULL_ROUTES: readonly string[] = [
  "",
  "work-orders",
  "requests",
  "assets",
  "parts",
  "parts/counts",
  "pm",
  "calendar",
  "documents",
  "procedures",
  "tools",
  "purchase-orders",
  "free",
  "notifications",
  "settings/people",
];

const MATCHERS = PULL_ROUTES.map((path) => ({ path: `/${path}` }));

/** True when a pull on this location runs Sync now. */
export function isPullRoute(pathname: string): boolean {
  return matchRoutes(MATCHERS, pathname) !== null;
}
