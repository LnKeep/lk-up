// Time & cost of a work order (contracts §40) as pure functions over the replica's states: the
// helpers of a work order, its labour entries and additional costs (newest last, retracted ones
// marked, the cancelling retract rows left out), the parts lines of contracts §36 read off the
// movements, the totals (`workOrderTotals` of @lkup/schema, shared with the export), the matrix
// repeated in the UI (who edits helpers, who logs time for whom, who adds a cost, who retracts),
// and the payloads the forms write — an entry copies the person's `hourly_rate` from the replica
// as `rate_at`, the day is the start of the chosen date in the site's zone.

import {
  type Actor,
  type CostLine,
  canWrite,
  instantOf,
  isHelper,
  isPartsUse,
  LABOR_MINUTES_MAX,
  type LaborLine,
  type PartsLine,
  pmZone,
  type ReadContext,
  type Row,
  roleAt,
  roleAtLeast,
  type WorkOrderTotals,
  workOrderTotals,
} from "@lkup/schema";
import type { EditableState, EntityState, Payload } from "@lkup/sync";

export interface LaborEntry extends LaborLine {
  id: string;
  work_order_id: string;
  person_id: string;
  /** The start of the day worked, unix ms. */
  worked_on: number;
  note: string | null;
  by: string | null;
  at: number;
  /** Cancelled by a retract: shown struck through, counted for nothing. */
  retracted: boolean;
}

export interface AdditionalCost extends CostLine {
  id: string;
  work_order_id: string;
  label: string;
  note: string | null;
  /** Contracts §122.2: the cost's own GL code, set at the append; null = the work order's. */
  gl_code_id: string | null;
  by: string | null;
  at: number;
  retracted: boolean;
}

/** One movement of the work order (contracts §36): what it took or gave back and at what cost. */
export interface PartsUse extends PartsLine {
  id: string;
  part_id: string;
  at: number;
}

function str(fields: Readonly<Record<string, unknown>>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" && v !== "" ? v : null;
}

