// Configurable downtime reasons (contracts §86, the §78.5 pattern) as the web reads them: the defs
// of the replica (deleted ones too — a stop keeps naming one), the ones a stop of a site may pick
// (its site's and the org-wide ones, live), where a person may add one, the label check before the
// authority's `downtime_reason_label_taken`, the stop dialog's choice as the fields it writes, the
// words of a stop's reason — the def's label when the stop is `other` and names one, else the
// built-in reason's words — and the planned defs the figures read as the built-in `planned`.

import {
  type Actor,
  canWrite,
  DOWNTIME_REASON_LABEL_MAX,
  type DowntimeReason,
  downtimeReasonOf,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useReplica } from "../sync/replica.ts";

export interface DowntimeReasonDefRow {
  id: string;
  /** Null = the whole organization. */
  site_id: string | null;
  label: string;
  /** Counts as planned downtime (availability and MTBF read it as the built-in `planned`). */
  planned: boolean;
  deleted: boolean;
}

export interface DowntimeReasonDefs {
  all: DowntimeReasonDefRow[];
  live: DowntimeReasonDefRow[];
  byId: ReadonlyMap<string, DowntimeReasonDefRow>;
}

export function toDowntimeReasonDefRow(s: EditableState): DowntimeReasonDefRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id"),
    label: fieldString(s, "label") ?? "",
    planned: s.fields.planned === true,
    deleted: s.fields.deleted_at != null,
  };
}

/** The defs of `states`, by label. */
export function downtimeReasonDefsOf(states: readonly EditableState[]): DowntimeReasonDefs {
  const all = states
    .map(toDowntimeReasonDefRow)
    .sort((a, b) => a.label.localeCompare(b.label) || (a.id < b.id ? -1 : 1));
  return {
    all,
    live: all.filter((d) => !d.deleted),
    byId: new Map(all.map((d) => [d.id, d])),
  };
}

export const NO_DOWNTIME_REASON_DEFS: DowntimeReasonDefs = downtimeReasonDefsOf([]);

export function useDowntimeReasonDefs(): DowntimeReasonDefs {
  const states = useReplica("downtime_reason_def");
  return useMemo(
    () => downtimeReasonDefsOf(states.filter((s): s is EditableState => s.cls === "editable")),
    [states],
  );
}

/** The live defs a stop of `siteId` may pick: the site's first, then the org-wide ones. */
export function downtimeReasonsInScope(
  defs: readonly DowntimeReasonDefRow[],
  siteId: string | null,
): DowntimeReasonDefRow[] {
  const site = defs.filter((d) => !d.deleted && d.site_id !== null && d.site_id === siteId);
  const org = defs.filter((d) => !d.deleted && d.site_id === null);
  return [...site, ...org];
}

/** The scopes where this person may add a downtime reason: null (org-wide) and site ids. */
export function downtimeReasonScopes(actor: Actor | null): Array<string | null> {
  if (!actor) return [];
  const scopes: Array<string | null> = [];
  if (canWrite(actor, "downtime_reason_def", "create", { site_id: null }).ok) scopes.push(null);
  for (const site of actor.site_ids) {
    if (canWrite(actor, "downtime_reason_def", "create", { site_id: site }).ok) scopes.push(site);
  }
  return scopes;
}

/** May this person rename, re-mark or delete that downtime reason? */
export function mayEditDowntimeReason(actor: Actor | null, def: DowntimeReasonDefRow): boolean {
  return (
    actor !== null &&
    canWrite(
      actor,
      "downtime_reason_def",
      "update",
      { id: def.id, site_id: def.site_id },
      { label: def.label },
    ).ok
  );
}

export type DowntimeLabelProblem = "empty" | "too_long" | "taken";

/** The label check before the authority's `downtime_reason_label_taken`; null when it may be used. */
export function downtimeLabelProblem(
  label: string,
  defs: readonly DowntimeReasonDefRow[],
  siteId: string | null,
  self: string | null,
): DowntimeLabelProblem | null {
  const trimmed = label.trim();
  if (trimmed === "") return "empty";
  if (trimmed.length > DOWNTIME_REASON_LABEL_MAX) return "too_long";
  const key = trimmed.toLowerCase();
  const clash = defs.some(
    (d) =>
      !d.deleted && d.id !== self && d.site_id === siteId && d.label.trim().toLowerCase() === key,
  );
  return clash ? "taken" : null;
}

/** The select value of a def in the stop dialog (a built-in reason is its own code). */
export const DOWNTIME_DEF_PREFIX = "def:";

/**
 * The fields a choice of the stop dialog writes: a built-in reason clears any def; a def is
 * `other` with its id (`downtime_reason_def_needs_other`). An unknown value reads as `unspecified`.
 */
export function reasonChoiceFields(choice: string): {
  reason: DowntimeReason;
  reason_def_id: string | null;
} {
  if (choice.startsWith(DOWNTIME_DEF_PREFIX) && choice.length > DOWNTIME_DEF_PREFIX.length) {
    return { reason: "other", reason_def_id: choice.slice(DOWNTIME_DEF_PREFIX.length) };
  }
  return { reason: downtimeReasonOf(choice), reason_def_id: null };
}

/**
 * The words of a stop's reason: the def's label when the stop is `other` and names one this device
 * holds (`removed` marks a deleted one), else the built-in reason's words.
 */
export function downtimeReasonText(
  event: { reason: DowntimeReason; reason_def_id: string | null },
  defs: DowntimeReasonDefs,
  builtIn: Readonly<Record<DowntimeReason, string>>,
  removed: (label: string) => string,
): string {
  if (event.reason === "other" && event.reason_def_id !== null) {
    const def = defs.byId.get(event.reason_def_id);
    if (def && def.label.trim() !== "") return def.deleted ? removed(def.label) : def.label;
  }
  return builtIn[event.reason];
}

/** The ids of the defs marked planned, deleted ones too (a stop of history keeps counting so). */
export function plannedDefIds(defs: DowntimeReasonDefs): Set<string> {
  return new Set(defs.all.filter((d) => d.planned).map((d) => d.id));
}
