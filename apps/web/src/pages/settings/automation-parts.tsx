// The words Settings → Automations shares (contracts §119.19, §119.20): a rule in sentences (its
// trigger, conditions and actions), the names the replica gives the things a rule refers to, the
// chip of a rule's state, the status of a run and the reason of a skipped or failed action, and the
// wording of the server's refusals of a rule. Every string through lingui, EN + ES.

import { Trans, useLingui } from "@lingui/react/macro";
import {
  type AutomationAction,
  type AutomationActionType,
  type AutomationConditionKey,
  type AutomationConditions,
  type AutomationEventKind,
  type AutomationPauseReason,
  type AutomationRecipient,
  type AutomationRunStatus,
  type AutomationTrigger,
  type AutomationWaitKind,
  AUTOMATION_NOTE_PLACEHOLDERS as NOTE_PLACEHOLDERS,
  type Priority,
} from "@lkup/schema";
import { StatusBadge, type StatusTone } from "@lkup/ui";
import { useMemo } from "react";
import type { AutomationRule, PresetId } from "../../lib/automations.ts";
import { useDowntimeReasonLabels } from "../../lib/downtime-hooks.ts";
import { useWoLabels } from "../../lib/work-orders.tsx";
import { fieldString, useLive } from "../../sync/replica.ts";

/** What an asset is called in a list: «code name», or whichever of them it has. */
export function assetLabel(code: string | null, name: string | null): string {
  return [code, name].filter((x) => x !== null && x !== "").join(" ");
}

/** Id → name for the things a rule refers to, read from the replica (a removed one keeps its name). */
export interface RuleNames {
  sites: ReadonlyMap<string, string>;
  assets: ReadonlyMap<string, string>;
  categories: ReadonlyMap<string, string>;
  teams: ReadonlyMap<string, string>;
  templates: ReadonlyMap<string, string>;
  shifts: ReadonlyMap<string, string>;
  people: ReadonlyMap<string, string>;
}

export function useRuleNames(): RuleNames {
  const sites = useLive("site");
  const assets = useLive("asset");
  const categories = useLive("category");
  const teams = useLive("team");
  const templates = useLive("work_order_template");
  const shifts = useLive("shift");
  const people = useLive("person");
  return useMemo(() => {
    const names = (states: typeof sites) =>
      new Map(states.map((s) => [s.entity_id, fieldString(s, "name") ?? ""]));
    return {
      sites: names(sites),
      assets: new Map(
        assets.map((s) => [
          s.entity_id,
          assetLabel(fieldString(s, "code"), fieldString(s, "name")),
        ]),
      ),
      categories: names(categories),
      teams: names(teams),
      templates: names(templates),
      shifts: names(shifts),
      people: names(people),
    };
  }, [sites, assets, categories, teams, templates, shifts, people]);
}

// ----- triggers -----

/** The trigger's name in a select: «A request is created», «A work order stays without an assignee». */
export function useTriggerLabels(): Record<AutomationEventKind | AutomationWaitKind, string> {
  const { t } = useLingui();
  return {
    "request.created": t`A request is created`,
    "work_order.created": t`A work order is created`,
    "work_order.status_changed": t`A work order changes status`,
    "work_order.done": t`A work order is done`,
    "downtime.started": t`A machine stops`,
    "downtime.ended": t`A machine is running again`,
    "part.below_min": t`A part falls below its minimum`,
    "request.new": t`A request stays new`,
    "work_order.unassigned": t`A work order stays without an assignee`,
    "work_order.not_started": t`A work order is not started`,
    "work_order.overdue": t`A work order is past due`,
    "work_order.on_hold": t`A work order stays on hold`,
    "downtime.running": t`A machine stays down`,
    "purchase_order.submitted": t`A purchase order waits for approval`,
  };
}

/** The trigger in words: «When a request is created», «When a work order has had no assignee for 15 min». */
export function useTriggerSentence(): (trigger: AutomationTrigger) => string {
  const { t } = useLingui();
  return (trigger) => {
    if (trigger.kind === "event") {
      switch (trigger.event) {
        case "request.created":
          return t`When a request is created`;
        case "work_order.created":
          return t`When a work order is created`;
        case "work_order.status_changed":
          return t`When a work order changes status`;
        case "work_order.done":
          return t`When a work order is done`;
        case "downtime.started":
          return t`When a machine stops`;
        case "downtime.ended":
          return t`When a machine is running again`;
        case "part.below_min":
          return t`When a part falls below its minimum`;
      }
    }
    const n = trigger.kind === "wait" ? trigger.after_min : 0;
    const wait = trigger.kind === "wait" ? trigger.wait : "";
    switch (wait) {
      case "request.new":
        return t`When a request has been new for ${n} min`;
      case "work_order.unassigned":
        return t`When a work order has had no assignee for ${n} min`;
      case "work_order.not_started":
        return t`When a work order has not been started for ${n} min`;
      case "work_order.overdue":
        return t`When a work order is ${n} min past due`;
      case "work_order.on_hold":
        return t`When a work order has been on hold for ${n} min`;
      case "downtime.running":
        return t`When a machine has been down for ${n} min`;
      case "purchase_order.submitted":
        return t`When a purchase order has waited ${n} min for approval`;
      default:
        return wait;
    }
  };
}

