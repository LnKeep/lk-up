// The PM schedule form (contracts §24, §38), shared by `/pm/new` and `/pm/:id`: title,
// description, asset, site, priority, assignee, "every N units", fixed or floating, the first due
// date, the lead time, on an existing schedule the next due date (postpone), the checklist editor
// — add, reorder, remove items of the four kinds (pass/fail, text, a number with its unit and
// limits, a photo), a Required toggle per item, on a pass/fail item the switch "Create a work
// order when this item fails" (contracts §48) — and a live preview of the next five due dates.
// Contracts §53: a **Procedure** pick; with one chosen, its read-only preview and link take the
// editor's place (the schedule's own checklist stays as the fallback).
// The trigger — Calendar or Meter (contracts §54) — is `PmTriggerFields`; a meter hides the
// calendar fields and previews the next due values with their forecasts. Picking a meter of
// another asset, or making one with "New meter…", sets the schedule's asset (phone test 0.13.0).
// Contracts §62: "Assets" after the asset makes the schedule a round (`asset_ids`): one work order
// for all of them, the main asset first (`RoundAssetsField.tsx`).
// The page decides what a submit writes (a create, or a patch of the changed fields).
// Contracts §98: **Absorbs** (`PmAbsorbsField.tsx`) — the shorter calendar schedules of the same
// asset whose dates its work order takes; not on a meter schedule or in bulk.
// Contracts §79.3: with `bulk` the form is filled once for many assets (`BulkPmCreate.tsx`): no
// asset, round or site pick (each schedule takes its asset's), the assignees and teams every one
// of those sites shares, and a meter rule names a model counter (each asset follows its own).

import { Trans, useLingui } from "@lingui/react/macro";
import {
  CHECKLIST_ITEMS_MAX,
  type ChecklistItem,
  type ChecklistItemKind,
  PM_INTERVAL_MAX,
  PM_INTERVAL_UNITS,
  PM_LEAD_DAYS_MAX,
  type PmIntervalUnit,
  type PmMode,
  PRIORITIES,
  pmZone,
  UNIT_MAX,
} from "@lkup/schema";
import { Button, Field, Input, Select, Textarea } from "@lkup/ui";
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import {
  checkPmForm,
  createPmPayload,
  DESCRIPTION_MAX,
  hasErrors,
  newItem,
  type PmFormErrors,
  type PmFormProblem,
  type PmFormValues,
  pmPatchFor,
  previewDates,
  skillIdsOf,
  TITLE_MAX,
} from "../lib/pm.ts";
import { usePmLabels } from "../lib/pm-labels.tsx";
import { cleanRound } from "../lib/rounds.ts";
import { teamFits, teamsInScope, useTeams } from "../lib/teams.ts";
import { dateInZone } from "../lib/wo-form.ts";
import { assetLabel, useWoLabels } from "../lib/work-orders.tsx";
import { fieldString, useLive } from "../sync/replica.ts";
import { ChecklistEditor } from "./ChecklistEditor.tsx";
import { EstimateField } from "./EstimateField.tsx";
import { PmAbsorbsField } from "./PmAbsorbsField.tsx";
import { MeterPreview, PmTriggerFields } from "./PmTriggerFields.tsx";
import { ProcedurePicker, ProcedurePreview } from "./ProcedurePicker.tsx";
import { RoundAssetsField } from "./RoundAssetsField.tsx";
import { RequireScanSelect } from "./ScanConfirm.tsx";
import { AssignWarnings, RequiredSkillsField } from "./SkillsField.tsx";

/** More assets than this and the pick gets a search box. */
const SEARCH_FROM = 8;

interface Option {
  id: string;
  label: string;
  site: string | null;
}

function byLabel(a: Option, b: Option): number {
  return a.label.localeCompare(b.label);
}

