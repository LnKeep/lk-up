// «Check due» on a phone (contracts §171): which moments a machine's check is asked at, what is due
// now, and **Washdown done**. The reading is the pure `checkDue` of `@lkup/schema` run over the
// replica — the machine's check and its moments, the site's shifts and zone, the machine's stops, its
// live washdown comments and live checks (retracted by either sign, as «Last» reads them) — and ticks
// with the clock; nothing is stored, nothing waits for the check. The scan landing's tile, the line
// among the machine's facts and the washdown button all ask here. No React in the pure part.

import { useLingui } from "@lingui/react/macro";
import {
  type Actor,
  addCheckCounts,
  type CheckCounts,
  type CheckDue,
  type CheckMoment,
  type CheckShift,
  type CheckWhen,
  canWrite,
  checkCounts,
  checkDue,
  checkMoments,
  isShiftDays,
  isShiftTime,
} from "@lkup/schema";
import type { AppendRow, EditableState, EntityState, Payload } from "@lkup/sync";
import { useCallback, useMemo, useRef, useState } from "react";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useRecord, useReplica } from "../sync/replica.ts";
import { useSiteZone } from "./budgets.ts";
import { type DowntimeEvent, downtimeFromFields, eventsOf } from "./downtime.ts";
import { useNow } from "./downtime-hooks.ts";
import {
  isRetractedCheck,
  liveChecks,
  liveChecksOf,
  type MachineCheckProcedure,
  machineCheckOf,
  machineWashdownOf,
  mayRunCheck,
  retractedCheckIds,
} from "./inspections.ts";
import { usePersonNames } from "./work-orders.tsx";

/** Whether the check's moments include a washdown — what shows **Washdown done** (contracts §171.4). */
export function asksWashdown(when: CheckWhen | null): boolean {
  return when?.moments.includes("washdown_done") === true;
}

/**
 * The live washdown comments on the machines `matches` selects (contracts §171.3): comments of kind
 * `washdown` on an asset, neither a retract row nor retracted — by `retracted_by` or by a retract row
 * naming them (the same two signs as a check, `retractedCheckIds`). Oldest first.
 */
export function liveWashdowns(
  states: readonly EntityState[],
  matches: (assetId: string) => boolean,
): AppendRow[] {
  const retracted = retractedCheckIds(states);
  const out: AppendRow[] = [];
  for (const s of states) {
    if (s.cls !== "row") continue;
    const f = s.fields;
    if (f.kind !== "washdown" || f.retracts != null || f.entity !== "asset") continue;
    if (typeof f.entity_id !== "string" || !matches(f.entity_id)) continue;
    if (isRetractedCheck(s, retracted)) continue;
    if (typeof f.at === "number" && Number.isFinite(f.at)) out.push(s);
  }
  return out.sort(
    (a, b) => Number(a.fields.at) - Number(b.fields.at) || a.entity_id.localeCompare(b.entity_id),
  );
}

/** The `at` of every live washdown comment on one machine, oldest first. */
export function washdownTimes(states: readonly EntityState[], assetId: string): number[] {
  return liveWashdowns(states, (id) => id === assetId).map((row) => Number(row.fields.at));
}

/** The live shifts of a site as the reader takes them (a malformed one is left out). */
export function checkShiftsOf(shifts: readonly EditableState[], siteId: string): CheckShift[] {
  const out: CheckShift[] = [];
  for (const s of shifts) {
    const f = s.fields;
    if (f.deleted_at != null || f.site_id !== siteId) continue;
    if (!isShiftTime(f.starts) || !isShiftTime(f.ends) || !isShiftDays(f.days)) continue;
    out.push({ starts: f.starts, ends: f.ends, days: f.days });
  }
  return out;
}

/** What the scan, the facts and the washdown button need of one machine. */
export interface MachineDue {
  /** The machine's check, or null (none, unflagged, inactive, nothing to answer). */
  check: MachineCheckProcedure | null;
  /** Whether the machine's check asks after a washdown — what shows **Washdown done**. */
  asksWashdown: boolean;
  /** What is due now, or null. */
  due: CheckDue | null;
}

export interface MachineDueInput {
  /** The machine's record (its status and check). */
  asset: EntityState | undefined;
  assetId: string;
  siteId: string;
  zone: string;
  procedures: readonly EditableState[];
  shifts: readonly EditableState[];
  stops: readonly DowntimeEvent[];
  /** The replica's `comment` and `inspection` states. */
  comments: readonly EntityState[];
  inspections: readonly EntityState[];
  now: number;
}

