// User categories (plan 3.5, contracts §28): org-wide, one list for assets and one for work
// orders, kept by managers under Settings → Categories. A deleted category stays in the replica
// so old rows keep their name; the forms offer only live ones of the right scope.

import { useLingui } from "@lingui/react/macro";
import { CATEGORY_SCOPES, type CategoryScope } from "@lkup/schema";
import { Select } from "@lkup/ui";
import { useMemo } from "react";
import { fieldString, useReplica } from "../sync/replica.ts";
import { nameKey } from "./asset-tree.ts";

export interface CategoryRow {
  id: string;
  name: string;
  applies_to: CategoryScope;
  deleted: boolean;
  /** Contracts §65.3: the person told of a new request in the category; null when none. */
  responsible_id: string | null;
  /** Contracts §122.2: the org-wide GL code its costs are booked to; null = none. */
  gl_code_id: string | null;
}

export function isCategoryScope(value: unknown): value is CategoryScope {
  return typeof value === "string" && (CATEGORY_SCOPES as readonly string[]).includes(value);
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function compareCategories(a: CategoryRow, b: CategoryRow): number {
  return collator.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Live categories of a scope, by name. */
export function liveCategories(rows: readonly CategoryRow[], scope: CategoryScope): CategoryRow[] {
  return rows.filter((c) => c.applies_to === scope && !c.deleted).sort(compareCategories);
}

/** A live category of the scope with this name (any case, accents or spacing), if any. */
export function findCategory(
  rows: readonly CategoryRow[],
  scope: CategoryScope,
  name: string,
): CategoryRow | undefined {
  const key = nameKey(name);
  return rows.find((c) => c.applies_to === scope && !c.deleted && nameKey(c.name) === key);
}

export interface CategoryData {
  /** Every category, deleted ones included. */
  all: CategoryRow[];
  byId: Map<string, CategoryRow>;
  live(scope: CategoryScope): CategoryRow[];
}

/** The categories in the replica's view. */
export function useCategories(): CategoryData {
  const states = useReplica("category");
  return useMemo(() => {
    const all: CategoryRow[] = [];
    for (const s of states) {
      if (s.cls !== "editable" || !isCategoryScope(s.fields.applies_to)) continue;
      all.push({
        id: s.entity_id,
        name: fieldString(s, "name") ?? "",
        applies_to: s.fields.applies_to,
        deleted: s.fields.deleted_at != null,
        responsible_id: fieldString(s, "responsible_id"),
        gl_code_id: fieldString(s, "gl_code_id"),
      });
    }
    all.sort(compareCategories);
    return {
      all,
      byId: new Map(all.map((c) => [c.id, c])),
      live: (scope: CategoryScope) => liveCategories(all, scope),
    };
  }, [states]);
}

/** A category's name as a record shows it: "Packaging", or "Packaging (removed)". */
export function useCategoryName(): (id: string | null | undefined) => string | null {
  const { t } = useLingui();
  const { byId } = useCategories();
  return (id) => {
    if (!id) return null;
    const c = byId.get(id);
    if (!c) return t`Unknown category`;
    const name = c.name;
    return c.deleted ? t`${name} (removed)` : name;
  };
}

/**
 * The category pick of the asset and work-order forms: "No category" plus the live categories
 * of the scope; a record whose category was removed keeps it as an option until changed.
 */
export function CategorySelect({
  id,
  scope,
  value,
  onChange,
  disabled,
}: {
  id: string;
  scope: CategoryScope;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const data = useCategories();
  const options = data.live(scope);
  const current = value ? data.byId.get(value) : undefined;
  const kept = value !== "" && !options.some((c) => c.id === value);
  const keptName = current?.name ?? "";
  return (
    <Select id={id} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
      <option value="">{t`No category`}</option>
      {kept ? (
        <option value={value}>{current ? t`${keptName} (removed)` : t`Unknown category`}</option>
      ) : null}
      {options.map((c) => (
        <option key={c.id} value={c.id}>
          {c.name}
        </option>
      ))}
    </Select>
  );
}
