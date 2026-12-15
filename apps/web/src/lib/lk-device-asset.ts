// What the machine's LineKeeper On device pushed last, on the machine's page (contracts §181). The
// server keeps the newest snapshot of each kind on the device's link and answers it from
// `GET /api/assets/:id/device`; the app never asks the device anything. The read is online only, for
// those who read like a technician at the machine's site (an operator's is a 403): offline, on an
// older server or on any refusal the page draws nothing and shows no error. §181.1 is the first
// part: the recovery readiness rows and the control cabinet, with the «In stock?» lookup that
// matches a module's catalog number to a part's manufacturer part number (§139.1's rule, and also
// without the Rockwell series letter). §181.2 is the second: the state of each mechanism the
// device's mechanics named (the machine map). §181.3 is the third: what the machine saw behind a
// stop — the finding the device had, kept once per stop — which the same route answers for the
// stops (or the work order) asked about. Pure functions, fetches and hooks; no React components.

import { useEffect, useState } from "react";
import { codeKey } from "./asset-qr.ts";
import { useOnline } from "./doc-open.ts";
import { compareParts, type PartRow } from "./parts.tsx";
import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";

/** What a device says of one thing it could save for a recovery. */
export const READINESS_STATUSES = ["saved", "stale", "missing", "unknown"] as const;
export type ReadinessStatus = (typeof READINESS_STATUSES)[number];

/** What a module of the control cabinet is, as the device words it. */
export const CABINET_ROLES = ["controller", "io", "drive", "comm", "other"] as const;
export type CabinetRole = (typeof CABINET_ROLES)[number];

export interface ReadinessRow {
  key: string;
  label: string;
  status: ReadinessStatus;
  /** When the thing was saved, the device's clock (epoch ms); absent when it has no date. */
  at?: number;
  /** The device's own words (English, data). */
  detail: string;
}

export interface CabinetModule {
  name: string;
  /** The catalog number, "" when the program does not name one. */
  catalog: string;
  revision?: string;
  slot?: string;
  role: CabinetRole;
}

export interface Cabinet {
  counts: Record<CabinetRole, number>;
  modules: CabinetModule[];
  /** Modules the device did not list. */
  more: number;
}

/** The newest readiness snapshot: `at` is when the device took it. */
export interface DeviceReadiness {
  at: number;
  rows: ReadinessRow[];
  cabinet?: Cabinet;
}

/** What the device says of one mechanism: nothing flagged, slower than before, or a finding. */
export const MAP_STATES = ["ok", "drift", "finding"] as const;
export type MapState = (typeof MAP_STATES)[number];

/** One mechanism of the machine map: the name a mechanic gave it on the device, free text. */
export interface MapGroup {
  group: string;
  state: MapState;
  signals: number;
  /** The most severe finding's code (the device's data); only with state `finding`. */
  finding_code?: string;
}

/** The newest machine map: `at` is when the device took it; `more` counts the groups not listed. */
export interface DeviceMap {
  at: number;
  groups: MapGroup[];
  more: number;
}

/** The event that wrote a stop's context: the stop's own `stopped`, a finding that opened, or a call for help. */
export const STOP_CONTEXT_KINDS = ["run_state", "finding_opened", "help_request"] as const;
export type StopContextKind = (typeof STOP_CONTEXT_KINDS)[number];

/** What the machine saw behind one stop (contracts §181.3): the device's finding, once per stop. */
export interface StopContext {
  kind: StopContextKind;
  /** When the event said it, the device's clock (epoch ms). */
  at: number;
  code: string;
  message: string;
  upstream?: string;
  downstream?: string;
  candidates: string[];
  check_first?: string;
  /** One line of the device's finding graph. */
  summary?: string;
  /** The name of the device that saw it (a revoked link's too). */
  device: string;
}

/** One drawing the device read its part numbers from. */
export interface DrawingDocument {
  key: string;
  title: string;
  revision?: string;
  date?: string;
}

/** Where on the drawing a number stands: a thing it is for, as printed. */
export interface DrawingRef {
  ref: string;
  /** The device's plain word for the thing («temperature controller»), data. */
  kind?: string;
}

