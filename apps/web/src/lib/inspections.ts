// The operator's check of a machine (contracts §170) as pure functions and two hooks: which check a
// machine has (the procedure its `check_procedure_id` names, when that is a live, active one with the
// manager's switch **Operator check** and at least one Yes / No or number item), who may run it (the
// matrix), the newest check of the machine and what «Last: 06:05 · Olga · 1 No» says of it. The tile
// of the scan landing, the machine page's button and the one-screen answer all ask here. No React
// in the pure part.

import {
  type Actor,
  type CheckWhen,
  canWrite,
  checkWhenOf,
  type InspectionKind,
  isRemark,
  isWashdownRun,
  procedureUsable,
} from "@lkup/schema";
import type { AppendRow, EditableState, EntityState } from "@lkup/sync";
import { hasCheckableItem, isMachineCheck, isWashdownList } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useActor, useLive, useRecord, useReplica } from "../sync/replica.ts";
import { type ChecklistView, checklistOf } from "./pm.ts";

/** What the machine's page says once a check is saved (router state): the number of No. */
export interface CheckSavedState {
  checkSaved?: { no: number };
}

/** What the machine's page says once a washdown run is saved (router state): the number of No (contracts §172.3). */
export interface WashdownSavedState {
  washdownSaved?: { no: number };
}

/**
 * The path of the one screen for a machine (`/inspections/new?asset=<id>`); with `washdown` it is the
 * machine's washdown checklist (`&kind=washdown`, contracts §172.3).
 */
export function inspectionNewPath(assetId: string, kind: InspectionKind = "check"): string {
  const path = `/inspections/new?asset=${encodeURIComponent(assetId)}`;
  return kind === "washdown" ? `${path}&kind=washdown` : path;
}

/** What a machine's check is, as the replica holds it. */
export interface MachineCheckProcedure {
  /** The procedure's id. */
  id: string;
  title: string;
  checklist: ChecklistView;
  /** When the check is asked besides by hand (contracts §171.2), or null. */
  when: CheckWhen | null;
}

/**
 * The machine's check (contracts §170.4): the procedure `asset.check_procedure_id` names, when it
 * is live and active, carries the switch **Operator check**, sits at the machine's site or is
 * org-wide, and has at least one Yes / No or number item. Anything else: no check (the entry
 * hides — an unmark, a deactivation or a delete later refuses nothing).
 */
export function machineCheckOf(
  asset: EntityState | undefined,
  siteId: string,
  procedures: readonly EditableState[],
): MachineCheckProcedure | null {
  const id = fieldString(asset, "check_procedure_id");
  if (!id) return null;
  const procedure = procedures.find((p) => p.entity_id === id);
  // One predicate for the phone and the server's digest (`isMachineCheck`, contracts §171.5).
  if (!procedure || !isMachineCheck(procedure.fields, siteId)) return null;
  const checklist = checklistOf(procedure.fields.checklist);
  if (!checklist || !hasCheckableItem(checklist.items)) return null;
  return {
    id,
    title: fieldString(procedure, "title") ?? "",
    checklist,
    when: checkWhenOf(procedure.fields.check_when),
  };
}

/**
 * The machine's washdown checklist (contracts §172.2): the procedure `asset.washdown_procedure_id`
 * names, when it is a usable list of the machine's site or org-wide (`isWashdownList`: live, active,
 * the switch **Operator check**, `check_kind = washdown`, a Yes / No or number item). Anything else:
 * no list (the entry hides). `when` is null: a list asks at no moment.
 */
export function machineWashdownOf(
  asset: EntityState | undefined,
  siteId: string,
  procedures: readonly EditableState[],
): MachineCheckProcedure | null {
  const id = fieldString(asset, "washdown_procedure_id");
  if (!id) return null;
  const procedure = procedures.find((p) => p.entity_id === id);
  if (!procedure || !isWashdownList(procedure.fields, siteId)) return null;
  const checklist = checklistOf(procedure.fields.checklist);
  if (!checklist || !hasCheckableItem(checklist.items)) return null;
  return { id, title: fieldString(procedure, "title") ?? "", checklist, when: null };
}

/** One procedure the machine form offers as the machine's operator check. */
export interface CheckProcedureOption {
  id: string;
  title: string;
  orgWide: boolean;
}

