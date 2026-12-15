// The list state in the URL and the "Show more" window (contracts §56).

import { useCallback, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import {
  type ListQuery,
  normalizeQuery,
  parseListQuery,
  type QuerySpec,
  serializeListQuery,
} from "../../lib/list-query.ts";

/** How many rows a list renders at first and adds per "Show more". */
export const PAGE_SIZE = 100;

export interface UrlListQuery {
  /** What the URL says, normalized against the spec (or what was just asked of it). */
  query: ListQuery;
  /** Writes a query into the URL, replacing the entry: Back leaves the list, not a filter. */
  setQuery(next: ListQuery): void;
}

export function useListQuery(spec: QuerySpec): UrlListQuery {
  const location = useLocation();
  const navigate = useNavigate();
  const fromUrl = useMemo(() => parseListQuery(location.search, spec), [location.search, spec]);
  // The router applies a navigation a moment after the event; until the URL changes, the query
  // just asked for is the one shown, so a box, a select or the search box it controls shows its
  // new value at once (a controlled input would otherwise snap back and a fast typist lose
  // letters).
  const [pending, setPending] = useState<{ from: string; query: ListQuery } | null>(null);
  const query = pending !== null && pending.from === location.search ? pending.query : fromUrl;
  const setQuery = useCallback(
    (next: ListQuery) => {
      const normalized = normalizeQuery(next, spec);
      const search = serializeListQuery(normalized, spec);
      setPending({ from: location.search, query: normalized });
      navigate(
        { pathname: location.pathname, search: search ? `?${search}` : "" },
        { replace: true, flushSync: true },
      );
    },
    [navigate, location.pathname, location.search, spec],
  );
  return { query, setQuery };
}

export interface Paged<T> {
  shown: readonly T[];
  /** Rows not rendered yet. */
  remaining: number;
  more(): void;
}

const PAGED_KEY = "lkup.paged.";

/** The window a list had when its history entry was left (contracts §182.1); none = the first page. */
function storedLimit(entryKey: string, resetKey: string): number | null {
  try {
    const raw = globalThis.sessionStorage?.getItem(PAGED_KEY + entryKey);
    if (raw === null || raw === undefined) return null;
    const stored = JSON.parse(raw) as { k?: unknown; l?: unknown };
    return stored.k === resetKey && typeof stored.l === "number" && stored.l > PAGE_SIZE
      ? stored.l
      : null;
  } catch {
    return null;
  }
}

function storeLimit(entryKey: string, resetKey: string, limit: number): void {
  try {
    globalThis.sessionStorage?.setItem(
      PAGED_KEY + entryKey,
      JSON.stringify({ k: resetKey, l: limit }),
    );
  } catch {
    // Storage can be blocked; Back then opens the first page, as before.
  }
}

/**
 * The first `PAGE_SIZE` rows, and a hundred more per `more()`; back to the first hundred whenever
 * `resetKey` (the serialized query) changes. The window is kept in sessionStorage under the history
 * entry (`lkup.paged.<location.key>`, contracts §182.1): Back to a list finds the rows it had
 * scrolled past, and a new entry (a filter replaces the URL) starts at the first page.
 */
export function usePaged<T>(rows: readonly T[], resetKey: string): Paged<T> {
  const entryKey = useLocation().key;
  const [state, setState] = useState(() => ({
    key: resetKey,
    limit: storedLimit(entryKey, resetKey) ?? PAGE_SIZE,
  }));
  const limit = state.key === resetKey ? state.limit : PAGE_SIZE;
  const shown = useMemo(() => rows.slice(0, limit), [rows, limit]);
  return {
    shown,
    remaining: Math.max(0, rows.length - limit),
    more: () => {
      const next = limit + PAGE_SIZE;
      storeLimit(entryKey, resetKey, next);
      setState({ key: resetKey, limit: next });
    },
  };
}
