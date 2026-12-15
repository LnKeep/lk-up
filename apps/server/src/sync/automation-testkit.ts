// Helpers for the automations' pure tests (contracts §119): a small in-memory state with the people,
// memberships, categories, teams, templates, shifts and assets the rules refer to, and the
// planner's environment over it (`getActor` from the memberships, `canReadState` by pull's own
// predicate). Nothing here touches a database or the clock.

import {
  type AutomationAction,
  type AutomationActionType,
  type AutomationTriggerKind,
  automationTriggerSpec,
} from "@lkup/schema";
import {
  actorFromMemberships,
  type EditableState,
  type EntityState,
  encodeHlc,
  schemaReadPredicate,
} from "@lkup/sync";
import type { AutomationRuleRow, Rule } from "./automation-match.ts";
import { ruleOfRow } from "./automation-match.ts";
import type { PlanEnv, PlanRun } from "./automation-plan.ts";
import type { PmStateView } from "./pm.ts";

export const SYSTEM = "00000000000000000000000000";
export const SITE = "01K00000000000000000000S01";
export const SITE2 = "01K00000000000000000000S02";
export const TOM = "01K00000000000000000000P01"; // technician at SITE
export const MIA = "01K00000000000000000000P02"; // manager at SITE
export const ADA = "01K00000000000000000000P03"; // admin at SITE
export const OPE = "01K00000000000000000000P04"; // operator at SITE
export const ZED = "01K00000000000000000000P05"; // technician at SITE2 only
export const GONE = "01K00000000000000000000P06"; // deleted
export const NOBODY = "01K00000000000000000000P07"; // a person without a membership
export const WO = "01K00000000000000000000W01";
export const REQ = "01K00000000000000000000Q01";
export const STOP = "01K00000000000000000000D01";
export const ASSET = "01K00000000000000000000A01";
export const CAT = "01K00000000000000000000C01"; // a work-order category
export const CAT_ASSET = "01K00000000000000000000C02"; // an asset category (not for work)
export const TEAM = "01K00000000000000000000T01";
export const TPL = "01K00000000000000000000L01";
export const RUN_ID = "01K00000000000000000000R01";

export function editable(
  entity: string,
  id: string,
  fields: Record<string, unknown>,
  clocks: Record<string, { op_id: string; hlc: string }> = {},
): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: clocks };
}

/** A clock stamp: the op id and an HLC whose physical time is `ms`. */
export function stamp(opId: string, ms: number): { op_id: string; hlc: string } {
  return {
    op_id: opId,
    hlc: encodeHlc({ physical: ms, counter: 0, node_id: "01K00000000000000000000N01" }),
  };
}

export interface World extends PlanEnv {
  states: EditableState[];
  /** Replaces or adds a record. */
  put(state: EditableState): void;
  /** Merges fields into a record (a test's edit between two plans). */
  patch(entity: string, id: string, fields: Record<string, unknown>): void;
}

/** The people and places the rules refer to, plus `extra`. */
export function world(extra: EditableState[] = []): World {
  const states: EditableState[] = [
    editable("site", SITE, { name: "Main", timezone: "America/Chicago", locale: "en-US" }),
    editable("site", SITE2, { name: "Annex", timezone: "UTC", locale: "en-US" }),
    editable("person", TOM, { name: "Tom" }),
    editable("person", MIA, { name: "Mia" }),
    editable("person", ADA, { name: "Ada" }),
    editable("person", OPE, { name: "Opal" }),
    editable("person", ZED, { name: "Zed" }),
    editable("person", GONE, { name: "Gone", deleted_at: 1 }),
    editable("person", NOBODY, { name: "Nobody" }),
    editable("membership", "01K000000000000000000000M1", {
      person_id: MIA,
      site_id: SITE,
      role: "manager",
    }),
    editable("membership", "01K000000000000000000000M2", {
      person_id: ADA,
      site_id: SITE,
      role: "admin",
    }),
    editable("membership", "01K000000000000000000000M3", {
      person_id: TOM,
      site_id: SITE,
      role: "technician",
    }),
    editable("membership", "01K000000000000000000000M4", {
      person_id: OPE,
      site_id: SITE,
      role: "operator",
    }),
    editable("membership", "01K000000000000000000000M5", {
      person_id: ZED,
      site_id: SITE2,
      role: "technician",
    }),
    editable("membership", "01K000000000000000000000M6", {
      person_id: GONE,
      site_id: SITE,
      role: "manager",
    }),
    editable("category", CAT, {
      name: "Electrical",
      applies_to: "work_order",
      responsible_id: TOM,
    }),
    editable("category", CAT_ASSET, { name: "Presses", applies_to: "asset" }),
    editable("team", TEAM, { name: "Mechanics", site_id: SITE, member_ids: [TOM, MIA, GONE] }),
    editable("asset", ASSET, { site_id: SITE, name: "Press 1", code: "A-1" }),
    ...extra,
  ];
  const find = (entity: string, id: string): EntityState | undefined =>
    states.find((s) => s.entity === entity && s.entity_id === id);
  const scan = (entity: string): Iterable<EntityState> => states.filter((s) => s.entity === entity);
  const state: PmStateView = { get: find, scan };
  const w: World = {
    states,
    state,
    getActor: (personId) => actorFromMemberships(personId, scan) ?? undefined,
    canReadState: (actor, st) => schemaReadPredicate({ actor, state: st, lookup: find, scan }),
    put(next) {
      const at = states.findIndex(
        (s) => s.entity === next.entity && s.entity_id === next.entity_id,
      );
      if (at >= 0) states[at] = next;
      else states.push(next);
    },
    patch(entity, id, fields) {
      const current = states.find((s) => s.entity === entity && s.entity_id === id);
      if (!current) throw new Error(`no ${entity} ${id}`);
      current.fields = { ...current.fields, ...fields };
    },
  };
  return w;
}

