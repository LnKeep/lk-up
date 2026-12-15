// Automation rules at save (contracts §119.17 b, §119.18): the checks a body must pass before a rule
// is stored. The shape is the Zod `automationRuleInput` shared with the web — this file turns its
// issues into the codes of the section (`name_required`, `after_out_of_range`, …), then checks what
// needs state: the trigger's row of 119.2 (which conditions and actions it allows), and every
// reference in the rule's scope — assets of its site, categories, a shift of its site, templates and
// teams of the site or of the whole organization, people with a live membership at the site,
// webhooks only in an administrator's rule. Pure: it reads the state it is handed and nothing else,
// so the routes and the tests judge the same body the same way.

import {
  type AutomationAction,
  type AutomationConditions,
  type AutomationRuleInput,
  type AutomationTriggerSpec,
  automationTriggerSpec,
  noteProblem,
  roleAt,
  roleAtLeast,
  triggerName,
} from "@lkup/schema";
import type { ActorCtx, EntityState } from "@lkup/sync";
import { isLivePerson } from "./notify-rules.ts";
import type { PmStateView } from "./pm.ts";
import { matrixActor } from "./session-actor.ts";

/** The `invalid` codes of 119.18, plus `shape` (any other thing the shape check refuses). */
export const RULE_PROBLEM_CODES = [
  "name_required",
  "name_too_long",
  "name_taken",
  "site_unknown",
  "trigger_unknown",
  "after_out_of_range",
  "repeat_out_of_range",
  "condition_not_for_trigger",
  "too_many_ids",
  "asset_unknown",
  "category_unknown",
  "shift_needs_site",
  "shift_unknown",
  "actions_empty",
  "too_many_actions",
  "action_not_for_trigger",
  "duplicate_action",
  "person_not_at_site",
  "team_unknown",
  "template_out_of_scope",
  "due_out_of_range",
  "recipients_empty",
  "too_many_recipients",
  "note_too_long",
  "note_placeholder",
  "webhook_unknown",
  "webhook_admin_only",
  "shape",
] as const;
export type RuleProblemCode = (typeof RULE_PROBLEM_CODES)[number];

/** One thing wrong with a body: where (`actions.1.to`) and which code. */
export interface RuleProblem {
  path: string;
  code: RuleProblemCode;
}

/** The part of a Zod issue the mapping reads. */
interface IssueLike {
  code: string;
  path: ReadonlyArray<PropertyKey>;
  origin?: string;
}

/** A Zod issue of `automationRuleInput` as the code of 119.18. */
function codeOfIssue(issue: IssueLike): RuleProblemCode {
  const [head, second, third] = issue.path;
  const small = issue.code === "too_small";
  const big = issue.code === "too_big";
  switch (head) {
    case "name":
      if (small) return "name_required";
      if (big) return "name_too_long";
      break;
    case "trigger":
      if (second === "after_min") return "after_out_of_range";
      if (second === "repeat_min" || second === "repeat_max") return "repeat_out_of_range";
      return "trigger_unknown";
    case "conditions":
      if (big && issue.origin === "array") return "too_many_ids";
      if (issue.code === "unrecognized_keys") return "condition_not_for_trigger";
      break;
    case "actions":
      if (second === undefined) {
        if (small) return "actions_empty";
        if (big) return "too_many_actions";
      } else if (third === "type") {
        return "action_not_for_trigger";
      } else if (third === "minutes") {
        return "due_out_of_range";
      } else if (third === "to") {
        if (small) return "recipients_empty";
        if (big) return "too_many_recipients";
      }
      break;
    default:
      break;
  }
  return "shape";
}

/** The Zod issues of a refused body as the section's `errors`, each path once. */
export function shapeProblems(issues: readonly IssueLike[]): RuleProblem[] {
  const out: RuleProblem[] = [];
  for (const issue of issues) {
    const problem: RuleProblem = {
      path: issue.path.map(String).join("."),
      code: codeOfIssue(issue),
    };
    if (!out.some((p) => p.path === problem.path && p.code === problem.code)) out.push(problem);
  }
  return out;
}

// ----- the stored form -----

const sorted = <T extends string>(list: readonly T[]): T[] => [...new Set(list)].sort();

/**
 * The conditions as they are stored and compared: an empty list is absent, `shift_id: null` is
 * absent, lists are sets (sorted, once each). Two bodies that differ only in how they say the same
 * thing store the same text — and a PATCH that says it again changes nothing (119.1).
 */
