// Tools check-in / check-out in the app (plan 6.1 П3; contracts §106): the `tool` rows of the
// replica, every tool's state from its checkouts and check-ins (`toolStates` of @lkup/schema —
// the same rule the tests hold), who may check out and check in what (the matrix repeated, by the
// role at the tool's site), the writes of Check out and Check in, and the next PM due of a tool
// (calibration is a PM schedule on the tool's asset, §106.6). Everything reads the replica with
// the person's pending ops, so it works offline.

import {
  type Actor,
  canWrite,
  type ReadContext,
  type Row,
  type ToolCheckout,
  type ToolState,
  toolFactRows,
  toolStates,
} from "@lkup/schema";
import type { EditableState, LocalWrite } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useLive, useReplica } from "../sync/replica.ts";

export interface ToolRow {
  /** The `tool` row's id. */
  id: string;
  site_id: string;
  asset_id: string;
  /** The default loan in hours; null = no due-back by default. */
  loan_hours: number | null;
}

export function toToolRow(s: EditableState): ToolRow | null {
  const site = fieldString(s, "site_id");
  const asset = fieldString(s, "asset_id");
  if (!site || !asset) return null;
  const loan = s.fields.loan_hours;
  return {
    id: s.entity_id,
    site_id: site,
    asset_id: asset,
    loan_hours: typeof loan === "number" ? loan : null,
  };
}

export interface ToolData {
  /** Live tools, one per asset (the first by id if an offline race made two). */
  tools: ToolRow[];
  byAsset: ReadonlyMap<string, ToolRow>;
}

/** The live `tool` rows of the replica. */
export function useTools(): ToolData {
  const rows = useLive("tool");
  return useMemo(() => {
    const byAsset = new Map<string, ToolRow>();
    for (const s of [...rows].sort((a, b) => (a.entity_id < b.entity_id ? -1 : 1))) {
      const row = toToolRow(s);
      if (row && !byAsset.has(row.asset_id)) byAsset.set(row.asset_id, row);
    }
    return { tools: [...byAsset.values()], byAsset };
  }, [rows]);
}

/**
 * Every tool's state at `now` by asset id: the live tools, and any asset a checkout names (a tool
 * row deleted after its checkouts still shows its history).
 */
export function useToolStates(now: number): ReadonlyMap<string, ToolState> {
  const checkouts = useReplica("tool_checkout");
  const checkins = useReplica("tool_checkin");
  const { tools } = useTools();
  return useMemo(
    () =>
      toolStates(
        toolFactRows(checkouts),
        toolFactRows(checkins),
        now,
        tools.map((t) => t.asset_id),
      ),
    [checkouts, checkins, tools, now],
  );
}

/** A checkout as the matrix reads it (the parent of a check-in). */
function checkoutRow(c: ToolCheckout): Row {
  return {
    id: c.id,
    site_id: c.site_id,
    asset_id: c.asset_id,
    person_id: c.person_id,
    by: c.by,
  };
}

/** Whether `actor` may check the tool of `siteId` out to `personId` (contracts §106.3). */
export function mayCheckOut(actor: Actor | null, siteId: string, personId: string): boolean {
  return (
    actor !== null &&
    canWrite(actor, "tool_checkout", "append", { site_id: siteId, person_id: personId }).ok
  );
}

/** Whether `actor` may check in `checkout` (contracts §106.3: technicians and up, or its holder). */
export function mayCheckIn(actor: Actor | null, checkout: ToolCheckout): boolean {
  if (actor === null) return false;
  const parent = checkoutRow(checkout);
  const ctx: ReadContext = { parent: (_e, id) => (id === checkout.id ? parent : undefined) };
  return canWrite(
    actor,
    "tool_checkin",
    "append",
    {
      site_id: checkout.site_id,
      asset_id: checkout.asset_id,
      checkout_id: checkout.id,
      by: actor.person_id,
    },
    undefined,
    ctx,
  ).ok;
}

/** The open checkouts `actor` may close, first by op clock first. */
export function closableBy(actor: Actor | null, state: ToolState): ToolCheckout[] {
  return state.open.filter((c) => mayCheckIn(actor, c));
}

/** The check-ins that close `checkouts`, with an optional note. */
export function checkinWrites(
  checkouts: readonly ToolCheckout[],
  note?: string | null,
): LocalWrite[] {
  return checkouts.map((c) => ({
    entity: "tool_checkin",
    kind: "append",
    payload: {
      site_id: c.site_id,
      asset_id: c.asset_id,
      checkout_id: c.id,
      ...(note ? { note } : {}),
    },
  }));
}

export interface CheckoutInput {
  site_id: string;
  asset_id: string;
  person_id: string;
  work_order_id?: string | null;
  due_back_at?: number | null;
  note?: string | null;
}

/**
 * Check out (contracts §106.5): the check-ins of the open checkouts the person may close (a
 * hand-over), then the new checkout — one batch for `writeMany`. Only what is set is written.
 */
export function checkoutWrites(
  input: CheckoutInput,
  handOver: readonly ToolCheckout[],
): LocalWrite[] {
  const payload: Record<string, unknown> = {
    site_id: input.site_id,
    asset_id: input.asset_id,
    person_id: input.person_id,
  };
  if (input.work_order_id) payload.work_order_id = input.work_order_id;
  if (input.due_back_at != null) payload.due_back_at = input.due_back_at;
  if (input.note) payload.note = input.note;
  return [...checkinWrites(handOver), { entity: "tool_checkout", kind: "append", payload }];
}

/**
 * The next PM due of an asset (contracts §106.6): the earliest `next_due_at` of its active
 * schedules, null when it has none.
 */
export function nextPmDue(
  schedules: readonly EditableState[],
  assetId: string,
): { at: number; scheduleId: string } | null {
  let best: { at: number; scheduleId: string } | null = null;
  for (const s of schedules) {
    if (s.fields.asset_id !== assetId || s.fields.active === false) continue;
    const at = s.fields.next_due_at;
    if (typeof at !== "number") continue;
    if (best === null || at < best.at) best = { at, scheduleId: s.entity_id };
  }
  return best;
}
