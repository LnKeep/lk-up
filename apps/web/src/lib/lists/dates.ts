// Calendar buckets the list filters share (contracts §56), on the site's calendar. The pure
// module lives in @lkup/schema (contracts §91.3); this file keeps its name here.

export type { DayBounds, Period } from "@lkup/schema/report-data";
export {
  addDays,
  boundsCache,
  DAY_MS,
  dayBounds,
  formatRange,
  PERIOD_PRESETS,
  parsePeriod,
  periodMatcher,
  startOfDayMs,
  weekdayOf,
} from "@lkup/schema/report-data";