/** What the form picks from, read from the replica's view. */
export function usePickLists(siteIds: readonly string[]) {
  const sites = useLive("site");
  const assets = useLive("asset");
  const people = useLive("person");
  const memberships = useLive("membership");
  return useMemo(() => {
    const siteOptions: Option[] = sites
      .filter((s) => siteIds.includes(s.entity_id))
      .map((s) => ({
        id: s.entity_id,
        label: fieldString(s, "name") ?? s.entity_id,
        site: s.entity_id,
      }))
      .sort(byLabel);
    const zones = new Map<string, string>();
    for (const s of sites) zones.set(s.entity_id, pmZone(s.fields.timezone));
    const assetOptions: Option[] = assets
      .filter((a) => siteIds.includes(fieldString(a, "site_id") ?? ""))
      .map((a) => ({ id: a.entity_id, label: assetLabel(a), site: fieldString(a, "site_id") }))
      .sort(byLabel);
    const assetSearch = new Map<string, string>();
    for (const a of assets) {
      assetSearch.set(
        a.entity_id,
        ["code", "name", "serial", "model"]
          .map((k) => fieldString(a, k) ?? "")
          .join(" ")
          .toLowerCase(),
      );
    }
    const names = new Map<string, string>();
    for (const p of people) names.set(p.entity_id, fieldString(p, "name") ?? p.entity_id);
    const members = new Map<string, Option[]>();
    for (const m of memberships) {
      const site = fieldString(m, "site_id");
      const person = fieldString(m, "person_id");
      if (!site || !person || !names.has(person)) continue;
      const list = members.get(site) ?? [];
      if (!list.some((o) => o.id === person)) {
        list.push({ id: person, label: names.get(person) ?? person, site });
      }
      members.set(site, list);
    }
    for (const list of members.values()) list.sort(byLabel);
    return { siteOptions, zones, assetOptions, assetSearch, members };
  }, [sites, assets, people, memberships, siteIds]);
}

export type Lists = ReturnType<typeof usePickLists>;

function useProblemText(): (problem: PmFormProblem) => string {
  const { t } = useLingui();
  const text: Record<PmFormProblem, string> = {
    title_required: t`Give the schedule a title.`,
    title_too_long: t`The title is at most ${TITLE_MAX} characters.`,
    description_too_long: t`The description is at most ${DESCRIPTION_MAX} characters.`,
    site_required: t`Choose a site.`,
    interval_invalid: t`Enter a whole number from 1 to ${PM_INTERVAL_MAX}.`,
    lead_invalid: t`Enter a whole number of days from 0 to ${PM_LEAD_DAYS_MAX}.`,
    start_required: t`Choose the first due date.`,
    date_invalid: t`Enter a valid date.`,
    too_many_items: t`A checklist has at most ${CHECKLIST_ITEMS_MAX} items.`,
    item_label_required: t`Say what to check, or remove the item.`,
    item_label_too_long: t`An item is at most 200 characters.`,
    item_unit_too_long: t`A unit is at most ${UNIT_MAX} characters.`,
    item_limits_invalid: t`The minimum is above the maximum.`,
    estimate_invalid: t`Enter the estimate as h:mm or minutes, at most a week.`,
  };
  return (problem) => text[problem];
}

export function Preview({ dates, zone }: { dates: number[] | null; zone: string }) {
  const { i18n } = useLingui();
  const format = new Intl.DateTimeFormat(i18n.locale, {
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: zone,
  });
  if (!dates) {
    return (
      <p className="ui-muted wo__desc">
        <Trans>Choose the first due date and the interval to see the next ones.</Trans>
      </p>
    );
  }
  return (
    <ol className="pm-preview" data-testid="pm-preview">
      {dates.map((d) => (
        <li key={d} data-date={dateInZone(d, zone)}>
          {format.format(d)}
        </li>
      ))}
    </ol>
  );
}

export interface Existing {
  /** The schedule's id (contracts §98: it is never offered to absorb itself). */
  id?: string;
  fields: Readonly<Record<string, unknown>>;
  lastDue: number | null;
  version: number;
}

function signature(values: PmFormValues): string {
  return JSON.stringify(values);
}

/** Bulk PM (contracts §79.3): the assets the one form makes schedules for. */
export interface PmFormBulk {
  assets: readonly Option[];
}

