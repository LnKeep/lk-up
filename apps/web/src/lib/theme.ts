// Appearance of this device (Settings → Appearance): a theme and the color-blind lamps. Kept in
// localStorage like the language: it belongs to the screen, not to the person, because phones and
// PCs on a plant floor are often shared. The tokens live in `@lkup/ui` tokens.css; this file only
// sets `data-theme` / `data-lamps` on <html>. The inline script in index.html repeats `apply` for
// the first paint, so the keys and values below must stay in step with it.

import { useCallback, useState } from "react";

export const THEMES = ["light", "auto", "dark", "contrast"] as const;
export type Theme = (typeof THEMES)[number];

export const LAMPS = ["standard", "cvd"] as const;
export type Lamps = (typeof LAMPS)[number];

export interface Appearance {
  theme: Theme;
  lamps: Lamps;
}

/** What a device starts with and what Reset returns to: the andon wall with the usual lamps. */
export const DEFAULT_APPEARANCE: Appearance = { theme: "light", lamps: "standard" };

export const THEME_KEY = "lkup.theme";
export const LAMPS_KEY = "lkup.lamps";

function isTheme(value: string | null | undefined): value is Theme {
  return (THEMES as readonly string[]).includes(value ?? "");
}

function isLamps(value: string | null | undefined): value is Lamps {
  return (LAMPS as readonly string[]).includes(value ?? "");
}

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    // Storage can be blocked (private mode, iframe).
    return undefined;
  }
}

export function isDefaultAppearance(a: Appearance): boolean {
  return a.theme === DEFAULT_APPEARANCE.theme && a.lamps === DEFAULT_APPEARANCE.lamps;
}

/** The stored appearance; anything missing or unknown falls back to the default. */
export function readAppearance(): Appearance {
  try {
    const store = storage();
    const theme = store?.getItem(THEME_KEY);
    const lamps = store?.getItem(LAMPS_KEY);
    return {
      theme: isTheme(theme) ? theme : DEFAULT_APPEARANCE.theme,
      lamps: isLamps(lamps) ? lamps : DEFAULT_APPEARANCE.lamps,
    };
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

/** Sets the attributes the tokens key on; the default leaves <html> without them. */
export function applyAppearance(a: Appearance, root: HTMLElement = document.documentElement): void {
  if (a.theme === DEFAULT_APPEARANCE.theme) delete root.dataset.theme;
  else root.dataset.theme = a.theme;
  if (a.lamps === DEFAULT_APPEARANCE.lamps) delete root.dataset.lamps;
  else root.dataset.lamps = a.lamps;
}

/** Applies and persists; the default removes the keys, so Reset leaves nothing behind. */
export function saveAppearance(a: Appearance): void {
  applyAppearance(a);
  try {
    const store = storage();
    if (a.theme === DEFAULT_APPEARANCE.theme) store?.removeItem(THEME_KEY);
    else store?.setItem(THEME_KEY, a.theme);
    if (a.lamps === DEFAULT_APPEARANCE.lamps) store?.removeItem(LAMPS_KEY);
    else store?.setItem(LAMPS_KEY, a.lamps);
  } catch {
    // Not persisted; the choice still applies until the app reloads.
  }
}

/** The appearance with a setter that applies and persists each change. */
export function useAppearance(): [Appearance, (next: Appearance) => void] {
  const [appearance, setAppearance] = useState<Appearance>(readAppearance);
  const set = useCallback((next: Appearance) => {
    saveAppearance(next);
    setAppearance(next);
  }, []);
  return [appearance, set];
}
