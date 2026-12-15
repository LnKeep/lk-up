// Contracts §192: where LK Up tells about LineKeeper On. A manager or an admin who types a
// machine's stops by hand sees one quiet line under Last stops with a link to the site; Hide keeps
// it away on this screen (localStorage, like the theme: it belongs to the screen, not the person).

import { type Role, roleAtLeast } from "@lkup/schema";

/** The site page about LineKeeper On (the app links `/up` the same way from the Excel workbook). */
export const LK_ON_URL = "https://lnkeep.tech/on";

export const LK_ON_HINT_KEY = "lkup.lkOnHint.hidden";

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

/** Whether Hide was pressed on this screen. A storage that throws counts as not hidden. */
export function lkOnHintHidden(): boolean {
  try {
    return storage()?.getItem(LK_ON_HINT_KEY) === "1";
  } catch {
    return false;
  }
}

/** Remembers Hide on this screen; false when the storage refused (the caller still hides it). */
export function hideLkOnHint(): boolean {
  try {
    const s = storage();
    if (!s) return false;
    s.setItem(LK_ON_HINT_KEY, "1");
    return true;
  } catch {
    return false;
  }
}

/**
 * §192.1: the line shows for a manager or an admin at the machine's site, on a machine with at
 * least one stop and none of them recorded by a device, while it is not hidden.
 */
export function showsLkOnHint(input: {
  role: Role | null | undefined;
  stops: readonly { source?: unknown }[];
  hidden: boolean;
}): boolean {
  if (input.hidden) return false;
  if (!roleAtLeast(input.role, "manager")) return false;
  if (input.stops.length === 0) return false;
  return input.stops.every((s) => s.source !== "device");
}
