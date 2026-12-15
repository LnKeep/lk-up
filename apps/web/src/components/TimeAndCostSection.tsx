// The Time & cost section of the work order page (contracts §40; technician and up — operators
// see none of it): the helpers (chips; the assignee and managers edit them — one `work_order`
// update of `helper_ids`), Log time… (a `labor_entry` append whose `rate_at` is the person's
// hourly rate in the replica now), the entries, Add cost… (an `additional_cost` append), the costs,
// and the totals — labour hours and cost, the parts cost read off the work order's movements
// (contracts §36) when there are any, other costs and the total in the org's currency, marked
// "incomplete" when an entry has no rate or a movement no unit cost. Managers retract a wrong
// entry or cost: struck through, counted for nothing.

import { Trans, useLingui } from "@lingui/react/macro";
import { formatDuration, glOfWorkOrder, laborCost, readsLikeTechnician } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input, Select } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import {
  costNote,
  glCodeLabel,
  useGlCodes,
  useGlLookup,
  useSeesCosts,
  useSiteBudget,
} from "../lib/budgets.ts";
import {
  type AdditionalCost,
  type CostFormProblem,
  type CostFormValues,
  checkCostForm,
  checkLaborForm,
  costPayload,
  costRetractPayload,
  costsOf,
  dayInZone,
  formatMoney,
  helpersOf,
  helpersPatch,
  type LaborEntry,
  type LaborFormProblem,
  type LaborFormValues,
  laborEntriesOf,
  laborPayload,
  laborRetractPayload,
  mayAddCost,
  mayEditHelpers,
  mayRetractCost,
  parseAmount,
  partsUsesOf,
  peopleForTime,
  totalsOf,
} from "../lib/labor.ts";
import { safeZone } from "../lib/wo-form.ts";
import { usePersonNames } from "../lib/work-orders.tsx";
import { formatDateTime } from "../pages/settings/shared.tsx";
import { useSync } from "../sync/context.tsx";
import {
  fieldString,
  useActor,
  useLive,
  useRecord,
  useReplica,
  useRoleAt,
} from "../sync/replica.ts";
import { GlCodeSelect } from "./GlCodeSelect.tsx";
import { WorkTimer } from "./WorkTimer.tsx";

function useLaborProblemText(): (p: LaborFormProblem) => string {
  const { t } = useLingui();
  return (p) => {
    switch (p) {
      case "person_required":
        return t`Choose whose time it is.`;
      case "hours_invalid":
        return t`Hours: a whole number from 0 to 24.`;
      case "minutes_invalid":
        return t`Minutes: a whole number from 0 to 59.`;
      case "duration_zero":
        return t`Enter the time worked: at least one minute.`;
      case "duration_too_long":
        return t`At most 24 hours in one entry.`;
      case "day_invalid":
        return t`Enter the day the work was done.`;
    }
  };
}

function useCostProblemText(): (p: CostFormProblem) => string {
  const { t } = useLingui();
  return (p) => {
    switch (p) {
      case "label_required":
        return t`Say what the cost is for, e.g. Crane hire.`;
      case "label_too_long":
        return t`The label is at most 80 characters.`;
      case "amount_invalid":
        return t`Enter the amount as a number, 0 or more.`;
    }
  };
}

/** The people with a live membership on the site, by name. */
function useSiteMembers(siteId: string | null): string[] {
  const memberships = useLive("membership");
  const names = usePersonNames();
  return useMemo(() => {
    const ids = new Set<string>();
    for (const m of memberships) {
      const person = fieldString(m, "person_id");
      if (person && m.fields.site_id === siteId && names.has(person)) ids.add(person);
    }
    return [...ids].sort((a, b) => (names.get(a) ?? a).localeCompare(names.get(b) ?? b));
  }, [memberships, names, siteId]);
}

