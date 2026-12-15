// What's new and the feature status (contracts §73.2–73.4). The data is generated at build time
// from `CHANGELOG.md` and `docs/feature-status.json` (`tools/changelog.ts`,
// `tools/feature-status.ts`); the content is English only (the owner's rule for these pages),
// the pages' own words go through lingui.
//
// The update banner: this device keeps the last server version it showed in `lkup.seen_version`
// (localStorage, like the theme — it belongs to the screen, not to the person). A server newer
// than that shows «Updated to X — What's new» once; opening or dismissing it stores X. A first run
// (nothing stored) stores the version silently: a fresh install has nothing to announce.

import changelogJson from "../generated/changelog.json";
import featureStatusJson from "../generated/feature-status.json";
import { compareSemver, parseSemver } from "./version.ts";

export interface ChangelogVersion {
  version: string;
  date: string | null;
  items: string[];
}

export interface FeatureRow {
  feature: string;
  status: "available" | "planned" | "not_planned";
  label: string;
  note: string | null;
}

export interface FeatureStatus {
  promise: string;
  areas: { area: string; features: FeatureRow[] }[];
}

export const CHANGELOG: readonly ChangelogVersion[] = (
  changelogJson as { versions: ChangelogVersion[] }
).versions;

export const FEATURE_STATUS: FeatureStatus = featureStatusJson as FeatureStatus;

export const SEEN_VERSION_KEY = "lkup.seen_version";

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

/** The server version this device last announced (or stored silently), or null. */
export function readSeenVersion(): string | null {
  try {
    return storage()?.getItem(SEEN_VERSION_KEY) ?? null;
  } catch {
    return null;
  }
}

export function storeSeenVersion(version: string): void {
  try {
    storage()?.setItem(SEEN_VERSION_KEY, version);
  } catch {
    // A private window without storage: the banner may show again, nothing breaks.
  }
}

export type BannerDecision =
  | { kind: "none" }
  /** A first run: remember the version without a banner. */
  | { kind: "store"; version: string }
  | { kind: "show"; version: string };

/** What to do with the server's version given the stored one (pure). */
export function bannerDecision(seen: string | null, server: string | null): BannerDecision {
  if (server === null || parseSemver(server) === null) return { kind: "none" };
  if (seen === null || parseSemver(seen) === null) return { kind: "store", version: server };
  return compareSemver(server, seen) > 0 ? { kind: "show", version: server } : { kind: "none" };
}

/** The What's new page at a version (`?v=`), or the whole list. */
export function whatsNewPath(version?: string | null): string {
  return version ? `/whats-new?v=${encodeURIComponent(version)}` : "/whats-new";
}