/** «Repeats every 30 min, up to 2 times.» for a wait that repeats; null otherwise. */
export function useRepeatSentence(): (trigger: AutomationTrigger) => string | null {
  const { t } = useLingui();
  return (trigger) => {
    if (trigger.kind !== "wait" || trigger.repeat_min === null) return null;
    const every = trigger.repeat_min;
    const times = trigger.repeat_max;
    return t`Repeats every ${every} min, up to ${times} times.`;
  };
}

// ----- conditions -----

export function useConditionLabels(): Record<AutomationConditionKey, string> {
  const { t } = useLingui();
  return {
    asset_ids: t`Asset`,
    category_ids: t`Category`,
    priorities: t`Priority`,
    wo_types: t`Type`,
    statuses: t`New status`,
    downtime_reasons: t`Downtime reason`,
    shift_id: t`During shift`,
  };
}

/** One condition per line: «Asset: Press 1 and everything under it». */
export function useConditionLines(names: RuleNames): (c: AutomationConditions) => string[] {
  const { t } = useLingui();
  const labels = useConditionLabels();
  const wo = useWoLabels();
  const reasons = useDowntimeReasonLabels();
  const list = (values: readonly string[]): string => values.join(", ");
  return (c) => {
    const out: string[] = [];
    if (c.asset_ids && c.asset_ids.length > 0) {
      const assets = list(c.asset_ids.map((id) => names.assets.get(id) ?? t`Unknown asset`));
      const label = labels.asset_ids;
      out.push(t`${label}: ${assets} and everything under it`);
    }
    if (c.category_ids && c.category_ids.length > 0) {
      const v = list(c.category_ids.map((id) => names.categories.get(id) ?? t`Unknown category`));
      out.push(`${labels.category_ids}: ${v}`);
    }
    if (c.priorities && c.priorities.length > 0) {
      out.push(`${labels.priorities}: ${list(c.priorities.map((p) => wo.priority[p]))}`);
    }
    if (c.wo_types && c.wo_types.length > 0) {
      out.push(`${labels.wo_types}: ${list(c.wo_types.map((x) => wo.type[x]))}`);
    }
    if (c.statuses && c.statuses.length > 0) {
      out.push(`${labels.statuses}: ${list(c.statuses.map((s) => wo.status[s]))}`);
    }
    if (c.downtime_reasons && c.downtime_reasons.length > 0) {
      out.push(`${labels.downtime_reasons}: ${list(c.downtime_reasons.map((r) => reasons[r]))}`);
    }
    if (c.shift_id) {
      out.push(`${labels.shift_id}: ${names.shifts.get(c.shift_id) ?? t`Unknown shift`}`);
    }
    return out;
  };
}

// ----- actions -----

export function useActionLabels(): Record<AutomationActionType, string> {
  const { t } = useLingui();
  return {
    assign: t`Assign to`,
    set_team: t`Set the team`,
    raise_priority: t`Raise the priority to`,
    set_category: t`Set the category`,
    set_due: t`Set the due time`,
    create_work_order: t`Create a work order`,
    notify: t`Notify`,
    post_webhook: t`Post to a webhook`,
  };
}

/** A recipient as a chip: a person's or a team's name, or a role's words. */
export function useRecipientText(names: RuleNames): (r: AutomationRecipient) => string {
  const { t } = useLingui();
  return (r) => {
    if ("person_id" in r) return names.people.get(r.person_id) ?? t`Unknown person`;
    if ("team_id" in r) return names.teams.get(r.team_id) ?? t`Unknown team`;
    if ("role" in r) return t`The site's managers`;
    if ("assignee" in r) return t`The assignee and helpers`;
    return t`The category's responsible person`;
  };
}

