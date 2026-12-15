// The rule editor (contracts §119.20): a dialog with selects, chips and numbers — no free code.
// **When** (an event, or a wait for N minutes and its repeats), **Where** (a site; administrators
// also all sites), **Only if** (the conditions of the trigger), **Then** (1–5 actions, the types the
// trigger allows), the name and On. The people, teams, templates and categories come from the
// replica in the site's scope; the webhooks from the admin API, for administrators. The errors of a
// refused save stand under their fields. A preset fills the form and nothing is saved (119.20).

import { Trans, useLingui } from "@lingui/react/macro";
import {
  AUTOMATION_ACTIONS_MAX,
  AUTOMATION_DUE_MAX,
  AUTOMATION_DUE_MIN,
  AUTOMATION_NAME_MAX,
  AUTOMATION_NOTE_MAX,
  AUTOMATION_NOTE_PLACEHOLDERS,
  AUTOMATION_RECIPIENTS_MAX,
  AUTOMATION_REPEAT_TIMES_MAX,
  AUTOMATION_WAIT_MAX,
  AUTOMATION_WAIT_MIN,
  type AutomationAction,
  type AutomationActionType,
  type AutomationConditionKey,
  type AutomationConditions,
  type AutomationRecipient,
  type AutomationRuleInput,
  DOWNTIME_REASONS,
  PRIORITIES,
  roleAt,
  roleAtLeast,
  WO_STATUSES,
  WO_TYPES,
} from "@lkup/schema";
import { Button, Dialog, Field, Input, Select, Textarea } from "@lkup/ui";
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useState } from "react";
import { useAdminApi } from "../../lib/admin.ts";
import {
  type AutomationRule,
  blankInput,
  inputOf,
  problemsOf,
  refusalReason,
  specOfValue,
  triggerFrom,
  triggersOfKind,
  triggerValueOf,
  useAutomationApi,
} from "../../lib/automations.ts";
import { useDowntimeReasonLabels } from "../../lib/downtime-hooks.ts";
import { useModules } from "../../lib/modules.ts";
import { useWoLabels } from "../../lib/work-orders.tsx";
import { fieldString, useActor, useLive, useRole } from "../../sync/replica.ts";
import { isSyncError } from "../../sync/transport.ts";
import {
  assetLabel,
  useActionLabels,
  useConditionLabels,
  useRecipientText,
  useRuleErrorText,
  useRuleFormError,
  useRuleNames,
  useTriggerLabels,
} from "./automation-parts.tsx";
import "./automations.css";

interface Choice {
  id: string;
  name: string;
}

const byName = (a: Choice, b: Choice): number =>
  a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1);

/** The webhooks an administrator may pick (the admin API; the list stays empty for anyone else). */
function useWebhookChoices(admin: boolean): Array<Choice & { site_id: string | null }> {
  const api = useAdminApi();
  const [hooks, setHooks] = useState<Array<Choice & { site_id: string | null }>>([]);
  useEffect(() => {
    if (!admin) return;
    let live = true;
    api
      .listWebhooks()
      .then((res) => {
        if (live) {
          setHooks(res.webhooks.map((w) => ({ id: w.id, name: w.name, site_id: w.site_id })));
        }
      })
      .catch(() => {
        // The list stays empty; the action's select says there is nothing to choose.
      });
    return () => {
      live = false;
    };
  }, [api, admin]);
  return hooks;
}

/** Live people with a membership at the site (any site for none), at least `minimum` there. */
function usePeopleAt(siteId: string | null, minimum: "viewer" | "technician"): Choice[] {
  const memberships = useLive("membership");
  const people = useLive("person");
  return useMemo(() => {
    const names = new Map(
      people
        .filter((p) => p.fields.deleted_at == null)
        .map((p) => [p.entity_id, fieldString(p, "name") ?? ""]),
    );
    const out = new Map<string, string>();
    for (const m of memberships) {
      const person = fieldString(m, "person_id");
      const role = fieldString(m, "role");
      if (!person || !names.has(person) || m.fields.deleted_at != null) continue;
      if (siteId !== null && m.fields.site_id !== siteId) continue;
      if (minimum === "technician" && !roleAtLeast(role as never, "technician")) continue;
      out.set(person, names.get(person) ?? "");
    }
    return [...out].map(([id, name]) => ({ id, name })).sort(byName);
  }, [memberships, people, siteId, minimum]);
}

type FieldErrors = Record<string, string>;

/** Chips with a remove button, one per chosen thing. */
function Chips({
  items,
  onRemove,
  testId,
}: {
  items: Array<{ key: string; label: string }>;
  onRemove: (key: string) => void;
  testId?: string;
}) {
  const { t } = useLingui();
  if (items.length === 0) return null;
  return (
    <ul className="automations__chips" data-testid={testId}>
      {items.map((item) => (
        <li key={item.key} className="automations__chip">
          <span>{item.label}</span>
          <button
            type="button"
            className="automations__chip-x"
            aria-label={t`Remove ${item.label}`}
            onClick={() => onRemove(item.key)}
          >
            ×
          </button>
        </li>
      ))}
    </ul>
  );
}