/** The machine's check due, from the replica's rows (contracts §171.3). Pure. */
export function machineDue(input: MachineDueInput): MachineDue {
  const check = machineCheckOf(input.asset, input.siteId, input.procedures);
  const when = check?.when ?? null;
  if (check === null || when === null) return { check, asksWashdown: false, due: null };
  const due = checkDue({
    when,
    now: input.now,
    zone: input.zone,
    shifts: checkShiftsOf(input.shifts, input.siteId),
    stops: eventsOf(input.stops, input.assetId).map((e) => ({
      started_at: e.started_at,
      ended_at: e.ended_at,
    })),
    washdowns: washdownTimes(input.comments, input.assetId),
    checks: liveChecksOf(input.inspections, input.assetId).map((row) =>
      typeof row.fields.at === "number" ? row.fields.at : 0,
    ),
    status: fieldString(input.asset, "status"),
  });
  return { check, asksWashdown: asksWashdown(when), due };
}

export interface SiteCheckCountsInput {
  /** The live machines of the replica (the manager's sites). */
  assets: readonly EditableState[];
  procedures: readonly EditableState[];
  shifts: readonly EditableState[];
  /** Every stop the replica holds. */
  stops: readonly DowntimeEvent[];
  /** The replica's whole comment table (the washdowns are read from it). */
  comments: readonly EntityState[];
  /** The replica's whole inspection table (retract rows included). */
  inspections: readonly EntityState[];
  now: number;
  /** A site's IANA zone. */
  zoneOf(siteId: string): string;
  /** Whether a moment of a machine of this site is in the period counted (its day, a window). */
  within(at: number, siteId: string): boolean;
}

/**
 * The checks asked, done in time and missed over every machine whose check asks at a moment
 * (contracts §171.3, 171.5): the reader's `checkMoments` run per machine over the replica's rows and
 * `checkCounts` over the moments of the period. The rows are grouped once, so a plant of 60 machines
 * costs one pass over the comments and the checks, not sixty. Pure.
 */
export function siteCheckCounts(input: SiteCheckCountsInput): CheckCounts {
  const washdowns = new Map<string, number[]>();
  for (const row of liveWashdowns(input.comments, () => true)) {
    const id = String(row.fields.entity_id);
    washdowns.set(id, [...(washdowns.get(id) ?? []), Number(row.fields.at)]);
  }
  const checks = new Map<string, number[]>();
  for (const row of liveChecks(input.inspections)) {
    const id = row.fields.asset_id;
    if (typeof id !== "string") continue;
    checks.set(id, [
      ...(checks.get(id) ?? []),
      typeof row.fields.at === "number" ? row.fields.at : 0,
    ]);
  }
  const stops = new Map<string, { started_at: number; ended_at: number | null }[]>();
  for (const e of input.stops) {
    if (e.deleted) continue;
    stops.set(e.asset_id, [
      ...(stops.get(e.asset_id) ?? []),
      { started_at: e.started_at, ended_at: e.ended_at },
    ]);
  }
  const shiftsOf = new Map<string, CheckShift[]>();
  let total: CheckCounts = { asked: 0, onTime: 0, missed: 0 };
  for (const asset of input.assets) {
    const siteId = fieldString(asset, "site_id");
    if (siteId === null || asset.fields.deleted_at != null) continue;
    const when = machineCheckOf(asset, siteId, input.procedures)?.when ?? null;
    if (when === null) continue;
    let shifts = shiftsOf.get(siteId);
    if (shifts === undefined) {
      shifts = checkShiftsOf(input.shifts, siteId);
      shiftsOf.set(siteId, shifts);
    }
    const doneAt = checks.get(asset.entity_id) ?? [];
    const moments = checkMoments({
      when,
      now: input.now,
      zone: input.zoneOf(siteId),
      shifts,
      stops: stops.get(asset.entity_id) ?? [],
      washdowns: washdowns.get(asset.entity_id) ?? [],
      checks: doneAt,
      status: fieldString(asset, "status"),
    });
    total = addCheckCounts(
      total,
      checkCounts(moments, doneAt, input.now, (at) => input.within(at, siteId)),
    );
  }
  return total;
}

/**
 * The machine's check due from the replica (offline too). The clock is read when the rows change and
 * every 30 seconds (`useNow` re-renders), never held from the mount: a washdown pressed or a stop ended
 * a moment ago must be «now» at once — the line appears with the press, not at the next tick.
 */