export function storedConditions(c: AutomationConditions): AutomationConditions {
  const out: AutomationConditions = {};
  if (c.asset_ids && c.asset_ids.length > 0) out.asset_ids = sorted(c.asset_ids);
  if (c.category_ids && c.category_ids.length > 0) out.category_ids = sorted(c.category_ids);
  if (c.priorities && c.priorities.length > 0) out.priorities = sorted(c.priorities);
  if (c.wo_types && c.wo_types.length > 0) out.wo_types = sorted(c.wo_types);
  if (c.statuses && c.statuses.length > 0) out.statuses = sorted(c.statuses);
  if (c.downtime_reasons && c.downtime_reasons.length > 0) {
    out.downtime_reasons = sorted(c.downtime_reasons);
  }
  if (c.shift_id) out.shift_id = c.shift_id;
  return out;
}

/** An action as it is stored: a note that is blank is `null`. */
export function storedAction(action: AutomationAction): AutomationAction {
  if (action.type !== "notify") return action;
  const note = action.note !== null && action.note.trim() !== "" ? action.note : null;
  return { ...action, note };
}

/** Whether any action posts to a webhook (the administrators' action). */
export function holdsWebhook(actions: readonly AutomationAction[]): boolean {
  return actions.some((a) => a.type === "post_webhook");
}

// ----- the references -----

/** What the checks read besides the body. */
export interface RuleEnv {
  state: PmStateView;
  /** `authority.getActor`: the actor a person's sessions sign with; undefined for nobody. */
  getActor(personId: string): ActorCtx | undefined;
  /** The webhook `id` names, or undefined when there is none. */
  webhook(id: string): { site_id: string | null } | undefined;
}

function liveEditable(
  state: EntityState | undefined,
): state is Extract<EntityState, { cls: "editable" }> {
  return state?.cls === "editable" && state.fields.deleted_at == null;
}

const siteOf = (state: Extract<EntityState, { cls: "editable" }>): string | null =>
  typeof state.fields.site_id === "string" && state.fields.site_id !== ""
    ? state.fields.site_id
    : null;

/** A site that exists and is not deleted. */
export function liveSite(state: PmStateView, siteId: string): boolean {
  return liveEditable(state.get("site", siteId));
}

/**
 * Whether a live person has a live membership at the site, at least as high as `minimum` (a
 * rule with no site: at any site, the role judged again per record when it runs).
 */
function personAt(
  env: RuleEnv,
  personId: string,
  siteId: string | null,
  minimum: "viewer" | "technician",
): boolean {
  if (!isLivePerson(env.state, personId)) return false;
  const actor = env.getActor(personId);
  if (!actor) return false;
  const matrix = matrixActor(actor);
  if (siteId !== null) {
    const role = roleAt(matrix, siteId);
    return minimum === "viewer" ? role !== null : roleAtLeast(role, minimum);
  }
  return matrix.site_ids.some((s) => {
    const role = roleAt(matrix, s);
    return minimum === "viewer" ? role !== null : roleAtLeast(role, minimum);
  });
}

/** A team or a template of the whole organization (no site) or of the rule's site. */
function inScope(
  state: Extract<EntityState, { cls: "editable" }>,
  ruleSite: string | null,
): boolean {
  const scope = siteOf(state);
  return scope === null || scope === ruleSite;
}

/**
 * The problems of a body that passed the shape check (119.17 b, 119.18): the trigger's conditions
 * and actions (119.2), then every reference in the rule's scope. `admin`: whether the caller is an
 * administrator — only theirs may post to a webhook. Names are the route's (`name_taken` needs the
 * table), and so is the site gate.
 */
export function referenceProblems(
  env: RuleEnv,
  input: AutomationRuleInput,
  caller: { admin: boolean },
): RuleProblem[] {
  const out: RuleProblem[] = [];
  const add = (path: string, code: RuleProblemCode): void => {
    out.push({ path, code });
  };
  const site = input.site_id;
  if (site !== null && !liveSite(env.state, site)) add("site_id", "site_unknown");
  const spec: AutomationTriggerSpec | undefined = automationTriggerSpec(
    input.trigger.kind,
    triggerName(input.trigger),
  );
  if (!spec) {
    add("trigger", "trigger_unknown");
    return out;
  }
  conditionProblems(env, input.conditions, spec, site, add);
  actionProblems(env, input.actions, spec, site, caller, add);
  return out;
}