/** A group of checkboxes for a fixed list of values. */
function Checks<V extends string>({
  values,
  labels,
  chosen,
  onChange,
  testId,
}: {
  values: readonly V[];
  labels: Record<V, string>;
  chosen: readonly V[];
  onChange: (next: V[]) => void;
  testId: string;
}) {
  return (
    <ul className="automations__checks" data-testid={testId}>
      {values.map((v) => (
        <li key={v}>
          <label className="settings__check">
            <input
              type="checkbox"
              checked={chosen.includes(v)}
              onChange={(e) =>
                onChange(
                  e.target.checked
                    ? values.filter((x) => x === v || chosen.includes(x))
                    : chosen.filter((x) => x !== v),
                )
              }
              data-value={v}
            />
            {labels[v]}
          </label>
        </li>
      ))}
    </ul>
  );
}

const DEFAULTS: Record<AutomationActionType, () => AutomationAction> = {
  assign: () => ({ type: "assign", to: { person_id: "" } }),
  set_team: () => ({ type: "set_team", team_id: "" }),
  raise_priority: () => ({ type: "raise_priority", priority: "high" }),
  set_category: () => ({ type: "set_category", category_id: "" }),
  set_due: () => ({ type: "set_due", minutes: 60 }),
  create_work_order: () => ({ type: "create_work_order", template_id: "", assign_to: null }),
  notify: () => ({ type: "notify", to: [{ role: "site_managers" }], note: null }),
  post_webhook: () => ({ type: "post_webhook", webhook_id: "" }),
};

let keySeed = 0;
const nextKey = (): string => {
  keySeed += 1;
  return `k${keySeed}`;
};

/** The conditions of a rule as rows (a row exists even with nothing chosen yet). */
type Conditions = Partial<Record<AutomationConditionKey, string[] | string>>;

function rowsOf(c: AutomationConditions): Conditions {
  const out: Conditions = {};
  if (c.asset_ids) out.asset_ids = [...c.asset_ids];
  if (c.category_ids) out.category_ids = [...c.category_ids];
  if (c.priorities) out.priorities = [...c.priorities];
  if (c.wo_types) out.wo_types = [...c.wo_types];
  if (c.statuses) out.statuses = [...c.statuses];
  if (c.downtime_reasons) out.downtime_reasons = [...c.downtime_reasons];
  if (c.shift_id !== undefined && c.shift_id !== null) out.shift_id = c.shift_id;
  return out;
}

/**
 * The rule form. `rule` is the saved rule being edited, or null for a new one; `start` is the body
 * a new one begins from (a preset, or a copy). `onSaved` gets the saved rule.
 */