/** A work order of the site, open and unassigned unless told. */
export const woState = (
  fields: Record<string, unknown> = {},
  clocks: Record<string, { op_id: string; hlc: string }> = {},
): EditableState =>
  editable(
    "work_order",
    WO,
    {
      site_id: SITE,
      number: "WO-7",
      title: "Grease",
      status: "open",
      priority: "medium",
      ...fields,
    },
    clocks,
  );

export const reqState = (
  fields: Record<string, unknown> = {},
  clocks: Record<string, { op_id: string; hlc: string }> = {},
): EditableState =>
  editable(
    "request",
    REQ,
    { site_id: SITE, number: "REQ-3", title: "Leak", status: "new", priority: "medium", ...fields },
    clocks,
  );

export const stopState = (fields: Record<string, unknown> = {}): EditableState =>
  editable("downtime_event", STOP, {
    site_id: SITE,
    asset_id: ASSET,
    started_at: 1,
    ended_at: null,
    reason: "breakdown",
    ...fields,
  });

/** A run of rule "Route" about the record, with the ids a pump would give it. */
export function planRun(over: Partial<PlanRun> = {}): PlanRun {
  return {
    id: RUN_ID,
    created_at: 1_700_000_000_000,
    rule: { id: "01K00000000000000000000RL1", name: "Route" },
    line: "work_order_created",
    entity: "work_order",
    entity_id: WO,
    site_id: SITE,
    minutes: null,
    assigned: new Set(),
    ...over,
  };
}

/** What a test overrides in a rule row: the lists as objects, the rest as the row has them. */
export type RuleRowOver = Omit<Partial<AutomationRuleRow>, "conditions" | "actions"> & {
  conditions?: object;
  actions?: readonly AutomationAction[];
};

/** An `automation_rule` row for a trigger, with defaults a test overrides. */
export function ruleRow(
  kind: AutomationTriggerKind,
  trigger: string,
  over: RuleRowOver = {},
): AutomationRuleRow {
  const { conditions, actions, ...rest } = over;
  return {
    id: "01K00000000000000000000RL1",
    name: "Route",
    site_id: SITE,
    position: 1,
    active: 1,
    trigger_kind: kind,
    trigger,
    after_min: kind === "wait" ? 30 : null,
    repeat_min: null,
    repeat_max: 0,
    conditions: JSON.stringify(conditions ?? {}),
    actions: JSON.stringify(
      actions ?? [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
    ),
    owner_id: MIA,
    active_since: 0,
    paused_reason: null,
    paused_at: null,
    failures: 0,
    last_run_at: null,
    last_status: null,
    created_by: MIA,
    created_at: 1,
    updated_at: 1,
    ...rest,
  };
}

/** A parsed rule (throws when the row is not one the engine runs). */
export function ruleOf(kind: AutomationTriggerKind, trigger: string, over: RuleRowOver = {}): Rule {
  const rule = ruleOfRow(ruleRow(kind, trigger, over));
  if (!rule) throw new Error(`not a rule: ${kind} ${trigger}`);
  return rule;
}

/** One action of each type, valid on `trigger`, for tests that go through them all. */
export function actionsFor(kind: AutomationTriggerKind, trigger: string): AutomationAction[] {
  const spec = automationTriggerSpec(kind, trigger);
  if (!spec) return [];
  const make: Record<AutomationActionType, AutomationAction> = {
    assign: { type: "assign", to: { person_id: TOM } },
    set_team: { type: "set_team", team_id: TEAM },
    raise_priority: { type: "raise_priority", priority: "high" },
    set_category: { type: "set_category", category_id: CAT },
    set_due: { type: "set_due", minutes: 60 },
    create_work_order: { type: "create_work_order", template_id: TPL, assign_to: null },
    notify: { type: "notify", to: [{ role: "site_managers" }], note: null },
    post_webhook: { type: "post_webhook", webhook_id: "01K00000000000000000000H01" },
  };
  return spec.actions.map((a) => make[a]);
}
