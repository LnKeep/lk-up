// The search index bound to the replica (contracts §42): one `SearchIndex` per provider, updated
// group by group whenever the replica's version changes (`useReplica`), so a record edited a
// moment ago is found at once — offline too. The replica already holds only what the person may
// read, so the index needs no matrix of its own. Contracts §72.5: while the replica holds no part
// yet (the first sync has not brought them) and the device is online, the server's parts search
// (`GET /api/parts/search`) supplements the Parts group — never offline, never instead of it.

import { useLingui } from "@lingui/react/macro";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSync } from "../sync/context.tsx";
import { useReplica } from "../sync/replica.ts";
import { useOnline } from "./doc-open.ts";
import { useModuleEnabled, usePartsEnabled } from "./modules.ts";
import {
  assetDocs,
  componentDocs,
  documentDocs,
  locationDocs,
  partDocs,
  requestDocs,
  SEARCH_GROUPS,
  type SearchGroup,
  type SearchHit,
  SearchIndex,
  type SearchLabels,
  workOrderDocs,
} from "./search.ts";
import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";

/**
 * The wording of the statuses the rows show, in the current language: the same message ids the
 * work-order, request and component screens use, memoised on the language so the index is not
 * rebuilt on every render.
 */
export function useSearchLabels(): SearchLabels {
  const { t } = useLingui();
  return useMemo(() => {
    const wo: Record<string, string> = {
      open: t`Open`,
      in_progress: t`In progress`,
      on_hold: t`On hold`,
      done: t`Done`,
      closed: t`Closed`,
    };
    const request: Record<string, string> = {
      new: t`New`,
      accepted: t`Accepted`,
      merged: t`Merged`,
      rejected: t`Rejected`,
    };
    const component: Record<string, string> = {
      installed: t`Installed`,
      removed: t({ message: "Removed", context: "component" }),
      spare: t`Spare`,
      at_repair: t`At repair`,
    };
    return {
      woStatus: (s) => wo[s] ?? s,
      requestStatus: (s) => request[s] ?? s,
      componentStatus: (s) => component[s] ?? s,
    };
  }, [t]);
}

/** The index over the replica's view, kept up to date incrementally. */
export function useSearchIndex(): SearchIndex {
  const labels = useSearchLabels();
  const index = useRef<SearchIndex | null>(null);
  if (index.current === null) index.current = new SearchIndex();
  const assets = useReplica("asset");
  const locations = useReplica("location");
  const workOrders = useReplica("work_order");
  const requests = useReplica("request");
  const parts = useReplica("part");
  const partsOn = usePartsEnabled();
  const components = useReplica("component_instance");
  const documents = useReplica("document");
  const documentsOn = useModuleEnabled("documents");
  const revisions = useReplica("document_revision");
  const current = index.current;
  useMemo(() => current.update("assets", assetDocs(assets)), [current, assets]);
  useMemo(() => current.update("locations", locationDocs(locations)), [current, locations]);
  useMemo(
    () => current.update("work_orders", workOrderDocs(workOrders, labels)),
    [current, workOrders, labels],
  );
  useMemo(
    () => current.update("requests", requestDocs(requests, labels)),
    [current, requests, labels],
  );
  // Contracts §45: no parts in the results while the module is off for the organization.
  useMemo(() => current.update("parts", partsOn ? partDocs(parts) : []), [current, parts, partsOn]);
  useMemo(
    () => current.update("components", componentDocs(components, labels)),
    [current, components, labels],
  );
  // Contracts §95.1: no documents in the results while the module is off.
  useMemo(
    () => current.update("documents", documentsOn ? documentDocs(documents, revisions) : []),
    [current, documents, revisions, documentsOn],
  );
  return current;
}

/** A part as `GET /api/parts/search` answers it (contracts §72.5). */
export interface ServerPartHit {
  id: string;
  site_id: string;
  code: string | null;
  name: string;
  manufacturer: string | null;
  manufacturer_part_no: string | null;
  bin: string | null;
  unit: string;
  match: "code" | "text";
}

/** The server's parts for a query, or [] on any failure (the device search stays the answer). */
export async function fetchServerParts(
  query: string,
  limit: number,
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
): Promise<ServerPartHit[]> {
  const q = new URLSearchParams({ q: query.trim(), limit: String(limit) });
  try {
    const res = await fetchFn(apiUrl(`/api/parts/search?${q}`), {
      headers: { accept: "application/json", ...authHeaders() },
      cache: "no-store",
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { results?: unknown };
    return Array.isArray(body.results) ? (body.results as ServerPartHit[]) : [];
  } catch {
    return [];
  }
}

/** A server hit as a row of the Parts group, below every hit of the device (rank −2). */
export function serverPartHit(p: ServerPartHit): SearchHit {
  const meta = [p.manufacturer_part_no, p.bin].filter(Boolean).join(" · ");
  return {
    doc: {
      group: "parts",
      id: p.id,
      href: `/parts/${p.id}`,
      lead: p.code,
      title: p.name,
      meta: meta || null,
      fields: [],
    },
    field: p.match === "code" ? "code" : "name",
    rank: -2,
  };
}

/** The device's hits with the server's parts added that the device does not have. */
export function withServerParts(
  hits: Map<SearchGroup, SearchHit[]>,
  server: readonly ServerPartHit[],
): Map<SearchGroup, SearchHit[]> {
  if (server.length === 0) return hits;
  const local = hits.get("parts") ?? [];
  const known = new Set(local.map((h) => h.doc.id));
  const extra = server.filter((p) => !known.has(p.id)).map(serverPartHit);
  if (extra.length === 0) return hits;
  const out = new Map<SearchGroup, SearchHit[]>();
  for (const group of SEARCH_GROUPS) {
    const list = group === "parts" ? [...local, ...extra] : hits.get(group);
    if (list && list.length > 0) out.set(group, list);
  }
  return out;
}

/** How many server parts the supplement asks for. */
const SERVER_PARTS_LIMIT = 20;

/** The hits of a query, grouped; recomputed when the query or the replica changes. */
export function useSearch(query: string): Map<SearchGroup, SearchHit[]> {
  const index = useSearchIndex();
  const { version } = useSync();
  const online = useOnline();
  const partsOn = usePartsEnabled();
  const parts = useReplica("part");
  // Contracts §72.5: only before the replica holds any part, only online.
  const ask = online && partsOn && parts.length === 0 && query.trim() !== "";
  const [server, setServer] = useState<{ query: string; hits: ServerPartHit[] } | null>(null);
  useEffect(() => {
    if (!ask) return;
    let live = true;
    void fetchServerParts(query, SERVER_PARTS_LIMIT).then((hits) => {
      if (live) setServer({ query, hits });
    });
    return () => {
      live = false;
    };
  }, [ask, query]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the index mutates in place; the replica's version says when to search again
  const local = useMemo(() => index.search(query), [index, query, version]);
  return useMemo(
    () => (ask && server?.query === query ? withServerParts(local, server.hits) : local),
    [ask, server, query, local],
  );
}