/** An action in a sentence: «Set the category Electrical», «Notify the site's managers». */
export function useActionSentence(
  names: RuleNames,
  webhooks: ReadonlyMap<string, string>,
): (action: AutomationAction) => string {
  const { t } = useLingui();
  const wo = useWoLabels();
  const recipient = useRecipientText(names);
  return (action) => {
    switch (action.type) {
      case "assign":
        if ("person_id" in action.to) {
          const who = names.people.get(action.to.person_id) ?? t`Unknown person`;
          return t`Assign to ${who}`;
        }
        return t`Assign to the category's responsible person`;
      case "set_team": {
        const team = names.teams.get(action.team_id) ?? t`Unknown team`;
        return t`Set the team ${team}`;
      }
      case "raise_priority": {
        const priority = wo.priority[action.priority as Priority];
        return t`Raise the priority to ${priority}`;
      }
      case "set_category": {
        const category = names.categories.get(action.category_id) ?? t`Unknown category`;
        return t`Set the category ${category}`;
      }
      case "set_due": {
        const minutes = action.minutes;
        return t`Set the due time ${minutes} min from now`;
      }
      case "create_work_order": {
        const template = names.templates.get(action.template_id) ?? t`Unknown template`;
        if (action.assign_to) {
          const who = names.people.get(action.assign_to.person_id) ?? t`Unknown person`;
          return t`Create a work order from ${template}, assigned to ${who}`;
        }
        return t`Create a work order from ${template}`;
      }
      case "notify": {
        const to = action.to.map(recipient).join(", ");
        const note = action.note;
        return note ? t`Notify ${to}: “${note}”` : t`Notify ${to}`;
      }
      case "post_webhook": {
        const hook = webhooks.get(action.webhook_id) ?? t`Unknown webhook`;
        return t`Post to the webhook ${hook}`;
      }
    }
  };
}

// ----- the state of a rule -----

/** «Watching 3»: how many records a wait rule has armed timers for. */
export function Watching({ n }: { n: number }) {
  return <Trans>Watching {n}</Trans>;
}

/** A rule's state in words: On, Off, or Switched off with why (the chip, and the audit). */
export function useRuleStateText(): (
  active: boolean,
  paused: AutomationPauseReason | null,
) => string {
  const { t } = useLingui();
  return (active, paused) => {
    if (active) return t({ message: "On", context: "automation rule" });
    switch (paused) {
      case "failing":
        return t`Switched off: its actions kept failing`;
      case "flood":
        return t`Switched off: it fired too often`;
      case "owner":
        return t`Switched off: its owner can no longer make these changes`;
      default:
        return t({ message: "Off", context: "automation rule" });
    }
  };
}

/** On, Off, or Switched off with why. */
export function RuleChip({ rule }: { rule: Pick<AutomationRule, "active" | "paused_reason"> }) {
  const text = useRuleStateText();
  const tone: StatusTone = rule.active
    ? "run"
    : rule.paused_reason === "failing" ||
        rule.paused_reason === "flood" ||
        rule.paused_reason === "owner"
      ? "stop"
      : "neutral";
  return (
    <StatusBadge tone={tone} data-testid="automation-chip">
      {text(rule.active, rule.paused_reason)}
    </StatusBadge>
  );
}

// ----- the run log -----

export function useRunStatus(): Record<AutomationRunStatus, [StatusTone, string]> {
  const { t } = useLingui();
  return {
    pending: ["warn", t`Waiting`],
    done: ["run", t`Done`],
    partial: ["warn", t`Partly done`],
    skipped: ["neutral", t`Skipped`],
    failed: ["stop", t`Failed`],
  };
}

/** The reason an action was skipped or failed, in words; a reason this build does not know is shown as it is. */
export function useReasonText(): (reason: string | null) => string {
  const { t } = useLingui();
  return (reason) => {
    if (reason === null) return "";
    if (reason.startsWith("owner_not_allowed: ")) {
      const why = reason.slice("owner_not_allowed: ".length);
      return t`its owner may not make this change (${why})`;
    }
    switch (reason) {
      case "record_closed":
        return t`the record is closed`;
      case "already_set":
        return t`already set`;
      case "already_higher":
        return t`already as high`;
      case "no_responsible":
        return t`the category has no responsible person`;
      case "not_at_site":
        return t`that person is not at this site`;
      case "already_helper":
        return t`that person is already a helper`;
      case "team_out_of_scope":
        return t`that team is not available for this site`;
      case "category_unknown":
        return t`that category is not available`;
      case "template_out_of_scope":
        return t`that template is not available for this site`;
      case "stop_has_work":
        return t`the stop already has a request or work order`;
      case "no_recipients":
        return t`nobody to tell`;
      case "webhook_unknown":
        return t`that webhook is gone`;
      case "webhook_out_of_site":
        return t`that webhook belongs to another site`;
      case "webhook_unavailable":
        return t`webhooks are not available`;
      case "action_not_for_record":
        return t`this action does not apply to this record`;
      case "record_gone":
        return t`the record is gone`;
      case "rule_off":
        return t`the rule was off`;
      case "owner_gone":
        return t`its owner can no longer make these changes`;
      case "rate_limited":
        return t`over the limit of 60 runs a minute, so it was skipped and is not tried again`;
      case "too_many_rules":
        return t`too many rules for one event`;
      case "no_longer_matches":
        return t`the record no longer matches the rule`;
      case "plan_invalid":
        return t`the rule could not be read`;
      default:
        return reason;
    }
  };
}