function num(fields: Readonly<Record<string, unknown>>, key: string): number | null {
  const v = fields[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** The helper ids of a work order state, in the order they were named; none when unset. */
export function helpersOf(wo: Pick<EditableState, "fields"> | undefined): string[] {
  const ids = wo?.fields.helper_ids;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/**
 * A row that is a fact of its own: a retract row (`retracts` set) is the cancellation of another
 * and is never listed — for money a retract removes, it does not correct (unlike a reading).
 */
function ownRow(row: EntityState): row is Extract<EntityState, { cls: "row" }> {
  return row.cls === "row" && !row.fields.retracts;
}

function byTime(a: { at: number; id: string }, b: { at: number; id: string }): number {
  return a.at - b.at || a.id.localeCompare(b.id);
}

/** The labour entries of one work order, oldest first, retracted ones included and marked. */
export function laborEntriesOf(rows: Iterable<EntityState>, workOrderId: string): LaborEntry[] {
  const out: LaborEntry[] = [];
  for (const row of rows) {
    if (!ownRow(row)) continue;
    const f = row.fields;
    if (f.work_order_id !== workOrderId) continue;
    const minutes = num(f, "minutes");
    const person = str(f, "person_id");
    if (minutes === null || !person) continue;
    const at = num(f, "at") ?? 0;
    out.push({
      id: row.entity_id,
      work_order_id: workOrderId,
      person_id: person,
      minutes,
      rate_at: num(f, "rate_at"),
      worked_on: num(f, "worked_on") ?? at,
      note: str(f, "note"),
      by: str(f, "by"),
      at,
      retracted: row.retracted_by !== null,
    });
  }
  return out.sort(byTime);
}

/** The additional costs of one work order, oldest first, retracted ones included and marked. */
export function costsOf(rows: Iterable<EntityState>, workOrderId: string): AdditionalCost[] {
  const out: AdditionalCost[] = [];
  for (const row of rows) {
    if (!ownRow(row)) continue;
    const f = row.fields;
    if (f.work_order_id !== workOrderId) continue;
    const amount = num(f, "amount");
    if (amount === null) continue;
    out.push({
      id: row.entity_id,
      work_order_id: workOrderId,
      amount,
      label: str(f, "label") ?? "",
      note: str(f, "note"),
      gl_code_id: str(f, "gl_code_id"),
      by: str(f, "by"),
      at: num(f, "at") ?? 0,
      retracted: row.retracted_by !== null,
    });
  }
  return out.sort(byTime);
}

/**
 * The live consumption and return movements of one work order (contracts §36): what the parts
 * cost. Empty until track CN's movements exist — the section then shows no parts line.
 */
export function partsUsesOf(rows: Iterable<EntityState>, workOrderId: string): PartsUse[] {
  const out: PartsUse[] = [];
  for (const row of rows) {
    if (row.cls !== "row" || row.retracted_by !== null) continue;
    const f = row.fields;
    if (f.work_order_id !== workOrderId || !isPartsUse(f.reason)) continue;
    const delta = num(f, "delta");
    if (delta === null) continue;
    out.push({
      id: row.entity_id,
      part_id: str(f, "part_id") ?? "",
      delta,
      reason: String(f.reason),
      unit_cost_at: num(f, "unit_cost_at"),
      at: num(f, "at") ?? 0,
    });
  }
  return out.sort(byTime);
}

/** The totals over the live rows (retracted entries and costs left out). */
export function totalsOf(
  labor: readonly LaborEntry[],
  parts: readonly PartsUse[],
  costs: readonly AdditionalCost[],
): WorkOrderTotals {
  return workOrderTotals(
    labor.filter((l) => !l.retracted),
    parts,
    costs.filter((c) => !c.retracted),
  );
}

// ----- the matrix, repeated in the UI -----

/** The actor's role at the work order's site reaches `minimum` (contracts §68.2). */
function atLeast(actor: Actor, wo: EditableState, minimum: "technician" | "manager"): boolean {
  return roleAtLeast(roleAt(actor, wo.fields.site_id), minimum);
}

/** An operator at the work order's site (contracts §68.2): no labour, no costs. */
function operatorHere(actor: Actor, wo: EditableState): boolean {
  return roleAt(actor, wo.fields.site_id) === "operator";
}

/** The work order as the matrix's parent resolver hands it out. */
function parentOf(wo: EditableState): ReadContext {
  return {
    parent: (entity, id) =>
      entity === "work_order" && id === wo.entity_id ? rowOf(wo) : undefined,
  };
}

function rowOf(wo: EditableState): Row {
  return { id: wo.entity_id, ...wo.fields };
}

/** Whether the person is the assignee or a helper of the work order. */
export function worksOn(wo: Pick<EditableState, "fields">, personId: string | null): boolean {
  if (!personId) return false;
  return wo.fields.assignee_id === personId || isHelper(wo.fields, personId);
}

/**
 * Who edits the helpers (contracts §40): the assignee and managers and up — and only when the
 * matrix lets them change `helper_ids` (an operator assignee may not).
 */
export function mayEditHelpers(actor: Actor | null, wo: EditableState): boolean {
  if (!actor) return false;
  if (wo.fields.assignee_id !== actor.person_id && !atLeast(actor, wo, "manager")) return false;
  return canWrite(actor, "work_order", "update", rowOf(wo), { helper_ids: [] }).ok;
}

/** Whether the actor may log `personId`'s time on the work order (`labor_entry` append). */
export function mayLogTime(actor: Actor | null, wo: EditableState, personId: string): boolean {
  if (!actor || operatorHere(actor, wo)) return false;
  const site_id = str(wo.fields, "site_id") ?? "";
  const row = { site_id, work_order_id: wo.entity_id, person_id: personId };
  return canWrite(actor, "labor_entry", "append", row, undefined, parentOf(wo)).ok;
}

/** Whether the actor may add a cost on the work order (`additional_cost` append). */
export function mayAddCost(actor: Actor | null, wo: EditableState): boolean {
  if (!actor || operatorHere(actor, wo)) return false;
  const site_id = str(wo.fields, "site_id") ?? "";
  const row = { site_id, work_order_id: wo.entity_id };
  return canWrite(actor, "additional_cost", "append", row, undefined, parentOf(wo)).ok;
}

/** Whether the actor may retract an entry or a cost of the work order (managers and up). */
export function mayRetractCost(actor: Actor | null, wo: EditableState): boolean {
  if (!actor) return false;
  const site_id = str(wo.fields, "site_id") ?? "";
  const row = { site_id, work_order_id: wo.entity_id, person_id: actor.person_id };
  return canWrite(actor, "labor_entry", "retract", row, row, parentOf(wo)).ok;
}

/**
 * Whose time the form offers (contracts §40): a manager anyone with a membership on the site;
 * below that the assignee, the helpers and oneself — whoever the matrix lets the actor log for.
 */
export function peopleForTime(
  actor: Actor | null,
  wo: EditableState,
  members: readonly string[],
): string[] {
  if (!actor) return [];
  const candidates = atLeast(actor, wo, "manager")
    ? [...members]
    : [actor.person_id, str(wo.fields, "assignee_id") ?? "", ...helpersOf(wo)];
  const seen = new Set<string>();
  return candidates.filter((id) => {
    if (id === "" || seen.has(id)) return false;
    seen.add(id);
    return mayLogTime(actor, wo, id);
  });
}

// ----- forms -----

export interface LaborFormValues {
  person_id: string;
  /**
   * Whole hours and minutes as typed, each from the phone's number pad (it has no colon, phone
   * test 0.13.0): empty is 0, minutes 0–59, at least a minute and at most `LABOR_MINUTES_MAX` in
   * all. Stored as the total minutes, as before.
   */
  hours: string;
  minutes: string;
  /** `YYYY-MM-DD`. */
  worked_on: string;
  note: string;
}

export interface CostFormValues {
  label: string;
  /** As typed; a decimal comma is accepted. */
  amount: string;
  note: string;
  /** Contracts §122.2: a GL code id for this cost alone; `""` or absent = the work order's. */
  gl_code_id?: string;
}

export type LaborFormProblem =
  | "person_required"
  | "hours_invalid"
  | "minutes_invalid"
  | "duration_zero"
  | "duration_too_long"
  | "day_invalid";
export type CostFormProblem = "label_required" | "label_too_long" | "amount_invalid";

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The start of the calendar day `YYYY-MM-DD` in the zone (what `worked_on` holds); null when malformed. */
export function dayStartMs(date: string, timeZone: string): number | null {
  const m = DATE.exec(date.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null;
  return instantOf({ y, mo, d, h: 0, mi: 0, s: 0, ms: 0 }, pmZone(timeZone));
}

/** `YYYY-MM-DD` of the instant in the zone (the form's default: today). */
export function dayInZone(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: pmZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(ms);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "01";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

const WHOLE = /^\d{1,4}$/;

/** A field of the pair as typed: empty is 0, else a whole number; null when it is not one. */
function wholeOf(text: string): number | null {
  const s = text.trim();
  if (s === "") return 0;
  return WHOLE.test(s) ? Number(s) : null;
}

/** What is wrong with the hours and minutes, or the total minutes they make. */
export function durationOf(
  hours: string,
  minutes: string,
): { minutes: number } | { problem: LaborFormProblem } {
  const h = wholeOf(hours);
  if (h === null || h > LABOR_MINUTES_MAX / 60) return { problem: "hours_invalid" };
  const m = wholeOf(minutes);
  if (m === null || m > 59) return { problem: "minutes_invalid" };
  const total = h * 60 + m;
  if (total < 1) return { problem: "duration_zero" };
  if (total > LABOR_MINUTES_MAX) return { problem: "duration_too_long" };
  return { minutes: total };
}

export function checkLaborForm(values: LaborFormValues, timeZone: string): LaborFormProblem | null {
  if (values.person_id === "") return "person_required";
  const duration = durationOf(values.hours, values.minutes);
  if ("problem" in duration) return duration.problem;
  if (dayStartMs(values.worked_on, timeZone) === null) return "day_invalid";
  return null;
}

/** An amount as typed: `12.50`, `12,50`, `1 250`; null when it is not a number ≥ 0. */
export function parseAmount(text: string): number | null {
  const s = text.trim().replace(/\s/g, "").replace(",", ".");
  if (s === "" || !/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
}

export function checkCostForm(values: CostFormValues): CostFormProblem | null {
  const label = values.label.trim();
  if (label === "") return "label_required";
  if (label.length > 80) return "label_too_long";
  if (parseAmount(values.amount) === null) return "amount_invalid";
  return null;
}

/**
 * The `labor_entry` append: the rate is the person's `hourly_rate` in the replica now (null when
 * they have none), the day the start of the chosen date in the site's zone. Only what was typed
 * travels (no note = no key).
 */
export function laborPayload(
  values: LaborFormValues,
  wo: EditableState,
  person: EditableState | undefined,
  timeZone: string,
): Payload {
  const duration = durationOf(values.hours, values.minutes);
  const day = dayStartMs(values.worked_on, timeZone);
  if ("problem" in duration || day === null) throw new Error("labor form not checked");
  const minutes = duration.minutes;
  const rate = person?.fields.hourly_rate;
  const payload: Payload = {
    site_id: str(wo.fields, "site_id") ?? "",
    work_order_id: wo.entity_id,
    person_id: values.person_id,
    minutes,
    rate_at: typeof rate === "number" && Number.isFinite(rate) ? rate : null,
    worked_on: day,
  };
  const note = values.note.trim();
  if (note !== "") payload.note = note;
  return payload;
}

/** The `additional_cost` append; only what was typed travels. */
export function costPayload(values: CostFormValues, wo: EditableState): Payload {
  const amount = parseAmount(values.amount);
  if (amount === null) throw new Error("cost form not checked");
  const payload: Payload = {
    site_id: str(wo.fields, "site_id") ?? "",
    work_order_id: wo.entity_id,
    amount,
    label: values.label.trim(),
  };
  const note = values.note.trim();
  if (note !== "") payload.note = note;
  if (values.gl_code_id) payload.gl_code_id = values.gl_code_id;
  return payload;
}

/** The retract of an entry: its copy plus `retracts` (the repo's shape; here a cancellation). */
export function laborRetractPayload(entry: LaborEntry, siteId: string): Payload {
  const payload: Payload = {
    site_id: siteId,
    work_order_id: entry.work_order_id,
    person_id: entry.person_id,
    minutes: entry.minutes,
    rate_at: entry.rate_at,
    worked_on: entry.worked_on,
    retracts: entry.id,
  };
  if (entry.note) payload.note = entry.note;
  return payload;
}

export function costRetractPayload(cost: AdditionalCost, siteId: string): Payload {
  const payload: Payload = {
    site_id: siteId,
    work_order_id: cost.work_order_id,
    amount: cost.amount,
    label: cost.label,
    retracts: cost.id,
  };
  if (cost.note) payload.note = cost.note;
  return payload;
}

/** The `work_order` patch that sets the helpers: null clears the list; the assignee is never in it. */
export function helpersPatch(ids: readonly string[], assigneeId: string | null): Payload {
  const clean = [...new Set(ids)].filter((id) => id !== "" && id !== assigneeId);
  return { helper_ids: clean.length === 0 ? null : clean };
}

/** Money in the org's currency for the reader's locale; the code and the number when `Intl` balks. */
export function formatMoney(amount: number, currency: string, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
}