function procedureOptions(
  procedures: readonly EditableState[],
  siteId: string,
  washdown: boolean,
): CheckProcedureOption[] {
  return procedures
    .filter((p) => {
      if (!procedureUsable(p.fields) || p.fields.operator_check !== true) return false;
      if ((p.fields.check_kind === "washdown") !== washdown) return false;
      const site = p.fields.site_id ?? null;
      return site === null || site === siteId;
    })
    .map((p) => ({
      id: p.entity_id,
      title: fieldString(p, "title") ?? "",
      orgWide: p.fields.site_id == null,
    }))
    .sort((a, b) => a.title.localeCompare(b.title));
}

/**
 * The procedures a machine of `siteId` may name as its check (contracts §170.4): live and active,
 * switched to **Operator check**, of the site or org-wide, and not a washdown list (§172.2) — what
 * `check_procedure_out_of_scope` lets through (the authority also takes an inactive one; the form
 * does not offer it). By title.
 */
export function checkProcedureOptions(
  procedures: readonly EditableState[],
  siteId: string,
): CheckProcedureOption[] {
  return procedureOptions(procedures, siteId, false);
}

/**
 * The washdown lists a machine of `siteId` may name (contracts §172.2): live and active, with the
 * switch **Operator check** and `check_kind = washdown`, of the site or org-wide — what
 * `washdown_procedure_out_of_scope` lets through, active ones. By title.
 */
export function washdownProcedureOptions(
  procedures: readonly EditableState[],
  siteId: string,
): CheckProcedureOption[] {
  return procedureOptions(procedures, siteId, true);
}

/**
 * Whether this person may append a check of a machine of `siteId` as themselves (the matrix,
 * contracts §170.3: every role but a viewer; a custom role keeps what its base role has).
 */
export function mayRunCheck(actor: Actor | null, siteId: string | null, personId: string | null) {
  return (
    actor !== null &&
    siteId !== null &&
    personId !== null &&
    canWrite(actor, "inspection", "append", { site_id: siteId, by: personId }).ok
  );
}

/**
 * The checks a retract row names (`fields.retracts`). A retract row is a full copy of its target plus
 * that key (contracts §170.3). **Why not only `retracted_by`:** until 22.10
 * `PersistentClientNode.applyPull` wrote the retract row to the client database but not the target
 * whose `retracted_by` changed (contracts §3.1, found in I.7a), and a database written by such a build
 * still reads the target as live until its next bootstrap. The retract row itself is stored, so «live»
 * here asks both.
 */
export function retractedCheckIds(states: readonly EntityState[]): Set<string> {
  const ids = new Set<string>();
  for (const s of states) {
    if (s.cls !== "row") continue;
    const target = s.fields.retracts;
    if (typeof target === "string") ids.add(target);
  }
  return ids;
}

/** Whether a check row was taken back: the replica says so, or a retract row of it is there. */
export function isRetractedCheck(row: AppendRow, retracted: ReadonlySet<string>): boolean {
  return row.retracted_by !== null || retracted.has(row.entity_id);
}

/** Every live `inspection` row — a check or a washdown run — not retracted by either sign and no retract row. */
function liveInspectionRows(states: readonly EntityState[]): AppendRow[] {
  const retracted = retractedCheckIds(states);
  return states.filter(
    (s): s is AppendRow =>
      s.cls === "row" && s.fields.retracts == null && !isRetractedCheck(s, retracted),
  );
}

/**
 * Every live **check** of the replica (not retracted, by either sign — see `retractedCheckIds`); a
 * retract row is no check, and **neither is a washdown run** (contracts §172.1 c): «Last», the History
 * and feed lines of checks, the moments of §171, Today's Checks and Checks asked all read here, so a
 * run is never one of them.
 */
export function liveChecks(states: readonly EntityState[]): AppendRow[] {
  return liveInspectionRows(states).filter((s) => !isWashdownRun(s.fields));
}

/** Every live washdown run of the replica (contracts §172.1 c), by the same two signs. */
export function liveRuns(states: readonly EntityState[]): AppendRow[] {
  return liveInspectionRows(states).filter((s) => isWashdownRun(s.fields));
}

const newestFirst = (a: AppendRow, b: AppendRow) =>
  atOf(b) - atOf(a) || b.entity_id.localeCompare(a.entity_id);

/** The machine's live checks, newest first (`at`, then the id). */
export function liveChecksOf(states: readonly EntityState[], assetId: string): AppendRow[] {
  return liveChecks(states)
    .filter((s) => s.fields.asset_id === assetId)
    .sort(newestFirst);
}

