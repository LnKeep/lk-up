// Configurable hold reasons (contracts §78.5) as the web reads them: the defs of the replica
// (deleted ones too — a work order keeps naming one), the ones a work order of a site may pick
// (its site's and the org-wide ones, live), where a person may add one, the label check before the
// authority's `hold_reason_label_taken`, and the words of a work order's hold — the def's label
// when it is held with `other` and names one, else the built-in reason's words.

import { type Actor, canWrite, HOLD_REASON_LABEL_MAX, type HoldReason } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useReplica } from "../sync/replica.ts";

export interface HoldReasonDefRow {
  id: string;
  /** Null = the whole organization. */
  site_id: string | null;
  label: string;
  deleted: boolean;
}

export interface HoldReasonDefs {
  all: HoldReasonDefRow[];
  live: HoldReasonDefRow[];
  byId: ReadonlyMap<string, HoldReasonDefRow>;
}

export function toHoldReasonDefRow(s: EditableState): HoldReasonDefRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id"),
    label: fieldString(s, "label") ?? "",
    deleted: s.fields.deleted_at != null,
  };
}

/** The defs of `states`, by label. */
export function holdReasonDefsOf(states: readonly EditableState[]): HoldReasonDefs {
  const all = states
    .map(toHoldReasonDefRow)
    .sort((a, b) => a.label.localeCompare(b.label) || (a.id < b.id ? -1 : 1));
  return {
    all,
    live: all.filter((d) => !d.deleted),
    byId: new Map(all.map((d) => [d.id, d])),
  };
}

export function useHoldReasonDefs(): HoldReasonDefs {
  const states = useReplica("hold_reason_def");
  return useMemo(
    () => holdReasonDefsOf(states.filter((s): s is EditableState => s.cls === "editable")),
    [states],
  );
}

/** The live defs a work order of `siteId` may pick: the site's first, then the org-wide ones. */
export function holdReasonsInScope(
  defs: readonly HoldReasonDefRow[],
  siteId: string | null,
): HoldReasonDefRow[] {
  const site = defs.filter((d) => !d.deleted && d.site_id !== null && d.site_id === siteId);
  const org = defs.filter((d) => !d.deleted && d.site_id === null);
  return [...site, ...org];
}

/** The scopes where this person may add a hold reason: null (org-wide) and site ids. */
export function holdReasonScopes(actor: Actor | null): Array<string | null> {
  if (!actor) return [];
  const scopes: Array<string | null> = [];
  if (canWrite(actor, "hold_reason_def", "create", { site_id: null }).ok) scopes.push(null);
  for (const site of actor.site_ids) {
    if (canWrite(actor, "hold_reason_def", "create", { site_id: site }).ok) scopes.push(site);
  }
  return scopes;
}

/** May this person rename or delete that hold reason? */
export function mayEditHoldReason(actor: Actor | null, def: HoldReasonDefRow): boolean {
  return (
    actor !== null &&
    canWrite(
      actor,
      "hold_reason_def",
      "update",
      { id: def.id, site_id: def.site_id },
      { label: def.label },
    ).ok
  );
}

export type HoldLabelProblem = "empty" | "too_long" | "taken";

/** The label check before the authority's `hold_reason_label_taken`; null when it may be used. */
export function holdLabelProblem(
  label: string,
  defs: readonly HoldReasonDefRow[],
  siteId: string | null,
  self: string | null,
): HoldLabelProblem | null {
  const trimmed = label.trim();
  if (trimmed === "") return "empty";
  if (trimmed.length > HOLD_REASON_LABEL_MAX) return "too_long";
  const key = trimmed.toLowerCase();
  const clash = defs.some(
    (d) =>
      !d.deleted && d.id !== self && d.site_id === siteId && d.label.trim().toLowerCase() === key,
  );
  return clash ? "taken" : null;
}

/** The select value of a def in the Hold dialog (a built-in reason is its own code). */
export const DEF_PREFIX = "def:";

/**
 * The words of a work order's hold: the def's label when it is held with `other` and names one this
 * device holds (`removed` marks a deleted one), else the built-in reason's words; null without a
 * hold.
 */
export function holdReasonText(
  fields: Readonly<Record<string, unknown>>,
  defs: HoldReasonDefs,
  builtIn: Readonly<Record<HoldReason, string>>,
  removed: (label: string) => string,
): string | null {
  if (fields.status !== "on_hold") return null;
  const reason = fields.hold_reason;
  if (typeof reason !== "string" || !(reason in builtIn)) return null;
  const defId = fields.hold_reason_def_id;
  if (reason === "other" && typeof defId === "string") {
    const def = defs.byId.get(defId);
    if (def && def.label !== "") return def.deleted ? removed(def.label) : def.label;
  }
  return builtIn[reason as HoldReason];
}

/**
 * The words of the reason a past hold was written with (contracts §112.4), read from its
 * `wo_status_transition` row: the def's label when the row is a move into `on_hold` with `other`
 * and names a def this device holds (`removed` marks a deleted one — the label of history), else the
 * built-in reason's words (a row of before migration 0056, a def this device does not hold, any
 * other reason); null when the row's reason is no hold reason (`approved`, a reopen's words, none).
 */
export function transitionHoldText(
  fields: Readonly<Record<string, unknown>>,
  defs: HoldReasonDefs,
  builtIn: Readonly<Record<HoldReason, string>>,
  removed: (label: string) => string,
): string | null {
  const reason = fields.reason;
  if (typeof reason !== "string" || !(reason in builtIn)) return null;
  const defId = fields.reason_def_id;
  if (fields.to_status === "on_hold" && reason === "other" && typeof defId === "string") {
    const def = defs.byId.get(defId);
    if (def && def.label !== "") return def.deleted ? removed(def.label) : def.label;
  }
  return builtIn[reason as HoldReason];
}