/** The first thing «Try on a record» found missing, in words. */
export function useWhyText(): (why: string) => string {
  const { t } = useLingui();
  const labels = useConditionLabels();
  return (why) => {
    switch (why) {
      case "site":
        return t`The record belongs to another site.`;
      case "owner_scope":
        return t`The rule's owner has no role at this record's site, so the rule does not work there.`;
      case "not_in_state":
        return t`The record is not in the state this rule waits for.`;
      case "before_rule":
        return t`The record entered that state before the rule began; a rule watches only what starts waiting after it.`;
      default: {
        const label = labels[why as AutomationConditionKey];
        return label ? t`The condition “${label}” does not hold for this record.` : why;
      }
    }
  };
}

// ----- the refusals of a save -----

/** The server's code for a field of a rule, in words. */
export function useRuleErrorText(): (code: string) => string {
  const { t } = useLingui();
  return (code) => {
    switch (code) {
      case "name_required":
        return t`Enter a name.`;
      case "name_too_long":
        return t`The name is too long.`;
      case "name_taken":
        return t`Another rule of this site already has that name.`;
      case "site_unknown":
        return t`Choose a site from the list.`;
      case "trigger_unknown":
        return t`Choose what starts the rule.`;
      case "after_out_of_range":
        return t`Enter a time between 5 and 43200 minutes.`;
      case "repeat_out_of_range":
        return t`Repeat every 5 to 43200 minutes, up to 1 to 10 times.`;
      case "condition_not_for_trigger":
        return t`This condition does not fit what starts the rule.`;
      case "too_many_ids":
        return t`Choose at most 20.`;
      case "asset_unknown":
        return t`Choose assets of this site.`;
      case "category_unknown":
        return t`Choose a category from the list.`;
      case "shift_needs_site":
        return t`A shift belongs to a site: choose a site first.`;
      case "shift_unknown":
        return t`Choose a shift of this site.`;
      case "actions_empty":
        return t`Add at least one action.`;
      case "too_many_actions":
        return t`A rule has at most 5 actions.`;
      case "action_not_for_trigger":
        return t`This action does not fit what starts the rule.`;
      case "duplicate_action":
        return t`Each action can be used once, except Notify.`;
      case "person_not_at_site":
        return t`Choose a person who works at this site.`;
      case "team_unknown":
        return t`Choose a team of this site, or of the whole organization.`;
      case "template_out_of_scope":
        return t`Choose a template of this site, or of the whole organization.`;
      case "due_out_of_range":
        return t`Enter a time between 15 and 43200 minutes.`;
      case "recipients_empty":
        return t`Add someone to tell.`;
      case "too_many_recipients":
        return t`Tell at most 10 recipients.`;
      case "note_too_long":
        return t`The note is too long (200 characters at most).`;
      case "note_placeholder": {
        const allowed = NOTE_PLACEHOLDERS.map((p) => `{${p}}`).join(", ");
        return t`The note may only use ${allowed}.`;
      }
      case "webhook_unknown":
        return t`Choose a webhook from the list.`;
      case "webhook_admin_only":
        return t`Only administrators can post to a webhook.`;
      default:
        return t`Check this field.`;
    }
  };
}

/** The words of a refusal that is not about one field. */
export function useRuleFormError(): (status: number, code: string, reason?: string) => string {
  const { t } = useLingui();
  return (status, code, reason) => {
    if (code === "too_many") {
      // 119.1: fifty rules for each site and fifty for all sites; the server names the scope.
      return reason === "org"
        ? t`There are already 50 rules for all sites. Delete one first.`
        : t`There are already 50 rules for this site. Delete one first.`;
    }
    if (status === 403) {
      if (reason === "org_wide_admin_only")
        return t`Only administrators can make a rule for all sites.`;
      if (reason === "webhook_admin_only") return t`Only administrators can post to a webhook.`;
      return t`You cannot change this rule.`;
    }
    if (status === 404) return t`That site or rule is not available to you.`;
    return t`The server refused the request (${code}).`;
  };
}

export function usePresetNames(): Record<PresetId, { name: string; hint: string }> {
  const { t } = useLingui();
  return {
    route: {
      name: t`Route requests`,
      hint: t`Fill the category of a request by its machine and tell the category's responsible person.`,
    },
    line_down: {
      name: t`Line is down`,
      hint: t`When a machine stops, make a work order from a template and tell the site's managers.`,
    },
    request_waits: {
      name: t`Request waits`,
      hint: t`Tell the site's managers when a request stays new for 30 minutes, again twice.`,
    },
    high_unassigned: {
      name: t`High priority unassigned`,
      hint: t`Tell the site's managers when a high or critical work order has no assignee for 15 minutes.`,
    },
  };
}
