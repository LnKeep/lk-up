// A site's calendar (contracts §20, §56, §91.3): the date of an instant in a zone and the last
// millisecond of a date there — what a work order's `due_at` holds and what the list filters'
// buckets read. Moved here from the web's `wo-form.ts` unchanged, so the report's data side runs
// on the server the same way (the web re-exports it).

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The zone itself when `Intl` knows it, else UTC (a site with a bad timezone still works). */
export function safeZone(timeZone: string | null | undefined): string {
  if (!timeZone) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return "UTC";
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();

export function wallClock(ms: number, timeZone: string): number[] {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, fmt);
  }
  const parts: Record<string, number> = {};
  for (const p of fmt.formatToParts(ms)) if (p.type !== "literal") parts[p.type] = Number(p.value);
  return [
    parts.year ?? 1970,
    parts.month ?? 1,
    parts.day ?? 1,
    parts.hour ?? 0,
    parts.minute ?? 0,
    parts.second ?? 0,
  ];
}

/** How far the zone's wall clock is ahead of UTC at the instant `ms`. */
export function zoneOffset(ms: number, timeZone: string): number {
  const [y = 1970, mo = 1, d = 1, h = 0, mi = 0, s = 0] = wallClock(ms, timeZone);
  return Date.UTC(y, mo - 1, d, h, mi, s) - Math.floor(ms / 1000) * 1000;
}

/**
 * Unix ms of the last millisecond of `date` (`YYYY-MM-DD`) in `timeZone` — what `due_at` holds
 * (contracts §20). Null for a malformed date.
 */
export function endOfDayMs(date: string, timeZone: string): number | null {
  const m = DATE.exec(date);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const zone = safeZone(timeZone);
  const wall = Date.UTC(y, mo - 1, d, 23, 59, 59, 999);
  if (!Number.isFinite(wall)) return null;
  let at = wall - zoneOffset(wall, zone);
  const again = wall - zoneOffset(at, zone);
  if (again !== at) at = again;
  if (dateInZone(at, zone) === date && dateInZone(at + 1, zone) > date) return at;
  // A clock change at midnight: the last hour repeats (the end is its second pass) or the next
  // midnight never happens. Find the first instant of the next day near the estimate.
  let lo = at - 4 * HOUR;
  let hi = at + 4 * HOUR;
  if (dateInZone(lo, zone) > date || dateInZone(hi, zone) <= date) return at;
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (dateInZone(mid, zone) > date) hi = mid;
    else lo = mid;
  }
  return lo;
}

const HOUR = 3_600_000;

/** The calendar date (`YYYY-MM-DD`) of the instant `ms` in `timeZone`. */
export function dateInZone(ms: number, timeZone: string): string {
  const [y = 1970, mo = 1, d = 1] = wallClock(ms, safeZone(timeZone));
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(y, 4)}-${pad(mo)}-${pad(d)}`;
}
