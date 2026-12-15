// The selection of a list (contracts §79.1) as a pure store: Select turns the boxes on, a box picks
// a row, «Select all N shown» picks the rows the current filters show (never one they hide), Clear
// empties it. The selection survives sorting and scrolling — it is keyed by the filters alone —
// and a filter change clears it and leaves a note for the bar to say so. It is never saved in a
// view and never leaves the page.

import { useCallback, useMemo, useReducer } from "react";
import { type ListQuery, type QuerySpec, serializeListQuery } from "./list-query.ts";

export interface SelectionState {
  /** Select is on: the rows have boxes and the bar shows. */
  on: boolean;
  ids: ReadonlySet<string>;
  /** The filters the selection was made under (the query without its sort). */
  filterKey: string;
  /** The last filter change emptied a selection: the bar says so until the next pick. */
  cleared: boolean;
}

export type SelectionAction =
  | { type: "toggle-mode" }
  | { type: "toggle"; id: string }
  | { type: "select-all"; ids: readonly string[] }
  | { type: "clear" }
  | { type: "filters"; key: string };

export function initialSelection(filterKey = ""): SelectionState {
  return { on: false, ids: new Set(), filterKey, cleared: false };
}

export function selectionReducer(state: SelectionState, action: SelectionAction): SelectionState {
  switch (action.type) {
    case "toggle-mode":
      return state.on
        ? { ...state, on: false, ids: new Set(), cleared: false }
        : { ...state, on: true, cleared: false };
    case "toggle": {
      if (!state.on) return state;
      const ids = new Set(state.ids);
      if (ids.has(action.id)) ids.delete(action.id);
      else ids.add(action.id);
      return { ...state, ids, cleared: false };
    }
    case "select-all":
      if (!state.on) return state;
      return { ...state, ids: new Set(action.ids), cleared: false };
    case "clear":
      return { ...state, ids: new Set(), cleared: false };
    case "filters":
      if (action.key === state.filterKey) return state;
      return {
        ...state,
        filterKey: action.key,
        ids: new Set(),
        cleared: state.ids.size > 0,
      };
  }
}

/** The part of a list query that decides which rows are shown: everything but the sort. */
export function filterKeyOf(query: ListQuery, spec: QuerySpec): string {
  return serializeListQuery({ ...query, sort: null }, spec);
}

/** The ids still selected among `shown` (a row edited out of the filter is no longer picked). */
export function selectedShown<Row>(
  ids: ReadonlySet<string>,
  shown: readonly Row[],
  rowKey: (row: Row) => string,
): Row[] {
  if (ids.size === 0) return [];
  return shown.filter((row) => ids.has(rowKey(row)));
}

export interface Selection {
  on: boolean;
  ids: ReadonlySet<string>;
  cleared: boolean;
  has(id: string): boolean;
  toggleMode(): void;
  toggle(id: string): void;
  selectAll(ids: readonly string[]): void;
  clear(): void;
}

/**
 * A list's selection, cleared whenever `filterKey` changes (render-time, like `usePaged`: the
 * reducer sees the new key before the rows of the new filters are painted with old boxes).
 */
export function useSelection(filterKey: string): Selection {
  const [raw, dispatch] = useReducer(selectionReducer, filterKey, initialSelection);
  const state =
    raw.filterKey === filterKey ? raw : selectionReducer(raw, { type: "filters", key: filterKey });
  if (state !== raw) dispatch({ type: "filters", key: filterKey });
  const toggleMode = useCallback(() => dispatch({ type: "toggle-mode" }), []);
  const toggle = useCallback((id: string) => dispatch({ type: "toggle", id }), []);
  const selectAll = useCallback(
    (ids: readonly string[]) => dispatch({ type: "select-all", ids }),
    [],
  );
  const clear = useCallback(() => dispatch({ type: "clear" }), []);
  return useMemo(
    () => ({
      on: state.on,
      ids: state.ids,
      cleared: state.cleared,
      has: (id: string) => state.ids.has(id),
      toggleMode,
      toggle,
      selectAll,
      clear,
    }),
    [state, toggleMode, toggle, selectAll, clear],
  );
}
