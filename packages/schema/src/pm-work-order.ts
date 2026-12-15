// The work order a PM schedule makes (contracts §24, §53, §58.2, §64, §69.2, §87.1, §89.2, §98.1), as
// pure functions over rows. The server's generator (`apps/server/src/sync/pm.ts`) and the web's
// «Do it now» (contracts §163: the same order made ahead of its lead time while the machine is
// stopped) build the payload with this one code, so an order made early is the order the generator
// would have made. The id and the op ids are the caller's (derived from the schedule and the date).

import { procedureCopyOf, procedureUsable } from "./checklist.ts";
import { absorbsIdsOf, mergeAbsorbed, type PmAbsorbedPart } from "./pm-groups.ts";
import { requireScanOf } from "./scan.ts";
import { REQUIRED_SKILLS_MAX } from "./tables/skills.ts";

type Fields = Readonly<Record<string, unknown>>;

/** The rows the builder looks up (procedures, teams): the authority's state or the web's view. */
export interface PmRows {
  get(entity: string, entityId: string): { cls: string; fields?: Fields } | undefined;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function hasItems(checklist: unknown): checklist is Record<string, unknown> {
  if (typeof checklist !== "object" || checklist === null || Array.isArray(checklist)) return false;
  const items = (checklist as { items?: unknown }).items;
  return Array.isArray(items) && items.length > 0;
}

function editableFields(rows: PmRows, entity: string, id: string): Fields | undefined {
  const state = rows.get(entity, id);
  return state?.cls === "editable" ? state.fields : undefined;
}

/**
 * What a generated work order carries as its checklist (contracts §24, §53): the procedure's
 * current checklist when the schedule names a live, active procedure with items, org-wide or of
 * the schedule's site (§58.2); else the schedule's own; else none. `note` says why a named
 * procedure was not used.
 */
export function pmChecklistOf(
  rows: PmRows,
  scheduleId: string,
  fields: Fields,
): { snapshot: Record<string, unknown> | null; procedure_id: string | null; note?: string } {
  const own = hasItems(fields.checklist) ? fields.checklist : null;
  const procedureId = str(fields.procedure_id);
  if (!procedureId) return { snapshot: own, procedure_id: null };
  const pf = editableFields(rows, "procedure", procedureId);
  // Contracts §58.2: a procedure of another site is never copied (the authority refuses the
  // work order `procedure_site`); only a schedule written before the rule can still name one.
  const elsewhere = pf !== undefined && pf.site_id != null && pf.site_id !== fields.site_id;
  const copy = procedureUsable(pf) && pf && !elsewhere ? procedureCopyOf(procedureId, pf) : null;
  if (copy) return { snapshot: { ...copy }, procedure_id: procedureId };
  const why = !pf
    ? "is not on this server"
    : pf.deleted_at != null
      ? "was deleted"
      : pf.active === false
        ? "is inactive"
        : elsewhere
          ? "is of another site"
          : "has no items";
  const fallback = own ? "its own checklist" : "no checklist";
  return {
    snapshot: own,
    procedure_id: null,
    note: `PM schedule ${scheduleId}: procedure ${procedureId} ${why}; the work order gets ${fallback}`,
  };
}

/**
 * The team a generated work order gets (contracts §69.2): the schedule's `team_id` while that team
 * is live and of the whole organization or of the schedule's site — else none (the authority would
 * refuse the work order `parent_deleted` / `team_out_of_scope`, and a schedule written before a
 * team was deleted or moved still has to generate).
 */
export function pmTeamOf(rows: PmRows, fields: Fields, siteId: string): string | null {
  const teamId = str(fields.team_id);
  if (!teamId) return null;
  const team = editableFields(rows, "team", teamId);
  if (!team || team.deleted_at != null) return null;
  const site = team.site_id ?? null;
  return site === null || site === siteId ? teamId : null;
}

/**
 * The skills a generated work order needs (contracts §87.1): the schedule's `required_skill_ids`,
 * the valid ids in their order, each once (at most `REQUIRED_SKILLS_MAX`); null when none. A
 * deleted skill is kept — nothing refuses it and the work order still names what the work needs.
 */
export function pmSkillsOf(fields: Fields): string[] | null {
  const ids = fields.required_skill_ids;
  if (!Array.isArray(ids)) return null;
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id) && !out.includes(id))
      out.push(id);
  }
  return out.length > 0 ? out.slice(0, REQUIRED_SKILLS_MAX) : null;
}

export interface PmWorkOrderInput {
  rows: PmRows;
  scheduleId: string;
  /** The schedule's fields. */
  fields: Fields;
  siteId: string;
  /** The planned date the order answers (its id and `source_pm_id` stand for it). */
  due: number;
  now: number;
  /** The order's own `due_at`; the planned date unless the caller says otherwise (contracts §163). */
  dueAt?: number;
  /** The checklists of what it absorbs (contracts §98.1), already read. */
  absorbed?: readonly PmAbsorbedPart[];
}

/**
 * The `create` payload of a calendar schedule's work order for one planned date (contracts §24):
 * the schedule's title, priority, asset, assignee, team, skills, description, estimate, label
 * scan and the checklist copy. `note` says why a named procedure was not used.
 */
export function pmWorkOrderPayload(input: PmWorkOrderInput): {
  payload: Record<string, unknown>;
  note?: string;
} {
  const { rows, scheduleId, fields: f, siteId, due, now } = input;
  const title = str(f.title) ?? "Preventive maintenance";
  const assetId = str(f.asset_id);
  const assigneeId = str(f.assignee_id);
  const description = str(f.description);
  const create: Record<string, unknown> = {
    type: "preventive",
    status: "open",
    site_id: siteId,
    title,
    priority: str(f.priority) ?? "medium",
    due_at: input.dueAt ?? due,
    source_pm_id: scheduleId,
    created_at: now,
    updated_at: now,
  };
  if (assetId) create.asset_id = assetId;
  if (assigneeId) create.assignee_id = assigneeId;
  // Contracts §69.2: the schedule's team goes with each work order it makes.
  const teamId = pmTeamOf(rows, f, siteId);
  if (teamId) create.team_id = teamId;
  // Contracts §87.1: and the skills the work needs.
  const skills = pmSkillsOf(f);
  if (skills) create.required_skill_ids = skills;
  if (description) create.description = description;
  // Contracts §64: the schedule's estimate goes with each work order it makes.
  const estimate = f.estimate_min;
  if (typeof estimate === "number" && Number.isInteger(estimate) && estimate > 0)
    create.estimate_min = estimate;
  // Contracts §89.2: the label scan the schedule asks for goes with each work order it makes.
  const requireScan = requireScanOf(f.require_scan);
  if (requireScan !== "none") create.require_scan = requireScan;
  const checklist = pmChecklistOf(rows, scheduleId, f);
  // Contracts §98.1: the checklists of what this work order absorbs, appended as sections.
  const snapshot = mergeAbsorbed(checklist.snapshot, input.absorbed ?? []);
  if (snapshot) create.checklist_snapshot = snapshot;
  if (checklist.procedure_id) create.procedure_id = checklist.procedure_id;
  return { payload: create, ...(checklist.note ? { note: checklist.note } : {}) };
}

/** Whether a schedule's order is one the generator alone assembles: a round or an absorber (contracts §62.2, §98). */
export function pmNeedsGenerator(fields: Fields): boolean {
  const extra = Array.isArray(fields.asset_ids)
    ? fields.asset_ids.some((id) => typeof id === "string" && id !== fields.asset_id)
    : false;
  return extra || absorbsIdsOf(fields).length > 0;
}
