// Reliability on the device (contracts §55, decision 6): the figures from the replica — they have
// priority — with the same pure functions as the server (`reliabilityReport` of @lkup/schema), the
// typed client of the server's online-only routes, and the check between the two: equal (the same
// failures and ended failures, downtime within a minute), or different with the reasons the device
// knows — its changes not sent yet, an open stop the server counted to its now, stops whose times
// differ from what the server saw.

import {
  type AssetReliability,
  byMachine,
  type ProblemCodeCount,
  type ReliabilityAsset,
  type ReliabilityFigures,
  type ReliabilityPeriod,
  type ReliabilityReport,
  type ReliabilityStop,
  type ReliabilityWorkOrder,
  reliabilityReason,
  reliabilityReport,
  type StopTimeField,
  sameFigures,
  type UnspecifiedStops,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { createContext, useContext } from "react";
import { SyncError } from "../sync/transport.ts";
import type { DowntimeEvent } from "./downtime.ts";
import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";

/** The asset card looks back this many days (contracts §55: "last 90 days"). */
export const ASSET_WINDOW_DAYS = 90;

/**
 * The stops as the figures read them. `plannedDefs`: the configurable downtime reasons marked
 * planned (contracts §86.2, `plannedDefIds`) — a stop naming one reads as the built-in `planned`
 * (`reliabilityReason`, the one place, as on the server).
 */
export function stopsOf(
  events: readonly DowntimeEvent[],
  plannedDefs: ReadonlySet<string> = new Set(),
): ReliabilityStop[] {
  return events.map((e) => ({
    id: e.id,
    asset_id: e.asset_id,
    started_at: e.started_at,
    ended_at: e.ended_at,
    reason: reliabilityReason(e.reason, {
      planned: e.reason_def_id !== null && plannedDefs.has(e.reason_def_id),
    }),
    deleted: e.deleted,
  }));
}

/** An asset's place in the tree for the totals by machine (`byMachine`). */
export function reliabilityAsset(s: EditableState): ReliabilityAsset {
  const f = s.fields;
  return {
    id: s.entity_id,
    kind: typeof f.kind === "string" ? f.kind : null,
    parent_id: typeof f.parent_id === "string" && f.parent_id !== "" ? f.parent_id : null,
    deleted: f.deleted_at != null,
  };
}

export function reliabilityWorkOrder(s: EditableState): ReliabilityWorkOrder {
  const f = s.fields;
  const text = (k: string): string | null =>
    typeof f[k] === "string" && f[k] !== "" ? (f[k] as string) : null;
  return {
    id: s.entity_id,
    asset_id: text("asset_id"),
    type: text("type") ?? "corrective",
    status: text("status") ?? "open",
    closed_at: typeof f.closed_at === "number" ? f.closed_at : null,
    problem_code_id: text("problem_code_id"),
    deleted: f.deleted_at != null,
  };
}

/** What a block covers: one asset, or the live assets of one site (null = every site). */
export interface ReliabilityScope {
  siteId: string | null;
  assetId: string | null;
}

/**
 * The device's figures for a scope, by machine (`byMachine`, the owner 2026-09-29): a site's totals
 * over its machines; a machine's card with its parts' stops; a part's card with its own.
 */
export function deviceReliability(
  events: readonly DowntimeEvent[],
  workOrders: readonly EditableState[],
  assets: readonly EditableState[],
  scope: ReliabilityScope,
  period: ReliabilityPeriod,
  now: number,
  plannedDefs: ReadonlySet<string> = new Set(),
): ReliabilityReport {
  const inSite = (siteId: unknown) => scope.siteId === null || siteId === scope.siteId;
  const scoped = byMachine(
    stopsOf(
      events.filter((e) => inSite(e.site_id)),
      plannedDefs,
    ),
    workOrders.filter((w) => inSite(w.fields.site_id)).map(reliabilityWorkOrder),
    assets.filter((a) => inSite(a.fields.site_id)).map(reliabilityAsset),
    scope.assetId,
  );
  return reliabilityReport(scoped.stops, scoped.workOrders, scoped.assetIds, period, now);
}

/**
 * The asset card's period: from the start of the day 90 days back to the start of tomorrow, on
 * the device's calendar — stable through the day, so the server is asked once per sync round; both
 * sides cut it at their own now.
 */
export function assetWindow(now: number): ReliabilityPeriod {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const start = today.getTime();
  const from = new Date(start);
  from.setDate(from.getDate() - ASSET_WINDOW_DAYS);
  const to = new Date(start);
  to.setDate(to.getDate() + 1);
  return { from: from.getTime(), to: to.getTime() };
}

// ----- the server's routes -----

export interface TimeConflict {
  event_id: string;
  asset_id: string;
  field: StopTimeField;
  device_at: number;
  server_at: number;
}

/** `GET /api/reliability` (contracts §55). */
export interface ServerReliability {
  computed_at: number;
  figures: ReliabilityFigures;
  assets: AssetReliability[];
  asset_count: number;
  top_problem_codes: ProblemCodeCount[];
  unspecified: UnspecifiedStops;
  time_conflicts: TimeConflict[];
  open_stops: Array<{ event_id: string; asset_id: string; started_at: number }>;
}

type FetchLike = typeof fetch;

/** Failures are `SyncError { status, code }`; a lost network rejects. */
export class ReliabilityApi {
  private readonly fetchFn: FetchLike;

  constructor(opts: { fetch?: FetchLike } = {}) {
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json", ...authHeaders() };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this.fetchFn(apiUrl(path), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
    if (!res.ok) {
      let code = `http_${res.status}`;
      try {
        const parsed = (await res.json()) as { error?: unknown };
        if (typeof parsed.error === "string") code = parsed.error;
      } catch {
        // no JSON body
      }
      throw new SyncError(res.status, code);
    }
    return (await res.json()) as T;
  }

  figures(scope: ReliabilityScope, period: ReliabilityPeriod): Promise<ServerReliability> {
    const q = new URLSearchParams({ from: String(period.from), to: String(period.to) });
    if (scope.siteId) q.set("site_id", scope.siteId);
    if (scope.assetId) q.set("asset_id", scope.assetId);
    return this.call("GET", `/api/reliability?${q}`);
  }

  resolve(eventId: string, field: StopTimeField, use: "device" | "server"): Promise<unknown> {
    return this.call("POST", `/api/reliability/stops/${encodeURIComponent(eventId)}/resolve`, {
      field,
      use,
    });
  }
}

export const ReliabilityApiContext = createContext<ReliabilityApi>(new ReliabilityApi());

export function useReliabilityApi(): ReliabilityApi {
  return useContext(ReliabilityApiContext);
}

// ----- the check -----

export interface CheckReasons {
  /** Changes on this device not sent yet. */
  pending: number;
  /** The server counted an open stop (that this device has ended) to this time. */
  open_to: number | null;
  /** Stops whose times differ from what the server saw. */
  conflicts: number;
}

export type Check =
  | { kind: "equal"; at: number }
  | { kind: "different"; at: number; reasons: CheckReasons };

/** The device's figures against the server's, with the reasons the device knows. */
export function checkAgainst(
  device: ReliabilityFigures,
  server: ServerReliability,
  pending: number,
  events: readonly DowntimeEvent[],
): Check {
  if (sameFigures(device, server.figures)) return { kind: "equal", at: server.computed_at };
  const endedHere = new Set(events.filter((e) => e.ended_at !== null).map((e) => e.id));
  const openElsewhere = server.open_stops.some((o) => endedHere.has(o.event_id));
  return {
    kind: "different",
    at: server.computed_at,
    reasons: {
      pending,
      open_to: openElsewhere ? server.computed_at : null,
      conflicts: new Set(server.time_conflicts.map((c) => c.event_id)).size,
    },
  };
}

// ----- wording -----

/** `12.5 h`, `3 h`, `240 h`: hours with one decimal under a hundred. */
export function formatHoursMs(ms: number, locale: string): string {
  const hours = ms / 3_600_000;
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: hours < 100 ? 1 : 0 }).format(hours)} h`;
}

/** `99.2 %`. */
export function formatAvailability(value: number, locale: string): string {
  return new Intl.NumberFormat(locale, {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(value);
}
