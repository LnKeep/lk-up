// Contracts §95.1: which routed pages belong to which module, so a module turned off takes its
// pages and their help entries with it. One list of router patterns (as `help/routes.ts` writes
// them), matched with React Router's own ranking. Parts' pages keep their own gate (`PartsGate`,
// contracts §45) and are listed here for the help only; `/station` is left out on purpose — a
// device that is a station already keeps working when Stations go off (only making new ones
// stops), so its page is never closed.

import type { OrgModule } from "@lkup/schema";
import { matchRoutes } from "react-router";
import { HELP_ROUTES } from "../help/routes.ts";
import type { Modules } from "./modules.ts";

/** Router pattern (no leading slash) → the module it belongs to. */
export const MODULE_ROUTES: Readonly<Record<string, OrgModule>> = {
  pm: "pm",
  "pm/new": "pm",
  "pm/import": "pm",
  "pm/:id": "pm",
  procedures: "procedures",
  "procedures/new": "procedures",
  "procedures/:id": "procedures",
  "meters/:id": "meters",
  documents: "documents",
  "documents/new": "documents",
  "documents/restricted/new": "documents",
  "documents/restricted/:id": "documents",
  "documents/:id": "documents",
  parts: "parts",
  "parts/new": "parts",
  "parts/import": "parts",
  "parts/labels": "parts",
  "parts/counts": "parts",
  "parts/counts/:id": "parts",
  "parts/:id": "parts",
  "parts/:id/edit": "parts",
  // Contracts §103: purchase orders go with Parts.
  "purchase-orders": "parts",
  "purchase-orders/:id": "parts",
  "settings/teams": "teams",
  "settings/vendors": "vendors",
  "settings/vendors/:id": "vendors",
  "settings/skills": "certifications",
  "certificates/:personId": "certifications",
  "settings/shifts": "shifts",
  "settings/storerooms": "parts",
  "settings/asset-templates": "asset_templates",
  "assets/from-template": "asset_templates",
  tools: "tools",
};

/** Modules whose pages `ModuleGate` closes; Parts has its own gate with its own words. */
const GATED = (module: OrgModule): boolean => module !== "parts";

const MATCHERS = [
  ...Object.entries(MODULE_ROUTES).map(([path, module]) => ({
    path: `/${path}`,
    handle: module as OrgModule | null,
  })),
  // Everything else matches a catch-all, so `/pm/new` never ranks below `/pm/:id` by accident and
  // a path outside the list answers null.
  { path: "/*", handle: null as OrgModule | null },
];

/** The module a location belongs to (`/pm/01J…` → `pm`), or null for the core and the rest. */
export function moduleOfPath(pathname: string): OrgModule | null {
  const matches = matchRoutes(MATCHERS, pathname);
  const last = matches?.[matches.length - 1];
  return last?.route.handle ?? null;
}

/** The module whose switch closes the page at `pathname` (Parts excluded), or null. */
export function closedModuleAt(pathname: string, modules: Modules): OrgModule | null {
  const module = moduleOfPath(pathname);
  return module !== null && GATED(module) && !modules[module] ? module : null;
}

/**
 * Help key → module: a key belongs to a module when every route that opens it does (the label
 * sheets of assets, locations and parts share a key and stay). `/station`'s help is the Stations
 * module's: it explains a screen only stations show.
 */
export const HELP_MODULES: Readonly<Record<string, OrgModule>> = (() => {
  const byKey = new Map<string, Set<OrgModule | null>>();
  for (const [path, key] of Object.entries(HELP_ROUTES)) {
    const set = byKey.get(key) ?? new Set<OrgModule | null>();
    set.add(MODULE_ROUTES[path] ?? (path === "station" ? "stations" : null));
    byKey.set(key, set);
  }
  const out: Record<string, OrgModule> = {};
  for (const [key, set] of byKey) {
    const [only] = [...set];
    if (set.size === 1 && only) out[key] = only;
  }
  return out;
})();

/** The help keys hidden from All help and the search while their module is off. */
export function hiddenHelpKeys(modules: Modules): ReadonlySet<string> {
  const hidden = new Set<string>();
  for (const [key, module] of Object.entries(HELP_MODULES)) {
    if (!modules[module]) hidden.add(key);
  }
  return hidden;
}