function conditionProblems(
  env: RuleEnv,
  c: AutomationConditions,
  spec: AutomationTriggerSpec,
  site: string | null,
  add: (path: string, code: RuleProblemCode) => void,
): void {
  const stored = storedConditions(c);
  const allowed: readonly string[] = spec.conditions;
  for (const key of Object.keys(stored)) {
    if (!allowed.includes(key)) add(`conditions.${key}`, "condition_not_for_trigger");
  }
  for (const id of stored.asset_ids ?? []) {
    const asset = env.state.get("asset", id);
    // Assets of its site; an organization-wide rule: any live asset (119.17 b).
    if (!liveEditable(asset) || (site !== null && siteOf(asset) !== site)) {
      add("conditions.asset_ids", "asset_unknown");
      break;
    }
  }
  // A part's category is a part category; every other record's is a work-order category.
  const scope = spec.entity === "part" ? "part" : "work_order";
  for (const id of stored.category_ids ?? []) {
    const category = env.state.get("category", id);
    if (!liveEditable(category) || category.fields.applies_to !== scope) {
      add("conditions.category_ids", "category_unknown");
      break;
    }
  }
  if (stored.shift_id) {
    if (site === null) add("conditions.shift_id", "shift_needs_site");
    else {
      const shift = env.state.get("shift", stored.shift_id);
      if (!liveEditable(shift) || siteOf(shift) !== site) {
        add("conditions.shift_id", "shift_unknown");
      }
    }
  }
}

function actionProblems(
  env: RuleEnv,
  actions: readonly AutomationAction[],
  spec: AutomationTriggerSpec,
  site: string | null,
  caller: { admin: boolean },
  add: (path: string, code: RuleProblemCode) => void,
): void {
  const allowed: readonly string[] = spec.actions;
  const seen = new Set<string>();
  actions.forEach((action, i) => {
    const at = `actions.${i}`;
    if (!allowed.includes(action.type)) {
      add(at, "action_not_for_trigger");
      return;
    }
    if (action.type !== "notify") {
      if (seen.has(action.type)) {
        add(at, "duplicate_action");
        return;
      }
      seen.add(action.type);
    }
    switch (action.type) {
      case "assign":
        if ("person_id" in action.to && !personAt(env, action.to.person_id, site, "technician")) {
          add(`${at}.to`, "person_not_at_site");
        }
        break;
      case "set_team": {
        const team = env.state.get("team", action.team_id);
        if (!liveEditable(team) || !inScope(team, site)) add(`${at}.team_id`, "team_unknown");
        break;
      }
      case "set_category": {
        const category = env.state.get("category", action.category_id);
        if (!liveEditable(category) || category.fields.applies_to !== "work_order") {
          add(`${at}.category_id`, "category_unknown");
        }
        break;
      }
      case "create_work_order": {
        const template = env.state.get("work_order_template", action.template_id);
        if (!liveEditable(template) || !inScope(template, site)) {
          add(`${at}.template_id`, "template_out_of_scope");
        }
        if (action.assign_to && !personAt(env, action.assign_to.person_id, site, "technician")) {
          add(`${at}.assign_to`, "person_not_at_site");
        }
        break;
      }
      case "notify":
        action.to.forEach((to, j) => {
          const where = `${at}.to.${j}`;
          if ("person_id" in to && !personAt(env, to.person_id, site, "viewer")) {
            add(where, "person_not_at_site");
          } else if ("team_id" in to) {
            const team = env.state.get("team", to.team_id);
            if (!liveEditable(team) || !inScope(team, site)) add(where, "team_unknown");
          }
        });
        if (action.note !== null) {
          const problem = noteProblem(action.note);
          if (problem) add(`${at}.note`, problem);
        }
        break;
      case "post_webhook": {
        if (!caller.admin) {
          add(`${at}.webhook_id`, "webhook_admin_only");
          break;
        }
        const hook = env.webhook(action.webhook_id);
        // A webhook of another site could never fire for this rule (its site must match the record's).
        if (!hook || (hook.site_id !== null && site !== null && hook.site_id !== site)) {
          add(`${at}.webhook_id`, "webhook_unknown");
        }
        break;
      }
      default:
        break;
    }
  });
}

/** The name as the uniqueness check compares it: trimmed, in any case. */
export function nameKey(name: string): string {
  return name.trim().toLowerCase();
}
