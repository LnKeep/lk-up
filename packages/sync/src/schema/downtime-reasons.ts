// Configurable downtime reasons (contracts §86, the §78.5 pattern), checked on the authority only
// (plan 5.2), and the reader the web and the server share:
//   - `downtime_reason_label_taken`: a def's label is unique among the live defs of its scope (the
//     site, or the whole organization), in any case.
//   - `downtime_reason_def_needs_other` / `downtime_reason_out_of_scope`: an op that writes a
//     non-null `reason_def_id` lands on `reason = other` (a stop without a reason reads as
//     `unspecified`, `downtimeReasonOf`, contracts §144), and the def is the stop's site's or an
//     org-wide one. An op that does not write the column (an old phone changing the reason) is never judged by it —
//     the screens show a def only on a stop with `other`.

import { downtimeReasonOf } from "@lkup/schema";
import { entityFields } from "../op.ts";
import type { Invariant, StateLookup, StateScan } from "../policy.ts";

type Fields = Readonly<Record<string, unknown>>;

export const DOWNTIME_REASON_LABEL_TAKEN = "downtime_reason_label_taken";
export const DOWNTIME_REASON_DEF_NEEDS_OTHER = "downtime_reason_def_needs_other";
export const DOWNTIME_REASON_OUT_OF_SCOPE = "downtime_reason_out_of_scope";

/** How two downtime reason labels compare: trimmed, any case. */
export function downtimeReasonLabelKey(label: unknown): string | null {
  return typeof label === "string" && label.trim() !== "" ? label.trim().toLowerCase() : null;
}

/**
 * Whether a live downtime reason other than `exceptId` holds `label` in scope `siteId` (null = the
 * whole organization). A deleted one frees its label.
 */
export function downtimeReasonLabelTaken(
  scan: StateScan,
  label: unknown,
  siteId: string | null,
  exceptId: string,
): boolean {
  const key = downtimeReasonLabelKey(label);
  if (key === null) return false;
  for (const s of scan("downtime_reason_def")) {
    if (s.cls !== "editable" || s.entity_id === exceptId) continue;
    if (s.fields.deleted_at != null) continue;
    if ((s.fields.site_id ?? null) !== siteId) continue;
    if (downtimeReasonLabelKey(s.fields.label) === key) return true;
  }
  return false;
}

/** Contracts §86.1: one live label per scope (`downtime_reason_label_taken`). */
export const downtimeReasonLabelInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("label" in fields) && !("site_id" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const record = { ...now, ...fields };
  if (record.deleted_at != null) return null;
  const site = typeof record.site_id === "string" ? record.site_id : null;
  return downtimeReasonLabelTaken(scan, record.label, site, op.entity_id)
    ? DOWNTIME_REASON_LABEL_TAKEN
    : null;
};

/**
 * Contracts §86.1: an op that writes a non-null `reason_def_id` lands on `reason = other`
 * (`downtime_reason_def_needs_other`) and names a def of the stop's site or an org-wide one
 * (`downtime_reason_out_of_scope`). A def that is not in state is the FK invariant's; a def deleted
 * meanwhile is accepted (an offline phone chose it).
 */
export const downtimeReasonDefInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const patch = entityFields(op.payload);
  const defId = patch.reason_def_id;
  if (typeof defId !== "string") return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const merged: Fields = { ...now, ...patch };
  if (downtimeReasonOf(merged.reason) !== "other") return DOWNTIME_REASON_DEF_NEEDS_OTHER;
  const def = lookup("downtime_reason_def", defId);
  if (def?.cls !== "editable") return null;
  const site = def.fields.site_id ?? null;
  return site === null || site === merged.site_id ? null : DOWNTIME_REASON_OUT_OF_SCOPE;
};

/** A stop's configurable reason as the screens, the reports and the figures read it. */
export interface DowntimeReasonDefView {
  id: string;
  label: string;
  planned: boolean;
  deleted: boolean;
}

/**
 * The configurable reason a stop names (contracts §86): its def when the stop's reason is `other`
 * and the def is in state (deleted ones too — the label of history), else null (the built-in
 * reason's words; a missing label also reads as null).
 */
export function downtimeReasonDefOf(
  lookup: StateLookup,
  fields: Fields,
): DowntimeReasonDefView | null {
  if (fields.reason !== "other") return null;
  const id = fields.reason_def_id;
  if (typeof id !== "string") return null;
  const def = lookup("downtime_reason_def", id);
  if (def?.cls !== "editable") return null;
  const label = typeof def.fields.label === "string" ? def.fields.label.trim() : "";
  if (label === "") return null;
  return {
    id,
    label,
    planned: def.fields.planned === true,
    deleted: def.fields.deleted_at != null,
  };
}
