// How meter numbers read on the screens (phone test 0.13.0, finding 9): every value with its unit
// ("12,500 h", grouped by the locale, the unit held to its number by a no-break space), a rate per
// day and a forecast day with how far it is ("Oct 6", 7 days ahead). Pure: the locale, the site's
// zone and "now" come from the caller; the words ("/day", "≈ … (in 7 days)") are the screen's.
// The maths — total, rate, forecast — stay in `@lkup/schema` meters (contracts §54).

import { dateInZone } from "./wo-form.ts";

const DAY = 86_400_000;

/** Between a number and its unit: a no-break space, so "12,500 h" never wraps apart. */
export const UNIT_GAP = " ";

/** A meter number in the locale: grouped, up to `digits` decimals ("12,500", "1,204.5"). */
export function meterNumber(value: number, locale: string, digits = 3): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(value);
}

/** A value with its unit: "12,500 h" (a meter without a unit shows the number alone). */
export function meterQuantity(value: number, unit: string, locale: string, digits = 3): string {
  const n = meterNumber(value, locale, digits);
  return unit === "" ? n : `${n}${UNIT_GAP}${unit}`;
}

/** A rate per day as an amount: one decimal at most ("15.6 h", "35 h"); the caller adds "/day". */
export function rateQuantity(perDay: number, unit: string, locale: string): string {
  return meterQuantity(perDay, unit, locale, 1);
}

/** Calendar days from `now`'s day to `ms`'s day in the zone (negative in the past). */
export function daysAhead(ms: number, now: number, zone: string): number {
  const day = (at: number) => {
    const [y = 1970, m = 1, d = 1] = dateInZone(at, zone).split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((day(ms) - day(now)) / DAY);
}

/** "Oct 6" in the zone; the year joins when it is not this year's ("Mar 3, 2027"). */
export function forecastDate(ms: number, now: number, zone: string, locale: string): string {
  const sameYear = dateInZone(ms, zone).slice(0, 4) === dateInZone(now, zone).slice(0, 4);
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    timeZone: zone,
  }).format(ms);
}

/**
 * How far a day is: "in 7 days", "tomorrow", "today", "3 days ago"; past six weeks in months
 * ("in 5 months"). The locale words come from `Intl.RelativeTimeFormat`.
 */
export function relativeDays(days: number, locale: string): string {
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (Math.abs(days) <= 45) return format.format(days, "day");
  return format.format(Math.round(days / 30.44), "month");
}
