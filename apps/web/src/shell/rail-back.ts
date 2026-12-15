// What the phone's rail shows on its left (contracts §182.3): the brand on a root screen, else
// «‹ Parent» — and what a tap on it does. Pure: the shell hands in the open location, the screens
// of the role's bar and More sheet, the page's own crumbs and the map's parent, already in words.

import type { Crumb } from "./crumbs.tsx";
import type { Visit } from "./nav-stack.ts";

export type RailParent =
  /** A screen of the More sheet: the tap opens the sheet. */
  | { kind: "more" }
  /** A named screen above this one. */
  | { kind: "to"; label: string; to: string }
  /** The screen before this one, else Home. */
  | { kind: "back" };

export interface RailParentInput {
  pathname: string;
  search: string;
  /** Screens whose rail shows the brand: Home, the role's four bar paths, Scan. */
  roots: ReadonlySet<string>;
  /** Screens of the More sheet: the role's `layout.more`, Sync, Settings, Trust or Connect. */
  morePaths: ReadonlySet<string>;
  /** The ancestors the page gave with `useCrumbs`, root first; null when it gave none. */
  crumbs: readonly Crumb[] | null;
  /** The map's parent of the open location (`parentFor`), its name already in words. */
  mapped: { kind: "to"; label: string; to: string } | { kind: "back" } | null;
  /** «Home»: where a scan lands you back. */
  homeLabel: string;
}

/** A path without a query or a trailing slash, for comparing places. */
export function pathOf(to: string): string {
  const path = to.split(/[?#]/)[0] ?? "";
  return path.length > 1 ? path.replace(/\/+$/, "") : path || "/";
}

/**
 * The parent of the open screen, or null when the rail shows the brand. First match: a scan's
 * landing goes Home; the page's last crumb (an operator's report from a machine goes back to it);
 * a screen of the More sheet goes to «More»; the map; else the screen before.
 */
export function railParent(input: RailParentInput): RailParent | null {
  const path = pathOf(input.pathname);
  const last = input.crumbs?.at(-1);
  if (!last && input.roots.has(path)) return null;
  if (new URLSearchParams(input.search).get("from") === "scan") {
    return { kind: "to", label: input.homeLabel, to: "/" };
  }
  if (last) return { kind: "to", label: last.label, to: last.to };
  if (input.morePaths.has(path)) return { kind: "more" };
  if (input.mapped === null) return null;
  return input.mapped;
}

/** What a tap on «‹ Parent» does. */
export type BackStep = "sheet" | "history" | { to: string };

/**
 * The entry before the cursor has the parent's path: Back (the list keeps its scroll and its `?`
 * filters); else go to the parent. «Back» goes Back when there is an entry before, else Home.
 */
export function backStep(parent: RailParent, previous: Visit | null): BackStep {
  if (parent.kind === "more") return "sheet";
  if (parent.kind === "back") return previous ? "history" : { to: "/" };
  return previous && pathOf(previous.pathname) === pathOf(parent.to)
    ? "history"
    : { to: parent.to };
}