export function PmForm({
  lists,
  initial,
  existing,
  submitLabel,
  cancelTo,
  onSubmit,
  onEdit,
  status,
  bulk,
}: {
  lists: Lists;
  initial: PmFormValues;
  existing?: Existing;
  submitLabel: string;
  cancelTo?: string;
  onSubmit: (values: PmFormValues, before: PmFormValues) => Promise<void>;
  onEdit?: () => void;
  status?: ReactNode;
  bulk?: PmFormBulk;
}) {
  const { t } = useLingui();
  const woLabels = useWoLabels();
  const labels = usePmLabels();
  const problemText = useProblemText();
  const ids = {
    title: useId(),
    description: useId(),
    search: useId(),
    asset: useId(),
    site: useId(),
    priority: useId(),
    assignee: useId(),
    team: useId(),
    scan: useId(),
    count: useId(),
    unit: useId(),
    mode: useId(),
    start: useId(),
    lead: useId(),
    next: useId(),
    procedure: useId(),
  };
  const [base, setBase] = useState<PmFormValues>(initial);
  const [values, setValues] = useState<PmFormValues>(initial);
  const teams = useTeams();
  const [query, setQuery] = useState("");
  const [errors, setErrors] = useState<PmFormErrors>({ fields: {}, items: {} });
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [focusItem, setFocusItem] = useState<string | null>(null);
  const itemInputs = useRef(new Map<string, HTMLInputElement>());

  // The record moved on (the generator, a sync) while nothing was typed: follow it.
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

  const { siteOptions, assetOptions, assetSearch, members, zones } = lists;
  const assetSite = (assetId: string) => assetOptions.find((a) => a.id === assetId)?.site ?? null;
  // Bulk: the sites of the assets; the first one stands for the preview and the procedure pick.
  const bulkSites = bulk ? [...new Set(bulk.assets.map((a) => a.site ?? ""))] : null;
  const siteId = bulkSites
    ? (bulkSites[0] ?? "")
    : values.site_id || assetSite(values.asset_id) || siteOptions[0]?.id || "";
  const people = bulkSites
    ? (members.get(siteId) ?? []).filter((p) =>
        bulkSites.every((site) => (members.get(site) ?? []).some((m) => m.id === p.id)),
      )
    : (members.get(siteId) ?? []);
  const zone = zones.get(siteId) ?? "UTC";
  const needle = query.trim().toLowerCase();
  const shownAssets = assetOptions.filter(
    (a) =>
      a.id === values.asset_id || needle === "" || (assetSearch.get(a.id) ?? "").includes(needle),
  );
  const unknownAsset =
    values.asset_id !== "" && !assetOptions.some((a) => a.id === values.asset_id);
  const unknownAssignee =
    values.assignee_id !== "" && !people.some((p) => p.id === values.assignee_id);
  // Contracts §69.2: live teams of the organization and of the site; a kept one that no longer
  // fits stays as its own option (the generator then makes work orders without it).
  const teamOptions = bulkSites
    ? teams.live.filter(
        (team) => team.site_id === null || bulkSites.every((site) => site === team.site_id),
      )
    : teamsInScope(teams.live, siteId);
  const keptTeam =
    values.team_id !== "" && !teamOptions.some((team) => team.id === values.team_id)
      ? (teams.byId.get(values.team_id) ?? null)
      : null;
  const teamName = keptTeam?.name ?? "";
  const final: PmFormValues = { ...values, site_id: siteId };
  const previewFields = existing
    ? { ...existing.fields, ...pmPatchFor(base, final, zone, existing.version) }
    : createPmPayload(final, zone);
  const preview = previewDates(previewFields, existing?.lastDue ?? null, zone);
  // Contracts §98: the schedule as the Absorbs pick judges it (no first date yet: any date).
  const absorbFields = useMemo(
    () => ({ ...previewFields, start_at: previewFields.start_at ?? 0 }),
    [previewFields],
  );
  const meterTrigger = final.trigger.trigger === "meter";
  // The meter pick with no asset lists the counters of these (a site chosen by hand narrows it).
  const meterAssets = useMemo(
    () =>
      values.site_id === "" ? assetOptions : assetOptions.filter((a) => a.site === values.site_id),
    [assetOptions, values.site_id],
  );

  function change(next: (v: PmFormValues) => PmFormValues): void {
    setValues(next);
    setFailure(null);
    onEdit?.();
  }

  function set<K extends keyof PmFormValues>(key: K, value: PmFormValues[K]): void {
    change((v) => ({ ...v, [key]: value }));
    setErrors((e) => ({ ...e, fields: { ...e.fields, [key]: undefined } }));
  }

  function chooseAsset(assetId: string): void {
    // Bulk: the asset of the model meter only; the schedules take their own assets and sites.
    if (bulk) {
      change((v) => ({ ...v, asset_id: assetId }));
      return;
    }
    const site = assetSite(assetId);
    change((v) => {
      // Contracts §62: the main asset leaves the round's list, as do another site's assets.
      const asset_ids = cleanRound(v.asset_ids, assetId, (a) => !site || assetSite(a) === site);
      const next = { ...v, asset_id: assetId, asset_ids };
      if (site && site !== siteId) {
        next.site_id = site;
        if (!(members.get(site) ?? []).some((p) => p.id === v.assignee_id)) next.assignee_id = "";
        if (!teamFits(teams, v.team_id || null, site)) next.team_id = "";
      }
      return next;
    });
  }

  function chooseSite(site: string): void {
    change((v) => {
      const asset_ids = cleanRound(v.asset_ids, v.asset_id, (a) => assetSite(a) === site);
      const next = { ...v, site_id: site, asset_ids };
      if (v.asset_id && assetSite(v.asset_id) !== site) next.asset_id = "";
      if (!(members.get(site) ?? []).some((p) => p.id === v.assignee_id)) next.assignee_id = "";
      if (!teamFits(teams, v.team_id || null, site)) next.team_id = "";
      return next;
    });
  }

  function setItems(items: ChecklistItem[]): void {
    change((v) => ({ ...v, items }));
  }

  function addItem(kind: ChecklistItemKind): void {
    const item = newItem(kind);
    setItems([...values.items, item]);
    setFocusItem(item.id);
    setErrors((e) => ({ ...e, fields: { ...e.fields, items: undefined } }));
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const found = checkPmForm(final, existing !== undefined);
    setErrors(found);
    if (hasErrors(found) || unknownAsset) return;
    setBusy(true);
    setFailure(null);
    try {
      await onSubmit(final, base);
      if (existing) {
        setBase(final);
        setValues(final);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setFailure(
        message === "not_allowed" ? t`You are not allowed to change these fields.` : message,
      );
    } finally {
      setBusy(false);
    }
  }

  const err = (key: keyof PmFormValues) => {
    const problem = errors.fields[key];
    return problem ? problemText(problem) : undefined;
  };

  return (
    <form
      className="settings__form wo-form pm-form"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={t`PM schedule`}
      data-testid="pm-form"
    >
      <Field label={t`Title`} htmlFor={ids.title} error={err("title")} className="wo-form__wide">
        <Input
          id={ids.title}
          value={values.title}
          invalid={errors.fields.title !== undefined}
          maxLength={TITLE_MAX}
          placeholder={t`What is done, e.g. Lubricate the filler`}
          onChange={(e) => set("title", e.target.value)}
          disabled={busy}
          autoComplete="off"
        />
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
      {bulk ? null : (
        <div className="ui-field wo-form__wide wo-form__asset">
          {assetOptions.length > SEARCH_FROM ? (
            <Field
              label={t`Find an asset`}
              htmlFor={ids.search}
              optional={t`code, name, serial, model`}
            >
              <Input
                id={ids.search}
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                disabled={busy}
                autoComplete="off"
              />
            </Field>
          ) : null}
          <Field
            label={t`Asset`}
            htmlFor={ids.asset}
            optional={t`optional`}
            error={
              unknownAsset
                ? t`This asset is not on this device. Pick one from the list.`
                : undefined
            }
            hint={assetOptions.length === 0 ? t`No assets on this device yet.` : undefined}
          >
            <Select
              id={ids.asset}
              value={values.asset_id}
              invalid={unknownAsset}
              onChange={(e) => chooseAsset(e.target.value)}
              disabled={busy}
            >
              <option value="">{t`No asset`}</option>
              {unknownAsset ? <option value={values.asset_id}>{t`Unknown asset`}</option> : null}
              {shownAssets.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      )}
      {bulk ? null : (
        <RoundAssetsField
          mainAssetId={values.asset_id}
          options={assetOptions.filter((a) => a.site === siteId)}
          value={values.asset_ids}
          onChange={(asset_ids) => change((v) => ({ ...v, asset_ids }))}
          disabled={busy}
        />
      )}
      {bulk ? null : siteOptions.length > 1 ? (
        <Field label={t`Site`} htmlFor={ids.site} error={err("site_id")}>
          <Select
            id={ids.site}
            value={siteId}
            onChange={(e) => chooseSite(e.target.value)}
            disabled={busy}
          >
            {siteOptions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </Select>
        </Field>
      ) : errors.fields.site_id ? (
        <p className="ui-field__error wo-form__wide" role="alert">
          {err("site_id")}
        </p>
      ) : null}
      <Field label={t`Priority`} htmlFor={ids.priority}>
        <Select
          id={ids.priority}
          value={values.priority}
          onChange={(e) => set("priority", e.target.value as PmFormValues["priority"])}
          disabled={busy}
        >
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {woLabels.priority[p]}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Assignee`} htmlFor={ids.assignee} optional={t`optional`}>
        <Select
          id={ids.assignee}
          value={values.assignee_id}
          onChange={(e) => set("assignee_id", e.target.value)}
          disabled={busy}
        >
          <option value="">{t`Unassigned`}</option>
          {unknownAssignee ? (
            <option value={values.assignee_id}>{t`Someone not on this site`}</option>
          ) : null}
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </Select>
        {/* Contracts §87.2: the assignee lacks a valid certificate — a warning only. */}
        <AssignWarnings
          personId={values.assignee_id || null}
          skills={skillIdsOf(values.required_skills)}
          zone={zone}
          dueAt={null}
          testId="pm-form-skill-warnings"
        />
      </Field>
      {/* Contracts §87.1: the skills each generated work order needs. */}
      <RequiredSkillsField
        siteId={bulkSites && new Set(bulkSites).size > 1 ? null : siteId || null}
        value={values.required_skills}
        onChange={(next) => set("required_skills", next)}
        disabled={busy}
      />
      {/* Contracts §69.2: the team each generated work order gets. */}
      <Field label={t`Team`} htmlFor={ids.team} optional={t`optional`}>
        <Select
          id={ids.team}
          value={values.team_id}
          onChange={(e) => set("team_id", e.target.value)}
          disabled={busy}
          data-testid="pm-form-team"
        >
          <option value="">{t`No team`}</option>
          {keptTeam ? (
            <option value={keptTeam.id}>
              {keptTeam.deleted ? t`${teamName} (removed)` : teamName}
            </option>
          ) : null}
          {teamOptions.map((team) => (
            <option key={team.id} value={team.id}>
              {team.name}
            </option>
          ))}
        </Select>
      </Field>
      {/* Contracts §89.2: the label scan each generated work order asks for. */}
      <Field
        label={t`Scan at the machine`}
        htmlFor={ids.scan}
        hint={t`Each work order asks for a scan of the machine's label.`}
      >
        <RequireScanSelect
          id={ids.scan}
          value={values.require_scan}
          onChange={(v) => set("require_scan", v)}
          disabled={busy}
        />
      </Field>
      <PmTriggerFields
        values={values.trigger}
        assetId={values.asset_id}
        assets={bulk ? bulk.assets : meterAssets}
        existing={existing !== undefined}
        prefill={!bulk && (existing === undefined || existing.fields.mode !== "meter")}
        bulk={bulk !== undefined}
        busy={busy}
        errors={errors.trigger ?? {}}
        onChange={(patch, asset) => {
          change((v) => ({ ...v, trigger: { ...v.trigger, ...patch } }));
          // a meter of another asset (or a new meter) brings its asset (finding 8a)
          if (asset !== undefined) chooseAsset(asset);
          setErrors((e) => ({ ...e, trigger: {} }));
        }}
      />
      {meterTrigger ? null : (
        <>
          <div className="pm-form__every wo-form__wide">
            <Field label={t`Every`} htmlFor={ids.count} error={err("interval_count")}>
              <Input
                id={ids.count}
                type="number"
                inputMode="numeric"
                min={1}
                max={PM_INTERVAL_MAX}
                value={values.interval_count}
                invalid={errors.fields.interval_count !== undefined}
                onChange={(e) => set("interval_count", e.target.value)}
                disabled={busy}
              />
            </Field>
            <Field label={t`Unit`} htmlFor={ids.unit}>
              <Select
                id={ids.unit}
                value={values.interval_unit}
                onChange={(e) => set("interval_unit", e.target.value as PmIntervalUnit)}
                disabled={busy}
              >
                {PM_INTERVAL_UNITS.map((u) => (
                  <option key={u} value={u}>
                    {labels.unit[u]}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <Field
            label={t`Schedule type`}
            htmlFor={ids.mode}
            hint={labels.modeHint[values.mode]}
            className="wo-form__wide"
          >
            <Select
              id={ids.mode}
              value={values.mode}
              onChange={(e) => set("mode", e.target.value as PmMode)}
              disabled={busy}
            >
              <option value="fixed">{labels.mode.fixed}</option>
              <option value="floating">{labels.mode.floating}</option>
            </Select>
          </Field>
          <Field
            label={t`First due date`}
            htmlFor={ids.start}
            error={err("start_date")}
            hint={t`Due by the end of this day, site time (${zone}).`}
          >
            <Input
              id={ids.start}
              type="date"
              value={values.start_date}
              invalid={errors.fields.start_date !== undefined}
              onChange={(e) => set("start_date", e.target.value)}
              disabled={busy}
            />
          </Field>
          <Field
            label={t`Lead time, days`}
            htmlFor={ids.lead}
            error={err("lead_days")}
            hint={t`The work order appears this many days before it is due.`}
          >
            <Input
              id={ids.lead}
              type="number"
              inputMode="numeric"
              min={0}
              max={PM_LEAD_DAYS_MAX}
              value={values.lead_days}
              invalid={errors.fields.lead_days !== undefined}
              onChange={(e) => set("lead_days", e.target.value)}
              disabled={busy}
            />
          </Field>
          {existing ? (
            <Field
              label={t`Next due date`}
              htmlFor={ids.next}
              error={err("next_due_date")}
              hint={t`Move it to postpone the next work order.`}
            >
              <Input
                id={ids.next}
                type="date"
                value={values.next_due_date}
                invalid={errors.fields.next_due_date !== undefined}
                onChange={(e) => set("next_due_date", e.target.value)}
                disabled={busy}
              />
            </Field>
          ) : null}
        </>
      )}

      {/* Contracts §98: the shorter schedules of this asset whose dates its work order takes. */}
      {bulk || meterTrigger ? null : (
        <PmAbsorbsField
          scheduleId={existing?.id ?? null}
          fields={absorbFields}
          value={values.absorbs_ids}
          onChange={(absorbs_ids) => change((v) => ({ ...v, absorbs_ids }))}
          disabled={busy}
        />
      )}

      {/* Contracts §64: copied to each work order the schedule makes. */}
      <EstimateField
        value={values.estimate}
        onChange={(v) => set("estimate", v)}
        error={err("estimate")}
        disabled={busy}
      />

      <div className="wo-form__wide">
        <ProcedurePicker
          id={ids.procedure}
          siteId={siteId}
          value={values.procedure_id}
          onChange={(procedureId) => set("procedure_id", procedureId)}
          disabled={busy}
          noneLabel={t`No procedure: the checklist below`}
          hint={t`Each work order copies the procedure's current version.`}
        />
      </div>
      {values.procedure_id !== "" ? (
        <section className="wo-form__wide" aria-label={t`Procedure`}>
          <ProcedurePreview procedureId={values.procedure_id} />
        </section>
      ) : (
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
      )}

      <section className="pm-form__preview wo-form__wide" aria-labelledby="pm-form-preview">
        <h3 id="pm-form-preview" className="settings__subtitle">
          {meterTrigger ? <Trans>Next five due values</Trans> : <Trans>Next five due dates</Trans>}
        </h3>
        {meterTrigger ? (
          <MeterPreview fields={previewFields} zone={zone} />
        ) : (
          <Preview dates={preview} zone={zone} />
        )}
      </section>

      {failure ? (
        <p className="ui-field__error wo-form__wide" role="alert">
          <Trans>The schedule could not be saved: {failure}</Trans>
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
    </form>
  );
}