export function TimeAndCostSection({ wo }: { wo: EditableState }) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  // Contracts §68.2: by the role at the work order's site.
  const role = useRoleAt(fieldString(wo, "site_id"));
  const actor = useActor();
  const names = usePersonNames();
  const siteId = fieldString(wo, "site_id");
  const site = useRecord("site", siteId ?? undefined);
  const org = useLive("org")[0];
  const members = useSiteMembers(siteId);
  const people = useLive("person");
  const laborRows = useReplica("labor_entry");
  const costRows = useReplica("additional_cost");
  const movementRows = useReplica("inventory_movement");
  const id = wo.entity_id;
  const entries = useMemo(() => laborEntriesOf(laborRows, id), [laborRows, id]);
  const costs = useMemo(() => costsOf(costRows, id), [costRows, id]);
  const parts = useMemo(() => partsUsesOf(movementRows, id), [movementRows, id]);
  const totals = useMemo(() => totalsOf(entries, parts, costs), [entries, parts, costs]);
  // Contracts §122.10: the work order's GL code (its category's), and a cost's own.
  const glLookup = useGlLookup();
  const glCodes = useGlCodes();
  const [sheet, setSheet] = useState<"helpers" | "time" | "cost" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Operators never see costs (contracts §40), whatever they may do to the work order.
  if (!readsLikeTechnician(role)) return null;

  const zone = safeZone(fieldString(site, "timezone"));
  const currency = fieldString(org, "currency") ?? fieldString(site, "currency") ?? "USD";
  const locale = i18n.locale;
  const money = (amount: number) => formatMoney(amount, currency, locale);
  const day = (ms: number) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: zone }).format(ms);
  const assigneeId = fieldString(wo, "assignee_id");
  const helpers = helpersOf(wo);
  const timeFor = peopleForTime(actor, wo, members);
  const editsHelpers = mayEditHelpers(actor, wo);
  const addsCost = mayAddCost(actor, wo);
  const retracts = mayRetractCost(actor, wo);
  const woGlId = glLookup ? glOfWorkOrder(id, glLookup) : null;
  const woGl = woGlId ? glCodes.byId.get(woGlId) : undefined;
  const woGlLabel = glCodeLabel(woGl);
  const personById = new Map(people.map((p) => [p.entity_id, p]));

  async function write(action: () => Promise<unknown>): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      setSheet(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const saveHelpers = (ids: readonly string[]) =>
    write(() =>
      sync.write({
        entity: "work_order",
        entity_id: id,
        kind: "update",
        payload: helpersPatch(ids, assigneeId),
      }),
    );
  const logTime = (values: LaborFormValues) =>
    write(() =>
      sync.write({
        entity: "labor_entry",
        kind: "append",
        payload: laborPayload(values, wo, personById.get(values.person_id), zone),
      }),
    );
  const addCost = (values: CostFormValues) =>
    write(() =>
      sync.write({ entity: "additional_cost", kind: "append", payload: costPayload(values, wo) }),
    );
  const retractEntry = (entry: LaborEntry) =>
    write(() =>
      sync.write({
        entity: "labor_entry",
        kind: "retract",
        payload: laborRetractPayload(entry, siteId ?? ""),
      }),
    );
  const retractCost = (cost: AdditionalCost) =>
    write(() =>
      sync.write({
        entity: "additional_cost",
        kind: "retract",
        payload: costRetractPayload(cost, siteId ?? ""),
      }),
    );

  const name = (personId: string | null) =>
    // Contracts §124.2: a person whose row this replica does not hold is «Someone», not an id.
    personId ? (names.get(personId) ?? t`Someone`) : t`Unknown person`;

  return (
    <section className="wo__section wo-cost" aria-labelledby="wo-cost-title" data-testid="wo-cost">
      <h2 id="wo-cost-title" className="wo__section-title">
        <Trans>Time &amp; cost</Trans>
      </h2>
      {woGl ? (
        <p className="ui-muted wo-cost__gl" data-testid="wo-gl">
          {t`GL code: ${woGlLabel}`}
        </p>
      ) : null}

      <div className="wo-cost__block" data-testid="wo-helpers">
        <h3 className="wo-cost__subtitle">
          <Trans>Helpers</Trans>
        </h3>
        {sheet === "helpers" ? (
          <HelpersSheet
            members={members.filter((m) => m !== assigneeId)}
            names={names}
            initial={helpers}
            busy={busy}
            onSave={(ids) => void saveHelpers(ids)}
            onCancel={() => setSheet(null)}
          />
        ) : (
          <div className="wo-cost__row">
            {helpers.length === 0 ? (
              <span className="ui-muted">
                <Trans>No helpers.</Trans>
              </span>
            ) : (
              <ul className="wo-cost__chips" aria-label={t`Helpers`}>
                {helpers.map((h) => (
                  <li key={h} className="wo-cost__chip" data-testid="wo-helper">
                    {name(h)}
                  </li>
                ))}
              </ul>
            )}
            {editsHelpers ? (
              <Button size="sm" disabled={busy} onClick={() => setSheet("helpers")}>
                {t`Edit helpers…`}
              </Button>
            ) : null}
          </div>
        )}
      </div>

      <div className="wo-cost__block" data-testid="wo-labor">
        <h3 className="wo-cost__subtitle">
          <Trans>Time</Trans>
        </h3>
        {/* Contracts §64: the actor's timer and the others' running ones. */}
        <WorkTimer wo={wo} />
        {entries.length === 0 ? (
          <p className="ui-muted wo__desc">
            <Trans>No time logged yet.</Trans>
          </p>
        ) : (
          <ol className="wo__history wo-cost__list">
            {entries.map((e) => {
              const cost = laborCost(e.minutes, e.rate_at);
              return (
                <li
                  key={e.id}
                  className="wo__event wo-cost__item"
                  data-testid="wo-labor-entry"
                  data-retracted={e.retracted || undefined}
                >
                  <span className={e.retracted ? "wo-cost__struck" : undefined}>
                    <span className="wo-cost__who">{name(e.person_id)}</span>
                    {" · "}
                    <span className="wo-cost__amount">{formatDuration(e.minutes)}</span>
                    {" · "}
                    {day(e.worked_on)}
                    {" · "}
                    {e.rate_at === null ? (
                      <span className="ui-muted">{t`no rate`}</span>
                    ) : (
                      <span className="ui-muted">
                        {t`${money(e.rate_at)}/h`} ·{" "}
                        <span className="wo-cost__amount">{money(cost ?? 0)}</span>
                      </span>
                    )}
                    {e.note ? <span className="ui-muted"> · {e.note}</span> : null}
                  </span>
                  <span className="wo__event-meta ui-muted">
                    {e.by && e.by !== e.person_id ? `${t`by ${name(e.by)}`} · ` : ""}
                    {formatDateTime(e.at, locale)}
                    {e.retracted ? ` · ${t`retracted`}` : ""}
                  </span>
                  {retracts && !e.retracted ? (
                    <Button size="sm" disabled={busy} onClick={() => void retractEntry(e)}>
                      {t`Retract`}
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ol>
        )}
        {sheet === "time" ? (
          <LaborForm
            people={timeFor}
            names={names}
            defaultPerson={
              timeFor.includes(actor?.person_id ?? "")
                ? (actor?.person_id ?? "")
                : timeFor.includes(assigneeId ?? "")
                  ? (assigneeId ?? "")
                  : (timeFor[0] ?? "")
            }
            today={dayInZone(Date.now(), zone)}
            zone={zone}
            busy={busy}
            onSubmit={(v) => void logTime(v)}
            onCancel={() => setSheet(null)}
          />
        ) : timeFor.length > 0 ? (
          <div className="wo-cost__actions">
            <Button size="sm" disabled={busy} onClick={() => setSheet("time")}>
              {t`Log time…`}
            </Button>
          </div>
        ) : null}
      </div>

      <div className="wo-cost__block" data-testid="wo-costs">
        <h3 className="wo-cost__subtitle">
          <Trans>Other costs</Trans>
        </h3>
        {costs.length === 0 ? (
          <p className="ui-muted wo__desc">
            <Trans>No other costs.</Trans>
          </p>
        ) : (
          <ol className="wo__history wo-cost__list">
            {costs.map((c) => (
              <li
                key={c.id}
                className="wo__event wo-cost__item"
                data-testid="wo-cost-entry"
                data-retracted={c.retracted || undefined}
              >
                <span className={c.retracted ? "wo-cost__struck" : undefined}>
                  <span className="wo-cost__who">{c.label}</span>
                  {" · "}
                  <span className="wo-cost__amount">{money(c.amount)}</span>
                  {c.gl_code_id && glCodes.byId.get(c.gl_code_id) ? (
                    <span className="ui-muted" data-testid="wo-cost-gl">
                      {" · "}
                      {glCodeLabel(glCodes.byId.get(c.gl_code_id))}
                    </span>
                  ) : null}
                  {c.note ? <span className="ui-muted"> · {c.note}</span> : null}
                </span>
                <span className="wo__event-meta ui-muted">
                  {name(c.by)} · {formatDateTime(c.at, locale)}
                  {c.retracted ? ` · ${t`retracted`}` : ""}
                </span>
                {retracts && !c.retracted ? (
                  <Button size="sm" disabled={busy} onClick={() => void retractCost(c)}>
                    {t`Retract`}
                  </Button>
                ) : null}
              </li>
            ))}
          </ol>
        )}
        {sheet === "cost" ? (
          <CostForm
            busy={busy}
            siteId={siteId}
            inheritedGlId={woGlId}
            onSubmit={(v) => void addCost(v)}
            onCancel={() => setSheet(null)}
          />
        ) : addsCost ? (
          <div className="wo-cost__actions">
            <Button size="sm" disabled={busy} onClick={() => setSheet("cost")}>
              {t`Add cost…`}
            </Button>
          </div>
        ) : null}
      </div>

      <dl className="wo-cost__totals" data-testid="wo-totals">
        <dt>{t`Labour`}</dt>
        <dd data-testid="wo-total-labor">
          {totals.labor_entries === 0 ? (
            "—"
          ) : (
            <>
              {formatDuration(totals.labor_minutes)} · {money(totals.labor_cost)}
              {totals.labor_incomplete ? (
                <Incomplete title={t`An entry has no hourly rate.`} />
              ) : null}
            </>
          )}
        </dd>
        <dt>{t`Parts`}</dt>
        <dd data-testid="wo-total-parts">
          {totals.parts_lines === 0 ? (
            "—"
          ) : (
            <>
              {money(totals.parts_cost)}
              {totals.parts_incomplete ? <Incomplete title={t`A part has no unit cost.`} /> : null}
            </>
          )}
        </dd>
        <dt>{t`Other costs`}</dt>
        <dd data-testid="wo-total-other">
          {totals.other_entries === 0 ? "—" : money(totals.other_cost)}
        </dd>
        <dt className="wo-cost__grand">{t`Total`}</dt>
        <dd className="wo-cost__grand" data-testid="wo-total">
          {money(totals.total)}
          {totals.incomplete ? (
            <Incomplete
              title={t`Some of the cost is unknown: an entry has no hourly rate or a part no unit cost.`}
            />
          ) : null}
        </dd>
      </dl>
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </section>
  );
}

function Incomplete({ title }: { title: string }) {
  const { t } = useLingui();
  return (
    <span className="wo-cost__incomplete" title={title} data-testid="wo-total-incomplete">
      {t`incomplete`}
    </span>
  );
}

/** A multi-pick of the site's people (the assignee left out), saved as one update. */
function HelpersSheet({
  members,
  names,
  initial,
  busy,
  onSave,
  onCancel,
}: {
  members: readonly string[];
  names: ReadonlyMap<string, string>;
  initial: readonly string[];
  busy: boolean;
  onSave: (ids: string[]) => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const [chosen, setChosen] = useState<string[]>(() =>
    initial.filter((id) => members.includes(id)),
  );
  // Helpers no longer on the site keep their place until the list is saved without them.
  const gone = initial.filter((id) => !members.includes(id));
  function toggle(id: string, on: boolean): void {
    setChosen((ids) => (on ? [...ids.filter((x) => x !== id), id] : ids.filter((x) => x !== id)));
  }
  return (
    <form
      className="wo-cost__sheet"
      aria-label={t`Helpers`}
      data-testid="wo-helpers-sheet"
      onSubmit={(e) => {
        e.preventDefault();
        onSave([...chosen, ...gone]);
      }}
    >
      {members.length === 0 ? (
        <p className="ui-muted">
          <Trans>Nobody else on this site.</Trans>
        </p>
      ) : (
        <ul className="wo-cost__picks">
          {members.map((id) => (
            <li key={id}>
              <label className="settings__check wo-cost__pick">
                <input
                  type="checkbox"
                  checked={chosen.includes(id)}
                  disabled={busy}
                  onChange={(e) => toggle(id, e.target.checked)}
                />
                {names.get(id) ?? id}
              </label>
            </li>
          ))}
        </ul>
      )}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy}>
          {t`Save helpers`}
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}

const DURATION_PROBLEMS: ReadonlySet<LaborFormProblem> = new Set([
  "hours_invalid",
  "minutes_invalid",
  "duration_zero",
  "duration_too_long",
]);

/** Digits only, at most two: what the number pad types, whatever a hardware keyboard adds. */
function digits(text: string): string {
  return text.replace(/\D/g, "").slice(0, 2);
}

/**
 * Log time…: whose, how long (hours and minutes, two fields: the phone's number pad has no
 * colon — phone test 0.13.0), which day, a note.
 */
function LaborForm({
  people,
  names,
  defaultPerson,
  today,
  zone,
  busy,
  onSubmit,
  onCancel,
}: {
  people: readonly string[];
  names: ReadonlyMap<string, string>;
  defaultPerson: string;
  today: string;
  zone: string;
  busy: boolean;
  onSubmit: (values: LaborFormValues) => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const problemText = useLaborProblemText();
  const ids = {
    person: useId(),
    hours: useId(),
    minutes: useId(),
    durationError: useId(),
    day: useId(),
    note: useId(),
  };
  const [values, setValues] = useState<LaborFormValues>({
    person_id: defaultPerson,
    hours: "",
    minutes: "",
    worked_on: today,
    note: "",
  });
  const [problem, setProblem] = useState<LaborFormProblem | null>(null);
  function set<K extends keyof LaborFormValues>(key: K, value: LaborFormValues[K]): void {
    setValues((v) => ({ ...v, [key]: value }));
    setProblem(null);
  }
  const durationProblem = problem && DURATION_PROBLEMS.has(problem) ? problem : null;
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const found = checkLaborForm(values, zone);
    setProblem(found);
    if (!found) onSubmit(values);
  }
  return (
    <form
      className="settings__form wo-cost__form"
      onSubmit={submit}
      noValidate
      aria-label={t`Log time`}
      data-testid="labor-form"
    >
      <Field
        label={t`Whose time`}
        htmlFor={ids.person}
        error={problem === "person_required" ? problemText(problem) : undefined}
      >
        <Select
          id={ids.person}
          value={values.person_id}
          disabled={busy || people.length === 1}
          onChange={(e) => set("person_id", e.target.value)}
        >
          {people.map((id) => (
            <option key={id} value={id}>
              {names.get(id) ?? id}
            </option>
          ))}
        </Select>
      </Field>
      <fieldset
        className="ui-field wo-cost__duration"
        aria-describedby={durationProblem ? ids.durationError : undefined}
        data-testid="labor-duration"
      >
        <legend className="ui-field__label wo-cost__duration-legend">{t`Time worked`}</legend>
        <div className="wo-cost__duration-row">
          <span className="wo-cost__duration-part">
            <Input
              id={ids.hours}
              className="ui-mono wo-cost__duration-input"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={2}
              placeholder="0"
              value={values.hours}
              invalid={durationProblem !== null && durationProblem !== "minutes_invalid"}
              disabled={busy}
              onChange={(e) => set("hours", digits(e.target.value))}
              autoComplete="off"
            />
            <label htmlFor={ids.hours} className="wo-cost__duration-unit">
              {t({ message: "hours", context: "time worked: the unit after the hours field" })}
            </label>
          </span>
          <span className="wo-cost__duration-part">
            <Input
              id={ids.minutes}
              className="ui-mono wo-cost__duration-input"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={2}
              placeholder="0"
              value={values.minutes}
              invalid={durationProblem === "minutes_invalid" || durationProblem === "duration_zero"}
              disabled={busy}
              onChange={(e) => set("minutes", digits(e.target.value))}
              autoComplete="off"
            />
            <label htmlFor={ids.minutes} className="wo-cost__duration-unit">
              {t({ message: "minutes", context: "time worked: the unit after the minutes field" })}
            </label>
          </span>
        </div>
        {durationProblem ? (
          <div id={ids.durationError} className="ui-field__error" role="alert">
            {problemText(durationProblem)}
          </div>
        ) : null}
      </fieldset>
      <Field
        label={t`Day`}
        htmlFor={ids.day}
        error={problem === "day_invalid" ? problemText(problem) : undefined}
      >
        <Input
          id={ids.day}
          type="date"
          value={values.worked_on}
          max={today}
          invalid={problem === "day_invalid"}
          disabled={busy}
          onChange={(e) => set("worked_on", e.target.value)}
        />
      </Field>
      <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`}>
        <Input
          id={ids.note}
          value={values.note}
          maxLength={2000}
          disabled={busy}
          onChange={(e) => set("note", e.target.value)}
        />
      </Field>
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy}>
          {t`Save time`}
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}

/** Add cost…: a label, an amount in the org's currency, a note. */
function CostForm({
  busy,
  siteId,
  inheritedGlId,
  onSubmit,
  onCancel,
}: {
  busy: boolean;
  siteId: string | null;
  /** The GL code the work order's category gives the cost when it names none (contracts §122.2). */
  inheritedGlId: string | null;
  onSubmit: (values: CostFormValues) => void;
  onCancel: () => void;
}) {
  const { t, i18n } = useLingui();
  const problemText = useCostProblemText();
  const ids = { label: useId(), amount: useId(), note: useId(), gl: useId() };
  const [values, setValues] = useState<CostFormValues>({
    label: "",
    amount: "",
    note: "",
    gl_code_id: "",
  });
  // Contracts §122.12: a soft note about this year's budget once an amount is typed — never a block.
  const budget = useSiteBudget(siteId);
  const sees = useSeesCosts(siteId);
  const amount = parseAmount(values.amount);
  const glId = values.gl_code_id ? values.gl_code_id : inheritedGlId;
  const note = budget && sees && amount !== null ? costNote(budget.status, glId, amount) : null;
  const codeWords = glId && budget ? glCodeLabel(budget.data.codes.byId.get(glId)) : "";
  const left =
    note !== null ? formatMoney(note.remaining, budget?.currency ?? "USD", i18n.locale) : "";
  const [problem, setProblem] = useState<CostFormProblem | null>(null);
  function set<K extends keyof CostFormValues>(key: K, value: CostFormValues[K]): void {
    setValues((v) => ({ ...v, [key]: value }));
    setProblem(null);
  }
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const found = checkCostForm(values);
    setProblem(found);
    if (!found) onSubmit(values);
  }
  return (
    <form
      className="settings__form wo-cost__form"
      onSubmit={submit}
      noValidate
      aria-label={t`Add cost`}
      data-testid="cost-form"
    >
      <Field
        label={t`What for`}
        htmlFor={ids.label}
        error={
          problem === "label_required" || problem === "label_too_long"
            ? problemText(problem)
            : undefined
        }
      >
        <Input
          id={ids.label}
          value={values.label}
          maxLength={80}
          placeholder={t`e.g. Crane hire, Contractor`}
          invalid={problem === "label_required" || problem === "label_too_long"}
          disabled={busy}
          onChange={(e) => set("label", e.target.value)}
          autoComplete="off"
        />
      </Field>
      <Field
        label={t`Amount`}
        htmlFor={ids.amount}
        error={problem === "amount_invalid" ? problemText(problem) : undefined}
      >
        <Input
          id={ids.amount}
          className="ui-mono"
          inputMode="decimal"
          value={values.amount}
          invalid={problem === "amount_invalid"}
          disabled={busy}
          onChange={(e) => set("amount", e.target.value)}
          autoComplete="off"
        />
      </Field>
      {siteId ? (
        <GlCodeSelect
          id={ids.gl}
          value={values.gl_code_id ?? ""}
          onChange={(v) => set("gl_code_id", v)}
          siteId={siteId}
          inherits="work_order"
          inheritedId={inheritedGlId}
          testId="cost-gl"
          disabled={busy}
          field={t`GL code`}
        />
      ) : null}
      {note ? (
        <p
          className="ui-muted wo-cost__budget"
          data-testid="cost-budget-note"
          data-over={note.over ? "yes" : "no"}
        >
          {note.gl_code_id
            ? t`${left} left of this year's budget for ${codeWords}`
            : t`${left} left of this year's budget for the site`}
          {note.over ? ` ${t`This cost is above what is left of the budget.`}` : ""}
        </p>
      ) : null}
      <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`}>
        <Input
          id={ids.note}
          value={values.note}
          maxLength={2000}
          disabled={busy}
          onChange={(e) => set("note", e.target.value)}
        />
      </Field>
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy}>
          {t`Save cost`}
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}
