// Screen width as a React value (contracts §138): a media query followed through `matchMedia`,
// false where there is none (a test runner). The app has three widths (contracts §188): a phone
// below 600, a tablet 600–899 that gets the phone's content, wider, and a desktop from 900; the
// one exception is the wide screen from 1280. CSS custom properties cannot drive `@media`, so the
// numbers live here and in the stylesheets, and `breakpoints.test.ts` holds the two together.

import { useEffect, useState } from "react";

/** The widest phone: what only says whether boxes fit (the short «+ New», the short brand). */
export const PHONE_MAX_WIDTH = 599;

/**
 * The widest screen of the phone's content (contracts §188.2): the tab bar's frame, below 900 px.
 * A tablet is in it. Two-line rows, the phone's header, the compact bar, the calendar's agenda.
 */
export const NARROW_MAX_WIDTH = 899;

/** The wide screen's first pixel: the calendar's side column, four reliability figures in a row. */
export const WIDE_MIN_WIDTH = 1280;

/** True while the window matches `(max-width: <maxWidth>px)`; false without `matchMedia`. */
export function useNarrowerThan(maxWidth: number): boolean {
  const query = `(max-width: ${maxWidth}px)`;
  const get = () => typeof window.matchMedia === "function" && window.matchMedia(query).matches;
  const [narrow, setNarrow] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const list = window.matchMedia(query);
    const on = () => setNarrow(list.matches);
    on();
    list.addEventListener("change", on);
    return () => list.removeEventListener("change", on);
  }, [query]);
  return narrow;
}

/** A phone: at most `PHONE_MAX_WIDTH` wide. */
export function usePhone(): boolean {
  return useNarrowerThan(PHONE_MAX_WIDTH);
}

/** A phone or a tablet: at most `NARROW_MAX_WIDTH` wide, the frame of the tab bar. */
export function useNarrow(): boolean {
  return useNarrowerThan(NARROW_MAX_WIDTH);
}