export interface DrawingSheet {
  /** A `documents` key; absent with one document. */
  doc?: string;
  sheet: number;
}

/** A part number the drawing prints, once (contracts §189.1). */
export interface DrawingPart {
  /** As printed. */
  catalog: string;
  maker?: string;
  words?: string;
  for: DrawingRef[];
  more_for: number;
  sheets: DrawingSheet[];
  by: "person" | "text" | "ai";
  checked: boolean;
  uncertain: boolean;
}

/** The newest drawing-parts snapshot (contracts §189.2); `hidden` holds the asset's hidden `codeKey`s. */
export interface DrawingPartsSnapshot {
  at: number;
  /** `[]`: the machine keeps no drawing now. */
  documents: DrawingDocument[];
  parts: DrawingPart[];
  more: number;
  without_number: number;
  hidden: string[];
}

/** `GET /api/assets/:id/device`: the machine's live device, or null, and what it pushed last. */
export interface AssetDevice {
  device: { name: string; software: string | null; last_seen_at: number | null } | null;
  readiness: DeviceReadiness | null;
  /** Null until the device sends one (and from a server that predates §181.2). */
  map: DeviceMap | null;
  /** Null until the device sends one (and from a server that predates §189.2). */
  drawing_parts: DrawingPartsSnapshot | null;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function parseRow(value: unknown): ReadinessRow | null {
  if (!isRecord(value)) return null;
  const { key, label, status, at, detail } = value;
  if (typeof key !== "string" || typeof label !== "string") return null;
  if (!(READINESS_STATUSES as readonly unknown[]).includes(status)) return null;
  const row: ReadinessRow = {
    key,
    label,
    status: status as ReadinessStatus,
    detail: typeof detail === "string" ? detail : "",
  };
  if (typeof at === "number" && Number.isFinite(at)) row.at = at;
  return row;
}

function parseModule(value: unknown): CabinetModule | null {
  if (!isRecord(value)) return null;
  const { name, catalog, revision, slot, role } = value;
  if (typeof name !== "string") return null;
  const module: CabinetModule = {
    name,
    catalog: typeof catalog === "string" ? catalog : "",
    role: (CABINET_ROLES as readonly unknown[]).includes(role) ? (role as CabinetRole) : "other",
  };
  if (typeof revision === "string" && revision !== "") module.revision = revision;
  if (typeof slot === "string" && slot !== "") module.slot = slot;
  return module;
}

function parseCabinet(value: unknown): Cabinet | undefined {
  if (!isRecord(value) || !Array.isArray(value.modules)) return undefined;
  const counts = isRecord(value.counts) ? value.counts : {};
  return {
    counts: {
      controller: count(counts.controller),
      io: count(counts.io),
      drive: count(counts.drive),
      comm: count(counts.comm),
      other: count(counts.other),
    },
    modules: value.modules.flatMap((m) => parseModule(m) ?? []),
    more: count(value.more),
  };
}

function parseGroup(value: unknown): MapGroup | null {
  if (!isRecord(value)) return null;
  const { group, state, signals, finding_code } = value;
  if (typeof group !== "string" || group === "") return null;
  if (!(MAP_STATES as readonly unknown[]).includes(state)) return null;
  const out: MapGroup = { group, state: state as MapState, signals: count(signals) };
  if (typeof finding_code === "string" && finding_code !== "") out.finding_code = finding_code;
  return out;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function parseDrawingPart(value: unknown): DrawingPart | null {
  if (!isRecord(value)) return null;
  const catalog = text(value.catalog);
  if (!catalog) return null;
  const part: DrawingPart = {
    catalog,
    for: Array.isArray(value.for)
      ? value.for.flatMap((r): DrawingRef[] => {
          if (!isRecord(r)) return [];
          const ref = text(r.ref);
          if (!ref) return [];
          const kind = text(r.kind);
          return [kind ? { ref, kind } : { ref }];
        })
      : [],
    more_for: count(value.more_for),
    sheets: Array.isArray(value.sheets)
      ? value.sheets.flatMap((s): DrawingSheet[] => {
          if (!isRecord(s) || typeof s.sheet !== "number" || !Number.isFinite(s.sheet)) return [];
          const doc = text(s.doc);
          return [doc ? { doc, sheet: s.sheet } : { sheet: s.sheet }];
        })
      : [],
    by: value.by === "person" || value.by === "ai" ? value.by : "text",
    checked: value.checked === true,
    uncertain: value.uncertain === true,
  };
  const maker = text(value.maker);
  if (maker) part.maker = maker;
  const words = text(value.words);
  if (words) part.words = words;
  return part;
}

function parseDrawingDocument(value: unknown): DrawingDocument | null {
  if (!isRecord(value)) return null;
  const key = text(value.key);
  const title = text(value.title);
  if (!key || !title) return null;
  const doc: DrawingDocument = { key, title };
  const revision = text(value.revision);
  if (revision) doc.revision = revision;
  const date = text(value.date);
  if (date) doc.date = date;
  return doc;
}

function parseDrawingParts(value: unknown): DrawingPartsSnapshot | null {
  if (!isRecord(value) || typeof value.at !== "number" || !Array.isArray(value.parts)) return null;
  return {
    at: value.at,
    documents: Array.isArray(value.documents)
      ? value.documents.flatMap((d) => parseDrawingDocument(d) ?? [])
      : [],
    parts: value.parts.flatMap((p) => parseDrawingPart(p) ?? []),
    more: count(value.more),
    without_number: count(value.without_number),
    hidden: Array.isArray(value.hidden)
      ? value.hidden.filter((k): k is string => typeof k === "string")
      : [],
  };
}

/**
 * The answer as the page reads it, or null when it is not one (an older or a stranger server). A
 * row, module or group that is not one is left out; a readiness without rows is none, while a map
 * without groups is a map (the device has named no mechanism).
 */
export function parseAssetDevice(body: unknown): AssetDevice | null {
  if (!isRecord(body) || !("device" in body)) return null;
  const d = body.device;
  const device =
    isRecord(d) && typeof d.name === "string"
      ? {
          name: d.name,
          software: typeof d.software === "string" ? d.software : null,
          last_seen_at: typeof d.last_seen_at === "number" ? d.last_seen_at : null,
        }
      : null;
  const r = body.readiness;
  let readiness: DeviceReadiness | null = null;
  if (device && isRecord(r) && typeof r.at === "number" && Array.isArray(r.rows)) {
    const rows = r.rows.flatMap((row) => parseRow(row) ?? []);
    if (rows.length > 0) {
      readiness = { at: r.at, rows };
      const cabinet = parseCabinet(r.cabinet);
      if (cabinet) readiness.cabinet = cabinet;
    }
  }
  const m = body.map;
  let map: DeviceMap | null = null;
  if (device && isRecord(m) && typeof m.at === "number" && Array.isArray(m.groups)) {
    map = { at: m.at, groups: m.groups.flatMap((g) => parseGroup(g) ?? []), more: count(m.more) };
  }
  const drawing_parts = device ? parseDrawingParts(body.drawing_parts) : null;
  return { device, readiness, map, drawing_parts };
}

function parseStopContext(value: unknown): StopContext | null {
  if (!isRecord(value)) return null;
  const {
    kind,
    at,
    code,
    message,
    upstream,
    downstream,
    candidates,
    check_first,
    summary,
    device,
  } = value;
  if (!(STOP_CONTEXT_KINDS as readonly unknown[]).includes(kind)) return null;
  if (typeof at !== "number" || !Number.isFinite(at)) return null;
  if (typeof message !== "string" || message === "" || typeof device !== "string") return null;
  const out: StopContext = {
    kind: kind as StopContextKind,
    at,
    code: typeof code === "string" ? code : "",
    message,
    candidates: Array.isArray(candidates)
      ? candidates.filter((c): c is string => typeof c === "string" && c !== "")
      : [],
    device,
  };
  if (typeof upstream === "string" && upstream !== "") out.upstream = upstream;
  if (typeof downstream === "string" && downstream !== "") out.downstream = downstream;
  if (typeof check_first === "string" && check_first !== "") out.check_first = check_first;
  if (typeof summary === "string" && summary !== "") out.summary = summary;
  return out;
}

/**
 * The stops of an answer to `?stops=` / `?work_order=` (contracts §181.3), by stop id; a context
 * that is not one is left out, and an answer without `stops` (an older server) holds none.
 */
export function parseStopContexts(body: unknown): Record<string, StopContext> {
  if (!isRecord(body) || !isRecord(body.stops)) return {};
  const out: Record<string, StopContext> = {};
  for (const [id, value] of Object.entries(body.stops)) {
    const context = parseStopContext(value);
    if (context) out[id] = context;
  }
  return out;
}

/** `GET /api/assets/:id/device`; throws on any refusal (the caller draws nothing). */
export async function fetchAssetDevice(
  assetId: string,
  fetchFn: FetchLike = defaultFetch,
): Promise<AssetDevice> {
  const res = await fetchFn(apiUrl(`/api/assets/${encodeURIComponent(assetId)}/device`), {
    headers: { accept: "application/json", ...authHeaders() },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`${res.status}`);
  const parsed = parseAssetDevice(await res.json());
  if (!parsed) throw new Error("not an asset device answer");
  return parsed;
}

/**
 * The requests in flight, by machine: the readiness block and the machine map of one page both read
 * the same route, and ask it once between them.
 */
const inFlight = new Map<string, Promise<AssetDevice>>();

function fetchShared(assetId: string): Promise<AssetDevice> {
  let pending = inFlight.get(assetId);
  if (!pending) {
    pending = fetchAssetDevice(assetId).finally(() => inFlight.delete(assetId));
    inFlight.set(assetId, pending);
  }
  return pending;
}

/**
 * What the machine's device pushed last, read while the app is online. Null while it is read,
 * offline, when `enabled` is false (the person may not read it) and after any refusal or an answer
 * that is not the server's: the page then draws nothing and says nothing.
 */
export function useAssetDevice(assetId: string, enabled = true): AssetDevice | null {
  const online = useOnline();
  const [answer, setAnswer] = useState<{ assetId: string; value: AssetDevice } | null>(null);
  useEffect(() => {
    if (!enabled || !online) return;
    let live = true;
    fetchShared(assetId).then(
      (value) => {
        if (live) setAnswer({ assetId, value });
      },
      () => {
        if (live) setAnswer(null);
      },
    );
    return () => {
      live = false;
    };
  }, [assetId, enabled, online]);
  return enabled && online && answer?.assetId === assetId ? answer.value : null;
}

// ----- what the machine saw at a stop (contracts §181.3) -------------------------------------------

/** What to ask about: stops of the machine by id (at most 50), and/or a work order of it. */
export interface StopAsk {
  stops?: readonly string[];
  workOrder?: string | null;
}

/** The form of a record id; the server refuses anything else, so one odd id must not spoil the ask. */
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** The most stops one ask names (the server's limit). */
export const STOPS_ASKED_MAX = 50;
/**
 * A finding may open up to this long after its stop ends and still be kept for it (the server's
 * `LK_STOP_CONTEXT_GRACE_MS`); a page showing such a stop asks again every `STOP_CONTEXT_REFRESH_MS`.
 */
export const STOP_CONTEXT_GRACE_MS = 600_000;
export const STOP_CONTEXT_REFRESH_MS = 60_000;

/** `GET /api/assets/:id/device?stops=…&work_order=…`; throws on any refusal. */
export async function fetchStopContexts(
  assetId: string,
  ask: StopAsk,
  fetchFn: FetchLike = defaultFetch,
): Promise<Record<string, StopContext>> {
  const query = new URLSearchParams();
  const stops = (ask.stops ?? []).filter((id) => ULID.test(id)).slice(0, STOPS_ASKED_MAX);
  if (stops.length > 0) query.set("stops", stops.join(","));
  if (ask.workOrder && ULID.test(ask.workOrder)) query.set("work_order", ask.workOrder);
  if (query.size === 0) return {};
  const res = await fetchFn(
    apiUrl(`/api/assets/${encodeURIComponent(assetId)}/device?${query.toString()}`),
    { headers: { accept: "application/json", ...authHeaders() }, cache: "no-store" },
  );
  if (!res.ok) throw new Error(`${res.status}`);
  return parseStopContexts(await res.json());
}

const NO_CONTEXTS: Record<string, StopContext> = {};
const stopsInFlight = new Map<string, Promise<Record<string, StopContext>>>();

/** The same ask made twice at once (two blocks of a page) goes out once. */
function fetchStopContextsShared(
  assetId: string,
  stops: readonly string[],
  workOrder: string | null,
): Promise<Record<string, StopContext>> {
  const key = JSON.stringify([assetId, stops, workOrder]);
  let pending = stopsInFlight.get(key);
  if (!pending) {
    pending = fetchStopContexts(assetId, { stops, workOrder }).finally(() =>
      stopsInFlight.delete(key),
    );
    stopsInFlight.set(key, pending);
  }
  return pending;
}

/**
 * What the machine saw behind the asked stops (or behind the stops of a work order), by stop id,
 * read while the app is online. Empty while it is read, offline, when `enabled` is false (the
 * person may not read it) and after any refusal: the page then draws nothing and says nothing.
 * `refreshMs` asks again at that interval (a finding opens a minute or two after the stop it
 * explains, so a page left open on a fresh stop learns it).
 */
export function useStopContexts(
  assetId: string,
  ask: StopAsk,
  enabled = true,
  refreshMs?: number,
): Record<string, StopContext> {
  const online = useOnline();
  const stopsKey = (ask.stops ?? []).join(",");
  const workOrder = ask.workOrder ?? null;
  const key = `${assetId}|${stopsKey}|${workOrder ?? ""}`;
  const [answer, setAnswer] = useState<{ key: string; value: Record<string, StopContext> } | null>(
    null,
  );
  useEffect(() => {
    const stops = stopsKey === "" ? [] : stopsKey.split(",");
    if (!enabled || !online || (stops.length === 0 && workOrder === null)) return;
    let live = true;
    const load = (): void => {
      fetchStopContextsShared(assetId, stops, workOrder).then(
        (value) => {
          if (live) setAnswer({ key, value });
        },
        () => {
          if (live) setAnswer(null);
        },
      );
    };
    load();
    const timer = refreshMs ? setInterval(load, refreshMs) : undefined;
    return () => {
      live = false;
      if (timer !== undefined) clearInterval(timer);
    };
  }, [assetId, stopsKey, workOrder, key, enabled, online, refreshMs]);
  return enabled && online && answer?.key === key ? answer.value : NO_CONTEXTS;
}

// ----- the cabinet's «In stock?» lookup (contracts §181.1) -----------------------------------------

/** A trailing Rockwell series letter: `/C`, `/AB` (one or two letters). */
const SERIES_SUFFIX = /\/[A-Z]{1,2}$/;

/** A catalog or part number as §139.1 compares it (`codeKey`: trimmed, upper case), no series letter. */
export function withoutSeries(number: string): string {
  return codeKey(number).replace(SERIES_SUFFIX, "");
}

/**
 * The live part that stands for a module's catalog number on a machine of `siteId` (contracts
 * §181.1): among the unmerged parts of that site and the org-wide ones, those whose manufacturer part
 * number equals the catalog by §139.1's rule (`codeKey`: trimmed, any case), else those equal once a
 * trailing series letter (`/C`) is dropped on both sides (`1734-IB8/C` ↔ `1734-IB8`). The first by
 * `compareParts`, with how many others match. Null for an empty catalog and when nothing matches.
 */
export function partForCatalog(
  parts: readonly PartRow[],
  catalog: string,
  siteId: string,
): { part: PartRow; more: number } | null {
  const key = codeKey(catalog);
  if (key === "") return null;
  const here = parts.filter(
    (p) =>
      !p.merged_into_id &&
      p.manufacturer_part_no !== null &&
      (p.site_id === null || p.site_id === siteId),
  );
  let found = here.filter((p) => codeKey(p.manufacturer_part_no ?? "") === key);
  if (found.length === 0) {
    const bare = withoutSeries(catalog);
    if (bare === "") return null;
    found = here.filter((p) => withoutSeries(p.manufacturer_part_no ?? "") === bare);
  }
  const [first, ...rest] = [...found].sort(compareParts);
  return first ? { part: first, more: rest.length } : null;
}