export function useCheckDue(asset: { id: string; site_id: string }): MachineDue {
  const record = useRecord("asset", asset.id);
  const procedures = useLive("procedure");
  const shifts = useLive("shift");
  const events = useReplica("downtime_event");
  const comments = useReplica("comment");
  const inspections = useReplica("inspection");
  const zone = useSiteZone(asset.site_id);
  const tick = useNow();
  const stops = useMemo(
    () =>
      events.flatMap((s) =>
        s.cls === "editable" ? [downtimeFromFields(s.entity_id, s.fields)] : [],
      ),
    [events],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` only re-reads the clock
  return useMemo(
    () =>
      machineDue({
        asset: record,
        assetId: asset.id,
        siteId: asset.site_id,
        zone,
        procedures,
        shifts,
        stops,
        comments,
        inspections,
        now: Date.now(),
      }),
    [record, asset.id, asset.site_id, zone, procedures, shifts, stops, comments, inspections, tick],
  );
}

/** The four moments in the reader's words, for «Check due: after washdown» and the editor's list. */
export function useMomentWords(): Record<CheckMoment, string> {
  const { t } = useLingui();
  return useMemo(
    () => ({
      shift_start: t`shift start`,
      shift_end: t`shift end`,
      washdown_done: t`after washdown`,
      after_stop: t`after a stop`,
    }),
    [t],
  );
}

/** «after washdown, shift start»: the due kinds, oldest first, as the line says them. */
export function dueKindsText(due: CheckDue, words: Record<CheckMoment, string>): string {
  return due.kinds.map((k) => words[k]).join(", ");
}

/**
 * Whether this person may record a washdown on the machine (contracts §171.4): the matrix lets them
 * append a `washdown` comment there — every role of the site but a viewer — and the machine's check
 * asks after a washdown. The button asks the same predicate the server does.
 */
export function mayWashdown(
  actor: Actor | null,
  personId: string | null,
  asset: EditableState | undefined,
): boolean {
  if (actor === null || personId === null || asset === undefined) return false;
  return canWrite(
    actor,
    "comment",
    "append",
    {
      entity: "asset",
      entity_id: asset.entity_id,
      body: "Washdown done",
      kind: "washdown",
      by: personId,
    },
    undefined,
    { parent: () => ({ id: asset.entity_id, ...asset.fields }) },
  ).ok;
}

/** The state of one **Washdown done** button: whether to show it, the press and what came of it. */
export interface Washdown {
  /**
   * Show the tile: the machine's check asks after a washdown **or** the machine has a washdown
   * checklist (contracts §172.3), and the matrix lets this person write the washdown (and the run).
   */
  may: boolean;
  /**
   * The machine's washdown checklist, when it has one: the tile then opens it
   * (`/inspections/new?asset=<id>&kind=washdown`) instead of writing at once.
   */
  list: { id: string; title: string } | null;
  busy: boolean;
  /** The washdown was recorded on this visit («Washdown recorded»). */
  saved: boolean;
  error: string | null;
  press(): Promise<void>;
}

/**
 * **Washdown done** (contracts §171.4); `asked`: the machine's check asks after a washdown
 * (`MachineDue.asksWashdown`). Without a washdown checklist: one `comment` append `{ entity: "asset",
 * entity_id, body: «Washdown done», kind: "washdown", by_name }`, queued offline like any write. No
 * confirm and no Undo: a mistaken press asks one check. A second tap before the first settled is the
 * same press. **With a checklist** (contracts §172.3) the tile is a link to the list's screen and
 * `press` is not used — that screen writes the run and the comment together.
 */
export function useWashdown(asset: { id: string }, asked: boolean): Washdown {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const record = useRecord("asset", asset.id);
  const procedures = useLive("procedure");
  const names = usePersonNames();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pressing = useRef(false);
  const siteId = fieldString(record, "site_id") ?? "";
  const washdownList = useMemo(
    () => machineWashdownOf(record, siteId, procedures),
    [record, siteId, procedures],
  );
  const list = useMemo(
    () => (washdownList ? { id: washdownList.id, title: washdownList.title } : null),
    [washdownList],
  );
  const may =
    (asked || list !== null) &&
    mayWashdown(actor, sync.personId, record) &&
    (list === null || mayRunCheck(actor, siteId, sync.personId));
  const words = t`Washdown done`;
  const press = useCallback(async (): Promise<void> => {
    if (pressing.current) return;
    pressing.current = true;
    setBusy(true);
    setError(null);
    try {
      // The words are written once, in this person's language; `by_name` is the snapshot a colleague
      // reads (an operator holds no colleague's person row, contracts §68.2).
      const payload: Payload = {
        entity: "asset",
        entity_id: asset.id,
        body: words,
        kind: "washdown",
      };
      const mine = sync.personId ? names.get(sync.personId) : undefined;
      if (mine) payload.by_name = mine.slice(0, 200);
      await sync.write({ entity: "comment", kind: "append", payload });
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      pressing.current = false;
      setBusy(false);
    }
  }, [asset.id, names, sync, words]);
  return { may, list, busy, saved, error, press };
}
