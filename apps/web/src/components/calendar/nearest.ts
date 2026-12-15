// The day to jump to when the shown days hold nothing (contracts §138.4): the closest day, by
// calendar distance from the anchor, that carries a work order and is not shown now. Pure.

const DAY_MS = 86_400_000;

/** `YYYY-MM-DD` as a day count; NaN for anything else. */
function dayNumber(day: string): number {
  return Date.parse(`${day}T00:00:00Z`) / DAY_MS;
}

/**
 * Of `days` (a work order's due day each, null for none), the one nearest to `anchor` that is not
 * in `shown`; the earlier one when two are as near. Null when none qualifies.
 */
export function nearestDay(
  days: readonly (string | null)[],
  anchor: string,
  shown: ReadonlySet<string>,
): string | null {
  const at = dayNumber(anchor);
  let best: string | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const day of days) {
    if (day === null || shown.has(day)) continue;
    const n = dayNumber(day);
    if (Number.isNaN(n)) continue;
    const distance = Math.abs(n - at);
    if (distance < bestDistance || (distance === bestDistance && best !== null && day < best)) {
      best = day;
      bestDistance = distance;
    }
  }
  return best;
}
