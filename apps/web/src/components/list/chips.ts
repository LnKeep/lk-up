// The toggle behind a list's filter chip (contracts §186.3): pure, so the chips of the work
// orders, the parts and the saved views all agree on what «on» means.

import { filterValues, type ListQuery, withFilter } from "../../lib/list-query.ts";

/**
 * Whether the chip for `field = values` is on, and the query a tap on it gives. On when the field
 * holds exactly `values` (no `values`: the field is unset). `next` sets the field to `values`, or
 * clears it when the chip was on, so a second tap switches the chip off.
 */
export function filterChip(
  query: ListQuery,
  field: string,
  values: readonly string[],
): { active: boolean; next: ListQuery } {
  const current = filterValues(query, field);
  const active = current.length === values.length && values.every((v) => current.includes(v));
  return { active, next: withFilter(query, field, active ? [] : values) };
}
