// The floor-only remarks as numbers, and the remarks that come back (contracts §169.2, §169.4). A
// manager's replica holds no floor-only remark (§165.2), so the managers and administrators ask
// `GET /api/floor-remarks` for the counts — the site's day and, per machine, the repeat window — and
// get numbers only. The repeat rule itself is `remarkRepeats` in `@lkup/schema`; this file feeds it
// from the replica and adds the server's hidden number. Offline, or while no answer has come, the
// figures are unknown: the Home line is absent and the repeats count what the device holds.

import {
  type Actor,
  type ReliabilityAsset,
  type RemarkRepeat,
  type RepeatRemark,
  type RepeatWorkOrder,
  remarkRepeats,
  roleAt,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { useEffect, useMemo, useState } from "react";
import { fieldString, useActor, useLive } from "../sync/replica.ts";
import {
  isFloorOnlyState,
  isRemarkState,
  mayMakeWorkOrder,
  workOrderFromRemarkPath,
} from "./remarks.ts";
import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";

/** One site's figures, as `GET /api/floor-remarks` answers them: numbers, nothing else. */
export interface FloorRemarkSite {
  site_id: string;
  date: string;
  /** Floor-only remarks sent on the site's date. */
  today: number;
  /** Per machine: floor-only remarks in the repeat window after its last real work order. */
  machines: Record<string, number>;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

/** How often the figures are asked again while a screen is open. */
export const FLOOR_REMARKS_REFRESH_MS = 60_000;

/** The figures, or null when the server cannot say (offline, refused, an older server). */
export async function fetchFloorRemarks(
  fetchFn: FetchLike = defaultFetch,
): Promise<FloorRemarkSite[] | null> {
  try {
    const res = await fetchFn(apiUrl("/api/floor-remarks"), {
      headers: { accept: "application/json", ...authHeaders() },
      cache: "no-store",
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { sites?: unknown };
    if (!Array.isArray(body.sites)) return null;
    const sites: FloorRemarkSite[] = [];
    for (const raw of body.sites as Array<Partial<FloorRemarkSite> | null>) {
      if (!raw || typeof raw.site_id !== "string") continue;
      const machines: Record<string, number> = {};
      for (const [id, n] of Object.entries(raw.machines ?? {})) {
        if (typeof n === "number" && Number.isFinite(n) && n > 0) machines[id] = n;
      }
      sites.push({
        site_id: raw.site_id,
        date: typeof raw.date === "string" ? raw.date : "",
        today: typeof raw.today === "number" && Number.isFinite(raw.today) ? raw.today : 0,
        machines,
      });
    }
    return sites;
  } catch {
    return null;
  }
}

/** The sites where the person leads (manager or administrator): the ones that ask the server. */
export function leadSitesOf(actor: Actor | null): Set<string> {
  const out = new Set<string>();
  if (!actor) return out;
  for (const site of actor.site_ids) {
    const role = roleAt(actor, site);
    if (role === "manager" || role === "admin") out.add(site);
  }
  return out;
}

/**
 * The floor-only figures of the person's lead sites, asked on mount and every minute while the
 * screen is open; null while unknown. Nothing is asked of a person who leads no site.
 */
export function useFloorRemarkFigures(fetchFn: FetchLike = defaultFetch): FloorRemarkSite[] | null {
  const actor = useActor();
  const leads = leadSitesOf(actor).size > 0;
  const [figures, setFigures] = useState<FloorRemarkSite[] | null>(null);
  useEffect(() => {
    if (!leads) {
      setFigures(null);
      return;
    }
    let live = true;
    const ask = () => {
      void fetchFloorRemarks(fetchFn).then((got) => {
        if (live) setFigures(got);
      });
    };
    ask();
    const timer = setInterval(ask, FLOOR_REMARKS_REFRESH_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [leads, fetchFn]);
  return figures;
}

/** The floor-only remarks the server counted per machine, as the repeat rule's `hidden`. */
export function hiddenByMachine(figures: readonly FloorRemarkSite[] | null): Map<string, number> {
  const out = new Map<string, number>();
  for (const site of figures ?? []) {
    for (const [machine, n] of Object.entries(site.machines)) {
      out.set(machine, (out.get(machine) ?? 0) + n);
    }
  }
  return out;
}

function numberOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The remarks of the replica as the rule reads them; floor-only ones of `skipSites` are left out. */
export function repeatRemarksOf(
  requests: readonly EditableState[],
  skipSites: ReadonlySet<string> = new Set(),
): RepeatRemark[] {
  const out: RepeatRemark[] = [];
  for (const r of requests) {
    if (r.fields.deleted_at != null || !isRemarkState(r)) continue;
    if (isFloorOnlyState(r) && skipSites.has(fieldString(r, "site_id") ?? "")) continue;
    const created = numberOf(r.fields.created_at);
    if (created === null) continue;
    out.push({ id: r.entity_id, asset_id: fieldString(r, "asset_id"), created_at: created });
  }
  return out;
}

/** The replica's work orders and assets as the rule reads them. */
export function repeatContextOf(
  workOrders: readonly EditableState[],
  assets: readonly EditableState[],
): { workOrders: RepeatWorkOrder[]; assets: ReliabilityAsset[] } {
  return {
    workOrders: workOrders.map((w) => ({
      asset_id: fieldString(w, "asset_id"),
      type: fieldString(w, "type") ?? "corrective",
      quick_fix: w.fields.quick_fix === true || w.fields.quick_fix === 1,
      created_at: numberOf(w.fields.created_at),
      deleted: w.fields.deleted_at != null,
    })),
    assets: assets.map((a) => ({
      id: a.entity_id,
      kind: fieldString(a, "kind"),
      parent_id: fieldString(a, "parent_id"),
      deleted: a.fields.deleted_at != null,
    })),
  };
}

/**
 * The machines with three or more remarks in 14 days (contracts §169.4) for the person: what their
 * replica holds, and for a manager or administrator the floor-only number the server counted
 * (`figures`; their own floor-only rows are dropped first so none counts twice).
 */
export function useRemarkRepeats(
  figures: readonly FloorRemarkSite[] | null,
  now: number,
): RemarkRepeat[] {
  const actor = useActor();
  const requests = useLive("request");
  const workOrders = useLive("work_order");
  const assets = useLive("asset");
  return useMemo(() => {
    const leads = leadSitesOf(actor);
    const context = repeatContextOf(workOrders, assets);
    return remarkRepeats(
      repeatRemarksOf(requests, leads),
      context.workOrders,
      context.assets,
      now,
      hiddenByMachine(figures),
    );
  }, [actor, requests, workOrders, assets, figures, now]);
}

/**
 * Where «make a work order» goes for a machine the rule names (contracts §169.4): the form filled
 * from the newest remark when the person can read the latest one (`latest_id`, none hidden), the
 * remark is still new and the matrix lets them make a work order from it (§166.7); else the plain
 * form on the machine.
 */
export function repeatWorkOrderPath(
  repeat: RemarkRepeat,
  requests: readonly EditableState[],
  actor: Actor | null,
  machineLive: boolean,
): string {
  const remark =
    repeat.latest_id === null ? undefined : requests.find((r) => r.entity_id === repeat.latest_id);
  if (remark && mayMakeWorkOrder(actor, remark, machineLive)) {
    return workOrderFromRemarkPath(remark.entity_id);
  }
  return `/work-orders/new?asset=${encodeURIComponent(repeat.machine_id)}`;
}
