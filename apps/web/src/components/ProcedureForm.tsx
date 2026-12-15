// The procedure form (contracts §53), shared by `/procedures/new` and `/procedures/:id`: title, site
// ("All sites" = org-wide, only for whoever may write one), description and the checklist editor
// the PM form uses (sections, signatures, conditional items). The page decides what a submit
// writes (a create, or a patch of the changed fields with the next checklist version).
// Contracts §59.2: while PM schedules or open work orders use the procedure its Site is locked,
// with a hint and Make a copy; a procedure not in use may move, but Save asks first, naming the
// sites whose pickers lose it.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  type Actor,
  CHECK_MISSED_MIN_DEFAULT,
  CHECK_MISSED_MIN_MAX,
  CHECK_MISSED_MIN_MIN,
  CHECK_MOMENTS,
  CHECKLIST_ITEMS_MAX,
  type ChecklistItem,
  type ChecklistItemKind,
  type CheckMoment,
  canWrite,
  UNIT_MAX,
} from "@lkup/schema";
import type { ProcedureUse } from "@lkup/sync";
import { Button, Dialog, Field, Input, Select, Textarea } from "@lkup/ui";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { ITEM_LABEL_MAX, newItem } from "../lib/pm.ts";
import {
  checkProcedureForm,
  hasProcedureErrors,
  momentsInOrder,
  PROCEDURE_DESCRIPTION_MAX,
  PROCEDURE_TITLE_MAX,
  type ProcedureFormErrors,
  type ProcedureFormProblem,
  type ProcedureFormValues,
  sitesLosing,
} from "../lib/procedures.ts";
import { fieldString, useLive } from "../sync/replica.ts";
import { ChecklistEditor } from "./ChecklistEditor.tsx";

function useProblemText(): (problem: ProcedureFormProblem) => string {
  const { t } = useLingui();
  const text: Record<ProcedureFormProblem, string> = {
    title_required: t`Give the procedure a title.`,
    title_too_long: t`The title is at most ${PROCEDURE_TITLE_MAX} characters.`,
    description_too_long: t`The description is at most ${PROCEDURE_DESCRIPTION_MAX} characters.`,
    items_required: t`Add at least one item to check.`,
    too_many_items: t`A checklist has at most ${CHECKLIST_ITEMS_MAX} items.`,
    item_label_required: t`Say what to check, or remove the item.`,
    item_label_too_long: t`An item is at most ${ITEM_LABEL_MAX} characters.`,
    item_unit_too_long: t`A unit is at most ${UNIT_MAX} characters.`,
    item_limits_invalid: t`The minimum is above the maximum.`,
    missed_min_invalid: t`Minutes: a whole number from ${CHECK_MISSED_MIN_MIN} to ${CHECK_MISSED_MIN_MAX}.`,
  };
  return (problem) => text[problem];
}

/** The editor's line for a moment (contracts §171.2); N shows in the shift end's. */
function useMomentLabels(minutes: number): Record<CheckMoment, string> {
  const { t } = useLingui();
  return {
    shift_start: t`At shift start`,
    shift_end: t`At shift end (in its last ${minutes} min)`,
    washdown_done: t`After washdown`,
    after_stop: t`After a stop (15 min or longer)`,
  };
}

