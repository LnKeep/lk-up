// A person's saved list views (contracts §56, decision 8): read from the replica, which carries
// only the signed-in person's own (the matrix), ordered by `position`; the writes that save,
// rename, delete and reorder them. A reorder renumbers the views whose place changes and goes out
// through `useSync().writeMany` as one unit.

import { SAVED_VIEW_QUERY_MAX, type SavedViewList } from "@lkup/schema";
import type { EditableState, LocalWrite } from "@lkup/sync";
import { useMemo } from "react";
import { useSync } from "../sync/context.tsx";
import { fieldString, useLive } from "../sync/replica.ts";

export interface SavedView {
  id: string;
  list: SavedViewList;
  name: string;
  query: string;
  position: number;
}

function isList(value: unknown): value is SavedViewList {
  return (
    value === "work_orders" ||
    value === "requests" ||
    value === "assets" ||
    value === "parts" ||
    value === "pm"
  );
}

/** The person's live views of one list, by position, then name. */
export function savedViewsOf(
  states: readonly EditableState[],
  personId: string | null,
  list: SavedViewList,
): SavedView[] {
  const out: SavedView[] = [];
  for (const s of states) {
    if (s.fields.person_id !== personId || s.fields.list !== list || !isList(s.fields.list)) {
      continue;
    }
    const position = Number(s.fields.position);
    out.push({
      id: s.entity_id,
      list: s.fields.list,
      name: fieldString(s, "name") ?? "",
      query: fieldString(s, "query") ?? "",
      position: Number.isFinite(position) ? position : 0,
    });
  }
  return out.sort(
    (a, b) =>
      a.position - b.position ||
      a.name.localeCompare(b.name) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

export function useSavedViews(list: SavedViewList): SavedView[] {
  const { personId } = useSync();
  const states = useLive("saved_view");
  return useMemo(() => savedViewsOf(states, personId, list), [states, personId, list]);
}

/** After the last view. */
export function nextPosition(views: readonly SavedView[]): number {
  return views.reduce((max, v) => Math.max(max, v.position + 1), 0);
}

/** Why a view cannot be saved under this name and query, or null. */
export function saveProblem(name: string, query: string): "name" | "long" | null {
  if (name.trim() === "") return "name";
  if (query.length > SAVED_VIEW_QUERY_MAX) return "long";
  return null;
}

export function createViewWrite(
  personId: string,
  list: SavedViewList,
  name: string,
  query: string,
  position: number,
): LocalWrite {
  return {
    entity: "saved_view",
    kind: "create",
    payload: { person_id: personId, list, name: name.trim().replace(/\s+/g, " "), query, position },
  };
}

/**
 * The updates that move a view one place up (`-1`) or down (`+1`): the views are renumbered
 * 0, 1, 2, … in the new order and only those whose position changes are written. Empty when the
 * view is already at that end.
 */
export function reorderWrites(
  views: readonly SavedView[],
  id: string,
  delta: -1 | 1,
): LocalWrite[] {
  const from = views.findIndex((v) => v.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= views.length) return [];
  const order = [...views];
  const [moved] = order.splice(from, 1);
  if (!moved) return [];
  order.splice(to, 0, moved);
  const writes: LocalWrite[] = [];
  order.forEach((v, index) => {
    if (v.position !== index) {
      writes.push({
        entity: "saved_view",
        entity_id: v.id,
        kind: "update",
        payload: { position: index },
      });
    }
  });
  return writes;
}
