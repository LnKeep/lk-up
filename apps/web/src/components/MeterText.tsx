// Meter numbers as the screens say them (phone test 0.13.0, finding 9): every value with its unit
// ("12,500 h"), the rate per day ("35 h/day"), a forecast day and how far it is ("≈ Oct 6 (in 7
// days)"). The formats are `lib/meter-format.ts`; the words are here, through lingui.

import { useLingui } from "@lingui/react/macro";
import { useMemo } from "react";
import {
  daysAhead,
  forecastDate,
  meterNumber,
  meterQuantity,
  rateQuantity,
  relativeDays,
} from "../lib/meter-format.ts";

export interface MeterText {
  /** "12,500" */
  num(value: number): string;
  /** "12,500 h" */
  qty(value: number, unit: string): string;
  /** "35 h/day" */
  rate(perDay: number, unit: string): string;
  /** "≈ Oct 6 (in 7 days)" in the site's zone */
  forecast(ms: number, zone: string, now?: number): string;
  /** "≈ Oct 6": the chart's short form */
  day(ms: number, zone: string, now?: number): string;
}

export function useMeterText(): MeterText {
  const { t, i18n } = useLingui();
  const locale = i18n.locale;
  return useMemo(
    () => ({
      num: (value) => meterNumber(value, locale),
      qty: (value, unit) => meterQuantity(value, unit, locale),
      rate: (perDay, unit) => {
        const amount = rateQuantity(perDay, unit, locale);
        return t`${amount}/day`;
      },
      forecast: (ms, zone, now = Date.now()) => {
        const date = forecastDate(ms, now, zone, locale);
        const relative = relativeDays(daysAhead(ms, now, zone), locale);
        return t`≈ ${date} (${relative})`;
      },
      day: (ms, zone, now = Date.now()) => {
        const date = forecastDate(ms, now, zone, locale);
        return t`≈ ${date}`;
      },
    }),
    [t, locale],
  );
}