/** What the minutes box holds: a number, or null when it is empty (the default, 60). */
function minutesOf(text: string): number | null {
  if (text.trim() === "") return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function signature(values: ProcedureFormValues): string {
  return JSON.stringify(values);
}

/** The sites this person may put a procedure on: `""` (All sites) when they may write org-wide. */
function useSiteChoices(actor: Actor | null, current: string) {
  const sites = useLive("site");
  const orgWide = actor !== null && canWrite(actor, "procedure", "create", { site_id: null }).ok;
  const own = sites
    .filter(
      (s) =>
        s.entity_id === current ||
        (actor !== null && canWrite(actor, "procedure", "create", { site_id: s.entity_id }).ok),
    )
    .map((s) => ({ id: s.entity_id, label: fieldString(s, "name") ?? s.entity_id }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const names = new Map(sites.map((s) => [s.entity_id, fieldString(s, "name") ?? s.entity_id]));
  return { orgWide, own, names };
}

export function ProcedureForm({
  actor,
  initial,
  submitLabel,
  cancelTo,
  onSubmit,
  onEdit,
  status,
  inUse,
  copyTo,
}: {
  actor: Actor | null;
  initial: ProcedureFormValues;
  submitLabel: string;
  cancelTo?: string;
  onSubmit: (values: ProcedureFormValues, before: ProcedureFormValues) => Promise<void>;
  onEdit?: () => void;
  status?: ReactNode;
  /**
   * An existing procedure (contracts §59.2): what uses it — anything keeps its Site locked; a
   * change of the site of one not in use asks first. Absent on a new procedure.
   */
  inUse?: ProcedureUse;
  /** Where Make a copy leads while the Site is locked. */
  copyTo?: string;
}) {
  const { t } = useLingui();
  const problemText = useProblemText();
  const ids = {
    title: useId(),
    site: useId(),
    description: useId(),
    check: useId(),
    kind: useId(),
    when: useId(),
  };
  const [base, setBase] = useState(initial);
  const [values, setValues] = useState(initial);
  const momentLabels = useMomentLabels(values.check_missed_min ?? CHECK_MISSED_MIN_DEFAULT);
  const [errors, setErrors] = useState<ProcedureFormErrors>({ fields: {}, items: {} });
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [focusItem, setFocusItem] = useState<string | null>(null);
  const itemInputs = useRef(new Map<string, HTMLInputElement>());
  const { orgWide, own, names } = useSiteChoices(actor, initial.site_id);
  const [confirming, setConfirming] = useState(false);
  const siteLocked = inUse !== undefined && inUse.schedules + inUse.workOrders > 0;

  // The record moved on (a sync) while nothing was typed: follow it.
  // Not on mount: the state already holds it, and React runs this after the commit, so an input
  // made in between would be overwritten.
  const dirty = signature(values) !== signature(base);
  const initialSig = signature(initial);
  const followed = useRef(initialSig);
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow the record only when it changes
  useEffect(() => {
    if (followed.current === initialSig) return;
    followed.current = initialSig;
    if (!dirty) {
      setBase(initial);
      setValues(initial);
    }
  }, [initialSig]);

  useEffect(() => {
    if (!focusItem) return;
    itemInputs.current.get(focusItem)?.focus();
    setFocusItem(null);
  }, [focusItem]);

  function change(next: (v: ProcedureFormValues) => ProcedureFormValues): void {
    setValues(next);
    setFailure(null);
    onEdit?.();
  }

  function set<K extends keyof ProcedureFormValues>(key: K, value: ProcedureFormValues[K]): void {
    change((v) => ({ ...v, [key]: value }));
    setErrors((e) => ({ ...e, fields: { ...e.fields, [key]: undefined } }));
  }

  function setItems(items: ChecklistItem[]): void {
    change((v) => ({ ...v, items }));
    setErrors((e) => ({ ...e, fields: { ...e.fields, items: undefined } }));
  }

  function addItem(kind: ChecklistItemKind): void {
    const item = newItem(kind);
    setItems([...values.items, item]);
    setFocusItem(item.id);
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const found = checkProcedureForm(values);
    setErrors(found);
    if (hasProcedureErrors(found)) return;
    // Contracts §59.2: a move of an existing procedure asks first.
    if (inUse !== undefined && values.site_id !== base.site_id) {
      setConfirming(true);
      return;
    }
    await save();
  }

  async function save(): Promise<void> {
    setConfirming(false);
    setBusy(true);
    setFailure(null);
    try {
      await onSubmit(values, base);
      setBase(values);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setFailure(
        message === "not_allowed" ? t`You are not allowed to change these fields.` : message,
      );
    } finally {
      setBusy(false);
    }
  }

  const err = (key: keyof ProcedureFormValues) => {
    const problem = errors.fields[key];
    return problem ? problemText(problem) : undefined;
  };

  return (
    <form
      className="settings__form wo-form pm-form"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={t`Procedure`}
      data-testid="procedure-form"
    >
      <Field label={t`Title`} htmlFor={ids.title} error={err("title")} className="wo-form__wide">
        <Input
          id={ids.title}
          value={values.title}
          invalid={errors.fields.title !== undefined}
          maxLength={PROCEDURE_TITLE_MAX}
          placeholder={t`What it is for, e.g. Guard check before start-up`}
          onChange={(e) => set("title", e.target.value)}
          disabled={busy}
          autoComplete="off"
        />
      </Field>
      <Field
        label={t`Site`}
        htmlFor={ids.site}
        hint={
          siteLocked && inUse ? (
            <span data-testid="procedure-site-locked">
              <Trans>
                Used by{" "}
                <Plural value={inUse.schedules} one="# PM schedule" other="# PM schedules" /> and{" "}
                <Plural
                  value={inUse.workOrders}
                  one="# open work order"
                  other="# open work orders"
                />
                . Make a copy to use it on another site.
              </Trans>{" "}
              {copyTo ? (
                <Link
                  to={copyTo}
                  className="ui-btn ui-btn--secondary ui-btn--sm"
                  data-testid="procedure-copy"
                >
                  {t`Make a copy`}
                </Link>
              ) : null}
            </span>
          ) : values.site_id === "" ? (
            t`Every site's technicians see it.`
          ) : undefined
        }
      >
        <Select
          id={ids.site}
          value={values.site_id}
          onChange={(e) => set("site_id", e.target.value)}
          disabled={busy || siteLocked}
        >
          {orgWide || values.site_id === "" ? <option value="">{t`All sites`}</option> : null}
          {own.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        label={t`Description`}
        htmlFor={ids.description}
        optional={t`optional`}
        error={err("description")}
        className="wo-form__wide"
      >
        <Textarea
          id={ids.description}
          value={values.description}
          invalid={errors.fields.description !== undefined}
          rows={3}
          onChange={(e) => set("description", e.target.value)}
          disabled={busy}
        />
      </Field>

      {/* Contracts §170.2: what lets the site's operators read the procedure and answer it from the scan. */}
      <div className="wo-form__wide procedure-form__check">
        <label
          className="settings__check"
          htmlFor={ids.check}
          data-testid="procedure-operator-check"
        >
          <input
            id={ids.check}
            type="checkbox"
            checked={values.operator_check}
            disabled={busy}
            aria-describedby={`${ids.check}-hint`}
            onChange={(e) => set("operator_check", e.target.checked)}
          />
          <Trans>Operator check</Trans>
        </label>
        <p id={`${ids.check}-hint`} className="ui-muted procedure-form__hint">
          <Trans>
            Operators of the site see it and answer it from the scan. Only Yes / No and number items
            are asked.
          </Trans>
        </p>
      </div>

      {/* Contracts §172.2: what the procedure is used as — the machine's check, or a washdown checklist. */}
      {values.operator_check ? (
        <fieldset
          className="wo-form__wide procedure-form__kind"
          aria-describedby={`${ids.kind}-hint`}
          data-testid="procedure-check-kind"
        >
          <legend className="ui-label">
            <Trans>Use it as</Trans>
          </legend>
          <label className="settings__check">
            <input
              type="radio"
              name={ids.kind}
              checked={values.check_kind !== "washdown"}
              disabled={busy}
              onChange={() => set("check_kind", null)}
              data-testid="check-kind-check"
            />
            <Trans>The machine's check</Trans>
          </label>
          <label className="settings__check">
            <input
              type="radio"
              name={ids.kind}
              checked={values.check_kind === "washdown"}
              disabled={busy}
              onChange={() => set("check_kind", "washdown")}
              data-testid="check-kind-washdown"
            />
            <Trans>A washdown checklist</Trans>
          </label>
          <p id={`${ids.kind}-hint`} className="ui-muted procedure-form__hint">
            <Trans>
              The crew answers it at the machine on Washdown done. Every No goes to the mechanics as
              a remark.
            </Trans>
          </p>
        </fieldset>
      ) : null}

      {/* Contracts §171.2: when the check is asked besides by hand — under the switch while it is on;
          a washdown checklist asks at no moment (§172.3), so it hides this block. */}
      {values.operator_check && values.check_kind !== "washdown" ? (
        <fieldset
          className="wo-form__wide procedure-form__when"
          aria-describedby={`${ids.when}-hint`}
          data-testid="procedure-check-when"
        >
          <legend className="ui-label">
            <Trans>When to ask</Trans>
          </legend>
          {CHECK_MOMENTS.map((moment) => (
            <label key={moment} className="settings__check">
              <input
                type="checkbox"
                checked={values.check_moments.includes(moment)}
                disabled={busy}
                onChange={(e) =>
                  set(
                    "check_moments",
                    momentsInOrder(
                      e.target.checked
                        ? [...values.check_moments, moment]
                        : values.check_moments.filter((m) => m !== moment),
                    ),
                  )
                }
                data-testid={`check-moment-${moment}`}
              />
              {momentLabels[moment]}
            </label>
          ))}
          {/* Contracts §171.2: N, the minutes a check may take before it is counted missed. */}
          {values.check_moments.length > 0 ? (
            <div className="procedure-form__missed">
              <label className="procedure-form__missed-line">
                <Trans>
                  Count a check missed after{" "}
                  <input
                    className="ui-control ui-input procedure-form__minutes"
                    type="number"
                    inputMode="numeric"
                    step={1}
                    min={CHECK_MISSED_MIN_MIN}
                    max={CHECK_MISSED_MIN_MAX}
                    value={values.check_missed_min ?? ""}
                    placeholder={String(CHECK_MISSED_MIN_DEFAULT)}
                    aria-invalid={errors.fields.check_missed_min !== undefined}
                    onChange={(e) => set("check_missed_min", minutesOf(e.target.value))}
                    disabled={busy}
                    data-testid="check-missed-min"
                  />{" "}
                  min
                </Trans>
              </label>
              {err("check_missed_min") ? (
                <p className="wo__error" role="alert" data-testid="check-missed-min-error">
                  {err("check_missed_min")}
                </p>
              ) : null}
            </div>
          ) : null}
          <p id={`${ids.when}-hint`} className="ui-muted procedure-form__hint">
            <Trans>
              Shift moments use the shifts of each machine's site (Settings → Shifts). Nothing waits
              for the check; a missed one is only counted.
            </Trans>
          </p>
        </fieldset>
      ) : null}

      <ChecklistEditor
        items={values.items}
        errors={errors}
        busy={busy}
        onChange={setItems}
        onAdd={addItem}
        onClearError={(itemId) =>
          setErrors((e) => {
            const items = { ...e.items };
            delete items[itemId];
            return { ...e, items };
          })
        }
        inputs={itemInputs.current}
        problemText={problemText}
        tooMany={err("items")}
      />

      {failure ? (
        <p className="ui-field__error wo-form__wide" role="alert">
          <Trans>The procedure could not be saved: {failure}</Trans>
        </p>
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy}>
          {submitLabel}
        </Button>
        {cancelTo ? (
          <Link to={cancelTo} className="ui-btn ui-btn--secondary">
            {t`Cancel`}
          </Link>
        ) : null}
        {status}
      </div>
      {confirming ? (
        <MoveDialog
          from={base.site_id}
          to={values.site_id}
          names={names}
          onConfirm={() => void save()}
          onCancel={() => setConfirming(false)}
        />
      ) : null}
    </form>
  );
}

/**
 * Save asks first before a procedure moves (contracts §59.2): the sites whose pickers lose it —
 * their new work orders and PM schedules can no longer take it.
 */
function MoveDialog({
  from,
  to,
  names,
  onConfirm,
  onCancel,
}: {
  from: string;
  to: string;
  names: ReadonlyMap<string, string>;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const lose = sitesLosing(from, to, [...names.keys()])
    .map((id) => names.get(id) ?? id)
    .sort((a, b) => a.localeCompare(b));
  const list = lose.join(", ");
  const target = names.get(to) ?? to;
  return (
    <Dialog
      title={to === "" ? t`Make the procedure for all sites?` : t`Move the procedure to ${target}?`}
      onClose={onCancel}
      closeLabel={t`Close`}
      data-testid="procedure-move-dialog"
      actions={
        <>
          <Button variant="primary" onClick={onConfirm}>
            <Trans>Move it</Trans>
          </Button>
          <Button onClick={onCancel}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <p data-testid="procedure-move-losing">
        {to === ""
          ? t`No site loses it: every site's pickers get it.`
          : lose.length > 0
            ? t`These sites lose it from their pickers: ${list}. Their new work orders and PM schedules can no longer take it.`
            : t`Every site but ${target} loses it from its pickers. Their new work orders and PM schedules can no longer take it.`}
      </p>
    </Dialog>
  );
}