export function AutomationForm({
  rule,
  start,
  onClose,
  onSaved,
}: {
  rule: AutomationRule | null;
  start?: AutomationRuleInput | null;
  onClose: () => void;
  onSaved: (rule: AutomationRule) => void;
}) {
  const { t } = useLingui();
  const api = useAutomationApi();
  const ids = useId();
  const role = useRole();
  const actor = useActor();
  const admin = role === "admin";
  const names = useRuleNames();
  const modules = useModules();
  const triggerLabels = useTriggerLabels();
  const conditionLabels = useConditionLabels();
  const actionLabels = useActionLabels();
  const errorText = useRuleErrorText();
  const formError = useRuleFormError();
  const wo = useWoLabels();
  const reasons = useDowntimeReasonLabels();
  const recipientText = useRecipientText(names);

  const sites = useLive("site");
  const siteChoices = useMemo<Choice[]>(
    () =>
      sites
        .filter((s) => s.fields.deleted_at == null)
        .filter(
          (s) => admin || (actor !== null && roleAtLeast(roleAt(actor, s.entity_id), "manager")),
        )
        .map((s) => ({ id: s.entity_id, name: fieldString(s, "name") ?? "" }))
        .sort(byName),
    [sites, admin, actor],
  );

  // The form starts once: later replica changes must not reset what the person typed.
  const [initial] = useState<AutomationRuleInput>(() => {
    if (rule) return inputOf(rule);
    if (start) return start;
    return blankInput(admin ? null : (siteChoices[0]?.id ?? null));
  });

  const [name, setName] = useState(initial.name);
  const [siteId, setSiteId] = useState(
    initial.site_id ?? (admin ? "" : (siteChoices[0]?.id ?? "")),
  );
  const [active, setActive] = useState(initial.active);
  const [trigger, setTrigger] = useState<string>(triggerValueOf(initial.trigger));
  const wait = initial.trigger.kind === "wait" ? initial.trigger : null;
  const [after, setAfter] = useState(String(wait?.after_min ?? 30));
  const [repeat, setRepeat] = useState(wait?.repeat_min ? String(wait.repeat_min) : "");
  const [times, setTimes] = useState(wait?.repeat_min ? String(wait.repeat_max) : "2");
  const [conditions, setConditions] = useState<Conditions>(rowsOf(initial.conditions));
  const [actions, setActions] = useState<Array<{ key: string; action: AutomationAction }>>(
    initial.actions.map((action) => ({ key: nextKey(), action })),
  );
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);

  const spec = specOfValue(trigger);
  const scopeSite = siteId === "" ? null : siteId;
  const webhooks = useWebhookChoices(admin);

  // What the scope offers.
  const assets = useLive("asset");
  const assetChoices = useMemo<Choice[]>(
    () =>
      assets
        .filter(
          (a) =>
            a.fields.deleted_at == null && (scopeSite === null || a.fields.site_id === scopeSite),
        )
        .map((a) => ({
          id: a.entity_id,
          name: assetLabel(fieldString(a, "code"), fieldString(a, "name")),
        }))
        .sort(byName),
    [assets, scopeSite],
  );
  const categories = useLive("category");
  const categoryChoices = (scope: "work_order" | "part"): Choice[] =>
    categories
      .filter((c) => c.fields.deleted_at == null && c.fields.applies_to === scope)
      .map((c) => ({ id: c.entity_id, name: fieldString(c, "name") ?? "" }))
      .sort(byName);
  const teams = useLive("team");
  const teamChoices = useMemo<Choice[]>(
    () =>
      teams
        .filter((x) => x.fields.deleted_at == null)
        .filter((x) => {
          const s = fieldString(x, "site_id");
          return s === null || s === scopeSite;
        })
        .map((x) => ({ id: x.entity_id, name: fieldString(x, "name") ?? "" }))
        .sort(byName),
    [teams, scopeSite],
  );
  const templates = useLive("work_order_template");
  const templateChoices = useMemo<Choice[]>(
    () =>
      templates
        .filter((x) => x.fields.deleted_at == null)
        .filter((x) => {
          const s = fieldString(x, "site_id");
          return s === null || s === scopeSite;
        })
        .map((x) => ({ id: x.entity_id, name: fieldString(x, "name") ?? "" }))
        .sort(byName),
    [templates, scopeSite],
  );
  const shifts = useLive("shift");
  const shiftChoices = useMemo<Choice[]>(
    () =>
      scopeSite === null
        ? []
        : shifts
            .filter((x) => x.fields.deleted_at == null && x.fields.site_id === scopeSite)
            .map((x) => ({ id: x.entity_id, name: fieldString(x, "name") ?? "" }))
            .sort(byName),
    [shifts, scopeSite],
  );
  const assignees = usePeopleAt(scopeSite, "technician");
  const everyone = usePeopleAt(scopeSite, "viewer");
  const siteWebhooks = webhooks.filter(
    (w) => w.site_id === null || scopeSite === null || w.site_id === scopeSite,
  );

  // What a module that is off takes away (119.2): parts and purchase orders, teams, shifts. A rule that
  // already uses one keeps it in its own select, so the form never shows a value it cannot show.
  const allowedConditions = (spec?.conditions ?? []).filter(
    (c) => !(c in conditions) && (c !== "shift_id" || modules.shifts),
  );
  const usedTypes = new Set(actions.map((a) => a.action.type));
  // The trigger's actions (the webhook is the administrators'); each once, but Notify.
  const allowedTypes = (spec?.actions ?? []).filter(
    (type) => (type !== "post_webhook" || admin) && (type !== "set_team" || modules.teams),
  );
  const typesFor = (current: AutomationActionType): AutomationActionType[] =>
    (spec?.actions ?? []).filter(
      (type) =>
        type === current ||
        (allowedTypes.includes(type) && (type === "notify" || !usedTypes.has(type))),
    );
  const addableType = allowedTypes.find((type) => type === "notify" || !usedTypes.has(type));
  const canAddAction = actions.length < AUTOMATION_ACTIONS_MAX && addableType !== undefined;

  function pickTrigger(value: string): void {
    setTrigger(value);
    const next = specOfValue(value);
    if (!next) return;
    // What the new trigger does not allow goes, so the form never holds a body the server refuses.
    const allowed: readonly string[] = next.conditions;
    setConditions(
      (old) =>
        Object.fromEntries(Object.entries(old).filter(([k]) => allowed.includes(k))) as Conditions,
    );
    const types: readonly string[] = next.actions;
    setActions((old) => old.filter((a) => types.includes(a.action.type)));
  }

  function setAction(key: string, action: AutomationAction): void {
    setActions((old) => old.map((a) => (a.key === key ? { ...a, action } : a)));
  }

  const err = (path: string): string | undefined => errors[path];

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    const found: FieldErrors = {};
    const trimmed = name.trim();
    if (trimmed === "") found.name = t`Enter a name.`;
    const int = (text: string): number | null =>
      /^\d{1,6}$/.test(text.trim()) ? Number(text) : null;
    const afterMin = int(after);
    const repeatMin = repeat.trim() === "" ? null : int(repeat);
    const repeatTimes = int(times);
    if (spec?.kind === "wait") {
      if (afterMin === null || afterMin < AUTOMATION_WAIT_MIN || afterMin > AUTOMATION_WAIT_MAX) {
        found["trigger.after_min"] = errorText("after_out_of_range");
      }
      if (repeat.trim() !== "") {
        if (
          repeatMin === null ||
          repeatMin < AUTOMATION_WAIT_MIN ||
          repeatMin > AUTOMATION_WAIT_MAX
        ) {
          found["trigger.repeat_min"] = errorText("repeat_out_of_range");
        } else if (
          repeatTimes === null ||
          repeatTimes < 1 ||
          repeatTimes > AUTOMATION_REPEAT_TIMES_MAX
        ) {
          found["trigger.repeat_max"] = errorText("repeat_out_of_range");
        }
      }
    }
    const built = triggerFrom(trigger, {
      after: afterMin ?? 0,
      repeat: repeatMin,
      times: repeatTimes ?? 0,
    });
    if (!built) found.trigger = errorText("trigger_unknown");
    const body: AutomationConditions = {};
    for (const [key, value] of Object.entries(conditions) as Array<
      [AutomationConditionKey, string[] | string]
    >) {
      if (key === "shift_id") {
        if (typeof value !== "string" || value === "")
          found["conditions.shift_id"] = errorText("shift_unknown");
        else body.shift_id = value;
        continue;
      }
      if (!Array.isArray(value) || value.length === 0) {
        found[`conditions.${key}`] = t`Choose at least one, or remove this condition.`;
        continue;
      }
      (body as Record<string, unknown>)[key] = value;
    }
    if (actions.length === 0) found.actions = errorText("actions_empty");
    actions.forEach(({ action }, i) => {
      const at = `actions.${i}`;
      switch (action.type) {
        case "assign":
          if ("person_id" in action.to && action.to.person_id === "")
            found[`${at}.to`] = errorText("person_not_at_site");
          break;
        case "set_team":
          if (action.team_id === "") found[`${at}.team_id`] = errorText("team_unknown");
          break;
        case "set_category":
          if (action.category_id === "") found[`${at}.category_id`] = errorText("category_unknown");
          break;
        case "set_due":
          if (
            !Number.isInteger(action.minutes) ||
            action.minutes < AUTOMATION_DUE_MIN ||
            action.minutes > AUTOMATION_DUE_MAX
          ) {
            found[`${at}.minutes`] = errorText("due_out_of_range");
          }
          break;
        case "create_work_order":
          if (action.template_id === "")
            found[`${at}.template_id`] = errorText("template_out_of_scope");
          break;
        case "notify":
          if (action.to.length === 0) found[`${at}.to`] = errorText("recipients_empty");
          break;
        case "post_webhook":
          if (action.webhook_id === "") found[`${at}.webhook_id`] = errorText("webhook_unknown");
          break;
        default:
          break;
      }
    });
    setErrors(found);
    if (Object.keys(found).length > 0 || !built) return;
    const input: AutomationRuleInput = {
      name: trimmed,
      site_id: scopeSite,
      active,
      trigger: built,
      conditions: body,
      actions: actions.map(({ action }) =>
        action.type === "notify" && action.note !== null && action.note.trim() === ""
          ? { ...action, note: null }
          : action,
      ),
    };
    setBusy(true);
    try {
      const saved = rule ? await api.update(rule.id, input) : await api.create(input);
      onSaved(saved);
    } catch (e) {
      const problems = problemsOf(e);
      if (problems.length > 0) {
        const next: FieldErrors = {};
        for (const p of problems) next[p.path === "" ? "form" : p.path] = errorText(p.code);
        setErrors(next);
      } else if (isSyncError(e)) {
        const reason = refusalReason(e);
        setErrors({ form: formError(e.status, e.code, reason) });
      } else {
        setErrors({ form: t`Could not reach the server. Check the connection and try again.` });
      }
    } finally {
      setBusy(false);
    }
  }

  // ----- the pieces of the form -----

  const choiceSelect = (
    id: string,
    value: string,
    choices: Choice[],
    onChange: (v: string) => void,
    empty: string,
    testId: string,
  ) => (
    <Select id={id} value={value} onChange={(e) => onChange(e.target.value)} data-testid={testId}>
      <option value="">{empty}</option>
      {choices.map((c) => (
        <option key={c.id} value={c.id}>
          {c.name}
        </option>
      ))}
      {value !== "" && !choices.some((c) => c.id === value) ? (
        <option value={value}>{t`Not available here`}</option>
      ) : null}
    </Select>
  );

  const addTo = (key: "asset_ids" | "category_ids", id: string): void => {
    if (id === "") return;
    setConditions((old) => {
      const list = Array.isArray(old[key]) ? (old[key] as string[]) : [];
      return list.includes(id) ? old : { ...old, [key]: [...list, id] };
    });
  };
  const removeFrom = (key: "asset_ids" | "category_ids", id: string): void => {
    setConditions((old) => ({
      ...old,
      [key]: (Array.isArray(old[key]) ? (old[key] as string[]) : []).filter((x) => x !== id),
    }));
  };

  function conditionRow(key: AutomationConditionKey) {
    const value = conditions[key];
    const list = Array.isArray(value) ? value : [];
    const at = `conditions.${key}`;
    const id = `${ids}-c-${key}`;
    let control: ReactNode = null;
    switch (key) {
      case "asset_ids":
        control = (
          <>
            <Chips
              items={list.map((a) => ({ key: a, label: names.assets.get(a) ?? t`Unknown asset` }))}
              onRemove={(a) => removeFrom("asset_ids", a)}
              testId="automation-assets"
            />
            {choiceSelect(
              id,
              "",
              assetChoices.filter((a) => !list.includes(a.id)),
              (v) => addTo("asset_ids", v),
              t`Add an asset…`,
              "automation-asset-add",
            )}
            <p className="ui-muted automations__hint">
              <Trans>Counts the asset and everything under it.</Trans>
            </p>
          </>
        );
        break;
      case "category_ids": {
        const scope = spec?.entity === "part" ? "part" : "work_order";
        control = (
          <>
            <Chips
              items={list.map((c) => ({
                key: c,
                label: names.categories.get(c) ?? t`Unknown category`,
              }))}
              onRemove={(c) => removeFrom("category_ids", c)}
            />
            {choiceSelect(
              id,
              "",
              categoryChoices(scope).filter((c) => !list.includes(c.id)),
              (v) => addTo("category_ids", v),
              t`Add a category…`,
              "automation-category-add",
            )}
          </>
        );
        break;
      }
      case "priorities":
        control = (
          <Checks
            values={PRIORITIES}
            labels={wo.priority}
            chosen={list as never}
            onChange={(next) => setConditions((old) => ({ ...old, priorities: next }))}
            testId="automation-priorities"
          />
        );
        break;
      case "wo_types":
        control = (
          <Checks
            values={WO_TYPES}
            labels={wo.type}
            chosen={list as never}
            onChange={(next) => setConditions((old) => ({ ...old, wo_types: next }))}
            testId="automation-types"
          />
        );
        break;
      case "statuses":
        control = (
          <Checks
            values={WO_STATUSES}
            labels={wo.status}
            chosen={list as never}
            onChange={(next) => setConditions((old) => ({ ...old, statuses: next }))}
            testId="automation-statuses"
          />
        );
        break;
      case "downtime_reasons":
        control = (
          <Checks
            values={DOWNTIME_REASONS}
            labels={reasons}
            chosen={list as never}
            onChange={(next) => setConditions((old) => ({ ...old, downtime_reasons: next }))}
            testId="automation-reasons"
          />
        );
        break;
      case "shift_id":
        control = choiceSelect(
          id,
          typeof value === "string" ? value : "",
          shiftChoices,
          (v) => setConditions((old) => ({ ...old, shift_id: v })),
          scopeSite === null ? t`Choose a site first` : t`Choose a shift`,
          "automation-shift",
        );
        break;
    }
    return (
      <div key={key} className="automations__row" data-testid={`automation-condition-${key}`}>
        <div className="automations__row-head">
          <strong>{conditionLabels[key]}</strong>
          <Button
            size="sm"
            onClick={() =>
              setConditions(
                (old) =>
                  Object.fromEntries(Object.entries(old).filter(([k]) => k !== key)) as Conditions,
              )
            }
          >
            <Trans>Remove</Trans>
          </Button>
        </div>
        {control}
        {err(at) ? (
          <p className="ui-field__error" role="alert">
            {err(at)}
          </p>
        ) : null}
      </div>
    );
  }

  function recipientOptions(current: AutomationRecipient[]) {
    const has = (pred: (r: AutomationRecipient) => boolean): boolean => current.some(pred);
    return (
      <>
        <option value="">{t`Add someone to tell…`}</option>
        {!has((r) => "role" in r) ? (
          <option value="role:site_managers">{t`The site's managers`}</option>
        ) : null}
        {!has((r) => "assignee" in r) && spec?.entity === "work_order" ? (
          <option value="assignee">{t`The assignee and helpers`}</option>
        ) : null}
        {!has((r) => "category_responsible" in r) ? (
          <option value="category_responsible">{t`The category's responsible person`}</option>
        ) : null}
        {modules.teams && teamChoices.length > 0 ? (
          <optgroup label={t`Teams`}>
            {teamChoices
              .filter((x) => !has((r) => "team_id" in r && r.team_id === x.id))
              .map((x) => (
                <option key={x.id} value={`team:${x.id}`}>
                  {x.name}
                </option>
              ))}
          </optgroup>
        ) : null}
        <optgroup label={t`People`}>
          {everyone
            .filter((x) => !has((r) => "person_id" in r && r.person_id === x.id))
            .map((x) => (
              <option key={x.id} value={`person:${x.id}`}>
                {x.name}
              </option>
            ))}
        </optgroup>
      </>
    );
  }

  function recipientFromValue(value: string): AutomationRecipient | null {
    if (value === "role:site_managers") return { role: "site_managers" };
    if (value === "assignee") return { assignee: true };
    if (value === "category_responsible") return { category_responsible: true };
    if (value.startsWith("team:")) return { team_id: value.slice(5) };
    if (value.startsWith("person:")) return { person_id: value.slice(7) };
    return null;
  }

  const recipientKey = (r: AutomationRecipient): string =>
    "person_id" in r
      ? `person:${r.person_id}`
      : "team_id" in r
        ? `team:${r.team_id}`
        : "role" in r
          ? "role:site_managers"
          : "assignee" in r
            ? "assignee"
            : "category_responsible";

  function actionRow(key: string, action: AutomationAction, i: number) {
    const at = `actions.${i}`;
    const id = `${ids}-a-${key}`;
    const set = (next: AutomationAction): void => setAction(key, next);
    let control: ReactNode = null;
    switch (action.type) {
      case "assign": {
        const responsible = "category_responsible" in action.to;
        control = (
          <>
            <Select
              aria-label={t`Assign to`}
              value={responsible ? "responsible" : "person"}
              onChange={(e) =>
                set({
                  type: "assign",
                  to:
                    e.target.value === "responsible"
                      ? { category_responsible: true }
                      : { person_id: "" },
                })
              }
              data-testid="automation-assign-mode"
            >
              <option value="person">{t`A person`}</option>
              <option value="responsible">{t`The category's responsible person`}</option>
            </Select>
            {"person_id" in action.to
              ? choiceSelect(
                  id,
                  action.to.person_id,
                  assignees,
                  (v) => set({ type: "assign", to: { person_id: v } }),
                  t`Choose a person`,
                  "automation-assign-person",
                )
              : null}
          </>
        );
        break;
      }
      case "set_team":
        control = choiceSelect(
          id,
          action.team_id,
          teamChoices,
          (v) => set({ type: "set_team", team_id: v }),
          t`Choose a team`,
          "automation-team",
        );
        break;
      case "raise_priority":
        control = (
          <Select
            id={id}
            value={action.priority}
            onChange={(e) => set({ type: "raise_priority", priority: e.target.value as never })}
            data-testid="automation-priority"
          >
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {wo.priority[p]}
              </option>
            ))}
          </Select>
        );
        break;
      case "set_category":
        control = choiceSelect(
          id,
          action.category_id,
          categoryChoices("work_order"),
          (v) => set({ type: "set_category", category_id: v }),
          t`Choose a category`,
          "automation-set-category",
        );
        break;
      case "set_due":
        control = (
          <div className="automations__inline">
            <Input
              id={id}
              inputMode="numeric"
              value={String(action.minutes)}
              onChange={(e) =>
                set({ type: "set_due", minutes: Number(e.target.value.replace(/\D/g, "")) })
              }
              data-testid="automation-due"
            />
            <span>
              <Trans>minutes from now</Trans>
            </span>
          </div>
        );
        break;
      case "create_work_order":
        control = (
          <>
            {choiceSelect(
              id,
              action.template_id,
              templateChoices,
              (v) => set({ ...action, template_id: v }),
              t`Choose a template`,
              "automation-template",
            )}
            <Select
              aria-label={t`Assign it to`}
              value={action.assign_to?.person_id ?? ""}
              onChange={(e) =>
                set({
                  ...action,
                  assign_to: e.target.value === "" ? null : { person_id: e.target.value },
                })
              }
              data-testid="automation-wo-assignee"
            >
              <option value="">{t`Leave it unassigned`}</option>
              {assignees.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </>
        );
        break;
      case "notify":
        control = (
          <>
            <Chips
              items={action.to.map((r) => ({ key: recipientKey(r), label: recipientText(r) }))}
              onRemove={(k) =>
                set({ ...action, to: action.to.filter((r) => recipientKey(r) !== k) })
              }
              testId="automation-recipients"
            />
            {action.to.length < AUTOMATION_RECIPIENTS_MAX ? (
              <Select
                aria-label={t`Add someone to tell`}
                value=""
                onChange={(e) => {
                  const next = recipientFromValue(e.target.value);
                  if (next) set({ ...action, to: [...action.to, next] });
                }}
                data-testid="automation-recipient-add"
              >
                {recipientOptions(action.to)}
              </Select>
            ) : null}
            <Field
              label={t`Note`}
              htmlFor={`${id}-note`}
              hint={t`Optional, up to ${noteMax} characters. You can use ${placeholders}.`}
              error={err(`${at}.note`)}
            >
              <Textarea
                id={`${id}-note`}
                rows={2}
                maxLength={AUTOMATION_NOTE_MAX}
                value={action.note ?? ""}
                onChange={(e) =>
                  set({ ...action, note: e.target.value === "" ? null : e.target.value })
                }
                data-testid="automation-note"
              />
            </Field>
          </>
        );
        break;
      case "post_webhook":
        control = choiceSelect(
          id,
          action.webhook_id,
          siteWebhooks,
          (v) => set({ type: "post_webhook", webhook_id: v }),
          t`Choose a webhook`,
          "automation-webhook",
        );
        break;
    }
    const messages = Object.entries(errors).filter(
      ([path]) => path === at || (path.startsWith(`${at}.`) && !path.endsWith(".note")),
    );
    return (
      <div key={key} className="automations__row" data-testid="automation-action">
        <div className="automations__row-head">
          <Select
            aria-label={t`Action`}
            value={action.type}
            onChange={(e) => set(DEFAULTS[e.target.value as AutomationActionType]())}
            data-testid="automation-action-type"
          >
            {typesFor(action.type).map((type) => (
              <option key={type} value={type}>
                {actionLabels[type]}
              </option>
            ))}
          </Select>
          <Button size="sm" onClick={() => setActions((old) => old.filter((a) => a.key !== key))}>
            <Trans>Remove</Trans>
          </Button>
        </div>
        {control}
        {messages.map(([path, text]) => (
          <p key={path} className="ui-field__error" role="alert">
            {text}
          </p>
        ))}
      </div>
    );
  }

  // A refusal about something the form does not show (a condition that was removed): said below.
  const shownPaths = new Set([
    "name",
    "site_id",
    "trigger",
    "trigger.event",
    "trigger.kind",
    "trigger.after_min",
    "trigger.repeat_min",
    "trigger.repeat_max",
    "actions",
    "form",
  ]);
  const isShown = (path: string): boolean => {
    if (shownPaths.has(path)) return true;
    const condition = /^conditions\.([a-z_]+)$/.exec(path)?.[1];
    if (condition !== undefined) return condition in conditions;
    const action = /^actions\.(\d+)(\.|$)/.exec(path)?.[1];
    return action !== undefined && Number(action) < actions.length;
  };
  const orphans = Object.entries(errors).filter(([path]) => !isShown(path));
  const placeholders = AUTOMATION_NOTE_PLACEHOLDERS.map((p) => `{${p}}`).join(" ");
  const noteMax = AUTOMATION_NOTE_MAX;
  // The Parts module also carries the stock alert and the purchase order wait.
  const shownTrigger = (name: string): boolean =>
    modules.parts ||
    (name !== "part.below_min" && name !== "purchase_order.submitted") ||
    spec?.name === name;
  const eventSpecs = triggersOfKind("event").filter((x) => shownTrigger(x.name));
  const waitSpecs = triggersOfKind("wait").filter((x) => shownTrigger(x.name));

  return (
    <Dialog
      title={rule ? t`Edit rule` : t`New rule`}
      closeLabel={t`Cancel`}
      onClose={onClose}
      busy={busy}
      className="automations__dialog"
      data-testid="automation-form"
      actions={
        <>
          <Button
            variant="primary"
            type="submit"
            form={`${ids}-form`}
            disabled={busy}
            data-testid="automation-save"
          >
            {rule ? <Trans>Save</Trans> : <Trans>Add rule</Trans>}
          </Button>
          <Button onClick={onClose} disabled={busy}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <form id={`${ids}-form`} onSubmit={(e) => void submit(e)} noValidate>
        <fieldset className="automations__section">
          <legend>
            <Trans>When</Trans>
          </legend>
          <Field
            label={t`What starts it`}
            htmlFor={`${ids}-trigger`}
            error={err("trigger") ?? err("trigger.event") ?? err("trigger.kind")}
          >
            <Select
              id={`${ids}-trigger`}
              value={trigger}
              onChange={(e) => pickTrigger(e.target.value)}
              data-testid="automation-trigger"
            >
              <optgroup label={t`Events`}>
                {eventSpecs.map((s) => (
                  <option key={s.name} value={`event:${s.name}`}>
                    {triggerLabels[s.name]}
                  </option>
                ))}
              </optgroup>
              <optgroup label={t`Waits`}>
                {waitSpecs.map((s) => (
                  <option key={s.name} value={`wait:${s.name}`}>
                    {triggerLabels[s.name]}
                  </option>
                ))}
              </optgroup>
            </Select>
          </Field>
          {spec?.kind === "wait" ? (
            <div className="automations__waits" data-testid="automation-waits">
              <Field
                label={t`for (minutes)`}
                htmlFor={`${ids}-after`}
                error={err("trigger.after_min")}
              >
                <Input
                  id={`${ids}-after`}
                  inputMode="numeric"
                  value={after}
                  onChange={(e) => setAfter(e.target.value)}
                  data-testid="automation-after"
                />
              </Field>
              <Field
                label={t`Repeat every (minutes)`}
                htmlFor={`${ids}-repeat`}
                hint={t`Leave empty not to repeat.`}
                error={err("trigger.repeat_min")}
              >
                <Input
                  id={`${ids}-repeat`}
                  inputMode="numeric"
                  value={repeat}
                  onChange={(e) => setRepeat(e.target.value)}
                  data-testid="automation-repeat"
                />
              </Field>
              {repeat.trim() !== "" ? (
                <Field
                  label={t`up to (times)`}
                  htmlFor={`${ids}-times`}
                  error={err("trigger.repeat_max")}
                >
                  <Input
                    id={`${ids}-times`}
                    inputMode="numeric"
                    value={times}
                    onChange={(e) => setTimes(e.target.value)}
                    data-testid="automation-times"
                  />
                </Field>
              ) : null}
              <p className="ui-muted automations__hint">
                <Trans>Watches what starts waiting from now on.</Trans>
              </p>
            </div>
          ) : null}
        </fieldset>

        <fieldset className="automations__section">
          <legend>
            <Trans>Where</Trans>
          </legend>
          <Field label={t`Site`} htmlFor={`${ids}-site`} error={err("site_id")}>
            <Select
              id={`${ids}-site`}
              value={siteId}
              onChange={(e) => setSiteId(e.target.value)}
              data-testid="automation-site"
            >
              {admin ? <option value="">{t`All sites`}</option> : null}
              {siteChoices.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </Field>
        </fieldset>

        <fieldset className="automations__section">
          <legend>
            <Trans>Only if</Trans>
          </legend>
          {(Object.keys(conditions) as AutomationConditionKey[]).map(conditionRow)}
          {allowedConditions.length > 0 ? (
            <Select
              aria-label={t`Add condition`}
              value=""
              onChange={(e) => {
                const key = e.target.value as AutomationConditionKey;
                if (key) setConditions((old) => ({ ...old, [key]: key === "shift_id" ? "" : [] }));
              }}
              data-testid="automation-condition-add"
            >
              <option value="">{t`Add condition`}</option>
              {allowedConditions.map((key) => (
                <option key={key} value={key}>
                  {conditionLabels[key]}
                </option>
              ))}
            </Select>
          ) : null}
        </fieldset>

        <fieldset className="automations__section">
          <legend>
            <Trans>Then</Trans>
          </legend>
          {actions.map(({ key, action }, i) => actionRow(key, action, i))}
          {err("actions") ? (
            <p className="ui-field__error" role="alert">
              {err("actions")}
            </p>
          ) : null}
          {canAddAction && addableType ? (
            <Button
              size="sm"
              onClick={() =>
                setActions((old) => [...old, { key: nextKey(), action: DEFAULTS[addableType]() }])
              }
              data-testid="automation-action-add"
            >
              <Trans>Add action</Trans>
            </Button>
          ) : null}
        </fieldset>

        <Field label={t`Name`} htmlFor={`${ids}-name`} error={err("name")}>
          <Input
            id={`${ids}-name`}
            value={name}
            maxLength={AUTOMATION_NAME_MAX}
            onChange={(e) => setName(e.target.value)}
            data-testid="automation-name"
          />
        </Field>
        <label className="settings__check">
          <input
            type="checkbox"
            checked={active}
            onChange={(e) => setActive(e.target.checked)}
            data-testid="automation-active"
          />
          <Trans context="automation rule">On</Trans>
        </label>
        {orphans.map(([path, text]) => (
          <p key={path} className="ui-field__error" role="alert">
            {text}
          </p>
        ))}
        {err("form") ? (
          <p className="ui-field__error" role="alert" data-testid="automation-form-error">
            {err("form")}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
