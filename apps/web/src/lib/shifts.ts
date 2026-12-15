// Shifts in the app (plan 6.1 П2; contracts §88): the `shift` and `shift_assignment` rows of the
// replica (the read matrix decides which: everyone of a site reads its shifts, an operator only
// their own roster lines), the roster `capacityOn` reads (`@lkup/schema` `shifts.ts`), the name
// check the authority repeats (`shift_name_taken`: unique among the live shifts of a site, any
// case), and who may write a site's shifts (its managers).

import {
  type Actor,
  canWrite,
  isShiftTime,
  makeRoster,
  pmZone,
  type Roster,
  SHIFT_NAME_MAX,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useLive, useReplica } from "../sync/replica.ts";

export interface ShiftRow {
  id: string;
  site_id: string;
  name: string;
  starts: string;
  ends: string;
  /** ISO weekdays, in order. */
  days: number[];
  deleted: boolean;
}

export interface ShiftLineRow {
  id: string;
  site_id: string;
  person_id: string;
  shift_id: string;
  from_date: string;
  to_date: string | null;
  deleted: boolean;
}

export function toShiftRow(s: EditableState): ShiftRow {
  const days = s.fields.days;
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id") ?? "",
    name: fieldString(s, "name") ?? "",
    starts: fieldString(s, "starts") ?? "",
    ends: fieldString(s, "ends") ?? "",
    days: Array.isArray(days)
      ? days.filter((d): d is number => typeof d === "number").sort((a, b) => a - b)
      : [],
    deleted: s.fields.deleted_at != null,
  };
}

export function toShiftLineRow(s: EditableState): ShiftLineRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id") ?? "",
    person_id: fieldString(s, "person_id") ?? "",
    shift_id: fieldString(s, "shift_id") ?? "",
    from_date: fieldString(s, "from_date") ?? "",
    to_date: fieldString(s, "to_date"),
    deleted: s.fields.deleted_at != null,
  };
}

export interface ShiftData {
  /** Live shifts, by start time then name. */
  live: ShiftRow[];
  byId: ReadonlyMap<string, ShiftRow>;
  /** Live roster lines, by start date. */
  lines: ShiftLineRow[];
  /** The roster `capacityOn` reads. */
  roster: Roster;
}

function editable(states: readonly { cls: string }[]): EditableState[] {
  return states.filter((s): s is EditableState => s.cls === "editable");
}

/** The shifts, roster lines and roster of the replica, each site's zone from its record. */
export function useShifts(): ShiftData {
  const shifts = useReplica("shift");
  const lines = useReplica("shift_assignment");
  const sites = useLive("site");
  return useMemo(() => {
    const shiftStates = editable(shifts);
    const lineStates = editable(lines);
    const all = shiftStates.map(toShiftRow);
    const live = all
      .filter((s) => !s.deleted)
      .sort((a, b) => a.starts.localeCompare(b.starts) || a.name.localeCompare(b.name));
    const zones = new Map(sites.map((s) => [s.entity_id, pmZone(s.fields.timezone)]));
    const roster = makeRoster(
      shiftStates.map((s) => ({ id: s.entity_id, fields: s.fields })),
      lineStates.map((s) => ({ id: s.entity_id, fields: s.fields })),
      (siteId) => zones.get(siteId) ?? "UTC",
    );
    return {
      live,
      byId: new Map(all.map((s) => [s.id, s])),
      lines: lineStates
        .map(toShiftLineRow)
        .filter((l) => !l.deleted)
        .sort((a, b) => a.from_date.localeCompare(b.from_date) || a.id.localeCompare(b.id)),
      roster,
    };
  }, [shifts, lines, sites]);
}

/** How a name compares (the authority's `shiftNameKey`): trimmed, any case. */
export function shiftNameKey(name: string): string {
  return name.trim().toLowerCase();
}

export type ShiftNameProblem = "empty" | "too_long" | "taken";

/** The name check before the authority's `shift_name_taken`; null when the name may be used. */
export function shiftNameProblem(
  name: string,
  shifts: readonly ShiftRow[],
  siteId: string,
  self: string | null,
): ShiftNameProblem | null {
  const trimmed = name.trim();
  if (trimmed === "") return "empty";
  if (trimmed.length > SHIFT_NAME_MAX) return "too_long";
  const key = shiftNameKey(trimmed);
  const clash = shifts.some(
    (s) => !s.deleted && s.id !== self && s.site_id === siteId && shiftNameKey(s.name) === key,
  );
  return clash ? "taken" : null;
}

/** The sites where this person may keep shifts and a roster (a manager or an admin there). */
export function shiftSites(actor: Actor | null): string[] {
  if (!actor) return [];
  return actor.site_ids.filter((site) => canWrite(actor, "shift", "create", { site_id: site }).ok);
}

/** Whether a value is a time the shift form accepts (`HH:MM`). */
export function validShiftTime(value: string): boolean {
  return isShiftTime(value);
}

/** The live roster lines of one shift, by start date. */
export function linesOfShift(data: ShiftData, shiftId: string): ShiftLineRow[] {
  return data.lines.filter((l) => l.shift_id === shiftId);
}

/** Whether a line is in force on `date`, or starts later (not over yet). */
export function lineCurrent(line: ShiftLineRow, date: string): boolean {
  return line.to_date === null || line.to_date >= date;
}

export { SHIFT_NAME_MAX };
