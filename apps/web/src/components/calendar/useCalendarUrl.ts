// The calendar's state in the URL (contracts §63.1, §63.5): the work order list's filters, sort
// and search (its spec, so its saved views apply as they are — contracts §56, decision 6) and the
// calendar's own keys (view, day, site, planned). Like `useListQuery`, a change replaces the
// history entry, and what was just asked for shows until the router applies it.

import { useCallback, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import {
  type CalParams,
  joinSearch,
  parseCalParams,
  serializeCalParams,
} from "../../lib/calendar.ts";
import {
  type ListQuery,
  normalizeQuery,
  parseListQuery,
  serializeListQuery,
} from "../../lib/list-query.ts";
import { WO_LIST_SPEC } from "../../lib/lists/work-orders.tsx";

export interface CalendarUrl {
  query: ListQuery;
  cal: CalParams;
  setQuery(next: ListQuery): void;
  setCal(patch: Partial<CalParams>): void;
}

export function useCalendarUrl(): CalendarUrl {
  const location = useLocation();
  const navigate = useNavigate();
  const fromUrl = useMemo(
    () => ({
      query: parseListQuery(location.search, WO_LIST_SPEC),
      cal: parseCalParams(location.search),
    }),
    [location.search],
  );
  const [pending, setPending] = useState<{
    from: string;
    query: ListQuery;
    cal: CalParams;
  } | null>(null);
  const current = pending !== null && pending.from === location.search ? pending : fromUrl;

  const go = useCallback(
    (query: ListQuery, cal: CalParams) => {
      const normalized = normalizeQuery(query, WO_LIST_SPEC);
      const search = joinSearch(
        serializeListQuery(normalized, WO_LIST_SPEC),
        serializeCalParams(cal),
      );
      setPending({ from: location.search, query: normalized, cal });
      navigate(
        { pathname: location.pathname, search: search ? `?${search}` : "" },
        { replace: true, flushSync: true },
      );
    },
    [navigate, location.pathname, location.search],
  );

  const setQuery = useCallback((next: ListQuery) => go(next, current.cal), [go, current.cal]);
  const setCal = useCallback(
    (patch: Partial<CalParams>) => go(current.query, { ...current.cal, ...patch }),
    [go, current.query, current.cal],
  );
  return { query: current.query, cal: current.cal, setQuery, setCal };
}