/** The machine's live washdown runs, newest first (`at`, then the id). */
export function liveRunsOf(states: readonly EntityState[], assetId: string): AppendRow[] {
  return liveRuns(states)
    .filter((s) => s.fields.asset_id === assetId)
    .sort(newestFirst);
}

function atOf(row: AppendRow): number {
  return typeof row.fields.at === "number" ? row.fields.at : 0;
}

/** How many answers of a check are a No (`pass === false` of either kind); derived, never stored. */
export function noCountOf(row: AppendRow): number {
  const answers = row.fields.answers;
  if (!Array.isArray(answers)) return 0;
  return answers.filter(
    (a) => typeof a === "object" && a !== null && (a as { pass?: unknown }).pass === false,
  ).length;
}

/** One answer of a check as the check's page and the remark logic read it (a defensive read of the JSON). */
export interface CheckAnswerView {
  itemId: string;
  label: string;
  kind: "pass_fail" | "number";
  pass: boolean;
  value: number | null;
  unit: string | null;
  min: number | null;
  max: number | null;
  remarkId: string | null;
}

function finite(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** The answers of a check row, in order; anything that is no answer is skipped. */
export function answersOfCheck(row: AppendRow): CheckAnswerView[] {
  const answers = row.fields.answers;
  if (!Array.isArray(answers)) return [];
  const out: CheckAnswerView[] = [];
  for (const raw of answers) {
    if (typeof raw !== "object" || raw === null) continue;
    const a = raw as Record<string, unknown>;
    if (typeof a.item_id !== "string" || typeof a.pass !== "boolean") continue;
    out.push({
      itemId: a.item_id,
      label: typeof a.label === "string" ? a.label : "",
      kind: a.kind === "number" ? "number" : "pass_fail",
      pass: a.pass,
      value: finite(a.value),
      unit: typeof a.unit === "string" && a.unit !== "" ? a.unit : null,
      min: finite(a.min),
      max: finite(a.max),
      remarkId: typeof a.remark_id === "string" ? a.remark_id : null,
    });
  }
  return out;
}

/** The path of a check's page (contracts §170.5). */
export function checkPagePath(checkId: string): string {
  return `/inspections/${encodeURIComponent(checkId)}`;
}

/** The check with this id (not a retract row), live or retracted, or null. */
export function checkById(
  states: readonly EntityState[],
  id: string | undefined,
): AppendRow | null {
  if (!id) return null;
  const row = states.find((s) => s.cls === "row" && s.entity_id === id);
  return row?.cls === "row" && row.fields.retracts == null ? row : null;
}

/**
 * **Still no** (contracts §170.5): for each item whose No in the machine's newest earlier live check
 * made a remark that is still `new`, that remark's id — the next No on the item adds a comment to it
 * instead of a second remark. `exceptId` is the check being written (a retry of the same screen must
 * not find its own first try). A remark that was seen, accepted, merged or dismissed, or deleted, is
 * not reused; neither is one the replica does not hold. **Runs are compared with runs and checks with
 * checks** (`kind`, contracts §172.1 c): a daily washdown between two checks must not turn the
 * operator's same No into a new remark every day.
 */
export function stillNoTargets(
  inspections: readonly EntityState[],
  requests: readonly EditableState[],
  assetId: string,
  exceptId: string | null = null,
  kind: InspectionKind = "check",
): Record<string, string> {
  const rows =
    kind === "washdown" ? liveRunsOf(inspections, assetId) : liveChecksOf(inspections, assetId);
  const earlier = rows.find((row) => row.entity_id !== exceptId);
  if (!earlier) return {};
  const byId = new Map(requests.map((r) => [r.entity_id, r]));
  const out: Record<string, string> = {};
  for (const a of answersOfCheck(earlier)) {
    if (a.pass || a.remarkId === null) continue;
    const remark = byId.get(a.remarkId);
    if (!remark || remark.fields.deleted_at != null || !isRemark(remark.fields)) continue;
    if ((fieldString(remark, "status") ?? "new") !== "new") continue;
    out[a.itemId] = a.remarkId;
  }
  return out;
}

/** One item of the machine's newest washdown run that is still open (contracts §172.1 e). */
export interface WashdownLeftItem {
  itemId: string;
  /** The item's words then (the run's snapshot). */
  label: string;
  /** The remark the No made, still `new`. */
  remarkId: string;
}

/**
 * **Washdown left** (contracts §172.1 e): the No answers of the machine's **newest live run** whose
 * remark is still `new`. **Seen does not end it** — a mechanic who has seen a guard off has not put
 * it back: the remark stays `new` through «Seen» and leaves it with Fixed, Make a work order, a
 * decline, a merge or a delete; a newer run that answers the item Yes ends it too (the newest run
 * has no No there). A run retracted by either sign is passed over. In the run's order.
 */
export function washdownLeftOf(
  inspections: readonly EntityState[],
  requests: readonly EditableState[],
  assetId: string,
): WashdownLeftItem[] {
  const newest = liveRunsOf(inspections, assetId)[0];
  if (!newest) return [];
  const open = stillNoTargets(inspections, requests, assetId, null, "washdown");
  const out: WashdownLeftItem[] = [];
  for (const a of answersOfCheck(newest)) {
    const remarkId = open[a.itemId];
    if (!a.pass && remarkId !== undefined) out.push({ itemId: a.itemId, label: a.label, remarkId });
  }
  return out;
}

/** The newest live check of the machine in the replica, as the «Last» line reads it. */
export interface LastCheck {
  id: string;
  at: number;
  /** The runner's person id, and their own name when it was written. */
  by: string | null;
  byName: string | null;
  no: number;
}

export function lastCheckOf(states: readonly EntityState[], assetId: string): LastCheck | null {
  const row = liveChecksOf(states, assetId)[0];
  if (!row) return null;
  const by = row.fields.by;
  const byName = row.fields.by_name;
  return {
    id: row.entity_id,
    at: atOf(row),
    by: typeof by === "string" ? by : row.actor_id,
    byName: typeof byName === "string" && byName !== "" ? byName : null,
    no: noCountOf(row),
  };
}

/** The runner's name: their person row when the replica holds it, else the snapshot the check carries. */
export function runnerName(
  last: Pick<LastCheck, "by" | "byName">,
  names: ReadonlyMap<string, string>,
): string | null {
  return (last.by ? names.get(last.by) : undefined) ?? last.byName;
}

/** Who ran a check row, as `runnerName` reads it: the person id and the snapshot the row carries. */
export function runnerOf(row: AppendRow): Pick<LastCheck, "by" | "byName"> {
  const by = row.fields.by;
  const byName = row.fields.by_name;
  return {
    by: typeof by === "string" ? by : row.actor_id,
    byName: typeof byName === "string" && byName !== "" ? byName : null,
  };
}

/** What the tile and the button of one machine need. */
export interface MachineCheck {
  /** The machine's check, or null (none attached, unflagged, inactive, nothing to answer). */
  procedure: MachineCheckProcedure | null;
  /** Whether this person may run it. */
  mayRun: boolean;
  /** The newest live check of the machine, or null. */
  last: LastCheck | null;
}

/** The machine's check, who may run it and its newest check, from the replica (offline too). */
export function useMachineCheck(asset: { id: string; site_id: string }): MachineCheck {
  const actor = useActor();
  const record = useRecord("asset", asset.id);
  const procedures = useLive("procedure");
  const inspections = useReplica("inspection");
  const procedure = useMemo(
    () => machineCheckOf(record, asset.site_id, procedures),
    [record, asset.site_id, procedures],
  );
  const last = useMemo(() => lastCheckOf(inspections, asset.id), [inspections, asset.id]);
  return {
    procedure,
    mayRun: mayRunCheck(actor, asset.site_id, actor?.person_id ?? null),
    last,
  };
}

/** What the washdown tile and the washdown screen need of one machine (contracts §172.3). */
export interface MachineWashdown {
  /** The machine's washdown checklist, or null (none attached, unmarked, inactive, nothing to answer). */
  list: MachineCheckProcedure | null;
  /** Whether this person may append a run (the matrix: every role but a viewer). */
  mayRun: boolean;
}

/** The machine's washdown checklist and who may run it, from the replica (offline too). */
export function useMachineWashdown(asset: { id: string; site_id: string }): MachineWashdown {
  const actor = useActor();
  const record = useRecord("asset", asset.id);
  const procedures = useLive("procedure");
  const list = useMemo(
    () => machineWashdownOf(record, asset.site_id, procedures),
    [record, asset.site_id, procedures],
  );
  return { list, mayRun: mayRunCheck(actor, asset.site_id, actor?.person_id ?? null) };
}
