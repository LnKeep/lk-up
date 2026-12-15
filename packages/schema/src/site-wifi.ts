// The Wi-Fi networks of a site (contracts §177): the stored value read defensively, and the check
// the form runs on one typed name before it joins the list. The Zod schema the server enforces is
// `SiteWifiSsidsSchema` (`zod/core.ts`); `ssidProblem` gives the same verdicts one name at a time.

import { SITE_WIFI_SSID_MAX, SITE_WIFI_SSIDS_MAX } from "./tables/core.ts";

/** Why a typed name cannot join the list; null = it can. */
export type SsidProblem = "empty" | "too_long" | "duplicate" | "full";

/**
 * A stored `site.wifi_ssids` as a list of names: the strings of an array, trimmed, empty ones and
 * repeats dropped, at most ten; anything that is not an array reads as none (an older or damaged
 * value never breaks a screen).
 */
export function siteWifiSsids(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const name = item.trim();
    if (name !== "" && !out.includes(name)) out.push(name);
    if (out.length === SITE_WIFI_SSIDS_MAX) break;
  }
  return out;
}

/** Whether `name` (as typed) may be added to `list`: the trimmed name must be 1–32 characters and 32 bytes, new, and the list not full. */
export function ssidProblem(name: string, list: readonly string[]): SsidProblem | null {
  const trimmed = name.trim();
  if (trimmed === "") return "empty";
  if (
    trimmed.length > SITE_WIFI_SSID_MAX ||
    new TextEncoder().encode(trimmed).length > SITE_WIFI_SSID_MAX
  ) {
    return "too_long";
  }
  if (list.includes(trimmed)) return "duplicate";
  if (list.length >= SITE_WIFI_SSIDS_MAX) return "full";
  return null;
}
