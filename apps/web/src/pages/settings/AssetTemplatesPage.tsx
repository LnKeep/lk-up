// `/settings/asset-templates` (plan 6.1 П2; contracts §85.2): the asset templates a new asset may
// start from (**From template…** on the asset form, **New assets from template…** on the Assets
// list), laid out as Settings → Templates (§77.3). Managers add, edit and delete them — a template
// of one site (a manager there) or of all sites (a manager anywhere); technicians and viewers see
// the list read-only; operators read none. A template holds the asset's defaults and custom
// values, its PM lines (a calendar rule, or a counter by name and unit) and its BOM lines (a part
// and a quantity). Every change is one `asset_template` op; an edit sends only the changed fields.
// Editing a template never changes the assets made from it.

import { Trans, useLingui } from "@lingui/react/macro";
import {
  ASSET_KINDS,
  ASSET_TEMPLATE_BOM_MAX,
  ASSET_TEMPLATE_PM_MAX,
  CRITICALITIES,
  PM_INTERVAL_MAX,
  PM_INTERVAL_UNITS,
  PM_LEAD_DAYS_MAX,
  type PmIntervalUnit,
  type PmMode,
  PRIORITIES,
  type Priority,
} from "@lkup/schema";
import { Button, Dialog, Field, Input, PageHeader, Select } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { CustomFieldInput } from "../../components/CustomFieldInput.tsx";
import { EstimateField } from "../../components/EstimateField.tsx";
import { ProcedurePicker } from "../../components/ProcedurePicker.tsx";
import { useVendorName } from "../../components/VendorFact.tsx";
import {
  ASSET_TEMPLATE_NAME_MAX,
  type AssetTemplateFormCheck,
  type AssetTemplateFormValues,
  assetTemplatePatch,
  assetTemplatePayloadOf,
  checkAssetTemplateForm,
  emptyAssetTemplateForm,
  formFromAssetTemplate,
  newPmLineDraft,
  type PmLineDraft,
  type PmLineProblem,
} from "../../lib/asset-template-form.ts";
import {
  type AssetTemplateRow,
  assetTemplateBlockers,
  assetTemplateScopes,
  mayEditAssetTemplate,
  type TemplateRef,
  useAssetTemplates,
  useRefSiteOf,
} from "../../lib/asset-templates.ts";
import { useAssetLabels } from "../../lib/assets.tsx";
import { CategorySelect } from "../../lib/categories.tsx";
import type { CustomDraft, DraftProblem } from "../../lib/custom-fields.ts";
import { useCustomFieldDefs, useDraftProblemText } from "../../lib/custom-fields.tsx";
import {
  type PartRow,
  searchParts,
  usePartData,
  useQuantityProblemText,
} from "../../lib/parts.tsx";
import { usePmLabels } from "../../lib/pm-labels.tsx";
import { teamsInScope, useTeams } from "../../lib/teams.ts";
import { useVendors, vendorsInScope } from "../../lib/vendors.ts";
import { useSiteNames, useWoLabels } from "../../lib/work-orders.tsx";
import { useSync } from "../../sync/context.tsx";
import { useActor, usePendingKeys, useReadsSomewhere } from "../../sync/replica.ts";
import { AdminTable, SyncStateBadge } from "./shared.tsx";

/** The scope select's value for all sites (a site id is a ULID, never this). */
const ORG = "org";

export function AssetTemplatesPage() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const reads = useReadsSomewhere();
  if (actor === null || reads !== true) {
    return (
      <>
        <PageHeader title={t`Asset templates`} />
        <p className="ui-muted settings__waiting" aria-live="polite">
          {actor === null && sync.state.lastSyncAt === null ? (
            <Trans>Waiting for the first sync…</Trans>
          ) : actor === null ? (
            <Trans>You are not on any site yet.</Trans>
          ) : (
            <Trans>Technicians, viewers and managers see the asset templates.</Trans>
          )}
        </p>
      </>
    );
  }
  return <AssetTemplatesScreen />;
}

type Editing = { kind: "new" } | { kind: "edit"; template: AssetTemplateRow } | null;

function AssetTemplatesScreen() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const data = useAssetTemplates();
  const sites = useSiteNames();
  const pending = usePendingKeys();
  const labels = useAssetLabels();
  const vendorName = useVendorName();
  const scopes = assetTemplateScopes(actor);
  const [editing, setEditing] = useState<Editing>(null);
  const [deleting, setDeleting] = useState<AssetTemplateRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scopeName = (siteId: string | null) =>
    siteId === null ? t`All sites` : (sites.get(siteId) ?? t`Another site`);

  async function remove(template: AssetTemplateRow): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "asset_template",
        entity_id: template.id,
        kind: "delete",
        payload: {},
      });
      setDeleting(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const deletingName = deleting?.name ?? "";
  return (
    <>
      <PageHeader
        title={t`Asset templates`}
        description={t`Machines you add again and again: a new asset starts from one, with its PM schedules and bill of materials.`}
      />
      {scopes.length > 0 && editing === null ? (
        <p className="settings__form-actions">
          <Button
            variant="primary"
            data-testid="asset-template-new"
            onClick={() => setEditing({ kind: "new" })}
          >
            <Trans>New asset template</Trans>
          </Button>
        </p>
      ) : null}
      {editing !== null ? (
        <AssetTemplateForm
          key={editing.kind === "edit" ? editing.template.id : "new"}
          template={editing.kind === "edit" ? editing.template : null}
          scopes={scopes}
          templates={data.all}
          scopeName={scopeName}
          onDone={() => setEditing(null)}
        />
      ) : null}
      <section
        className="wo__section"
        aria-labelledby="asset-templates-title"
        data-testid="asset-templates"
      >
        <h2 id="asset-templates-title" className="wo__section-title">
          <Trans>Asset templates</Trans>
        </h2>
        <AdminTable
          caption={t`Asset templates`}
          empty={
            scopes.length > 0
              ? t`No asset templates yet. Add one, or open an asset and use Save as template.`
              : t`No asset templates you can see.`
          }
          rows={data.live}
          rowKey={(r) => r.id}
          columns={[
            {
              key: "name",
              header: t`Name`,
              render: (r) => (
                <span className="categories__label" data-testid="asset-template-name-cell">
                  {r.name}
                  {pending.has(`asset_template/${r.id}`) ? <SyncStateBadge pending /> : null}
                </span>
              ),
            },
            { key: "scope", header: t`Scope`, render: (r) => scopeName(r.site_id) },
            {
              key: "defaults",
              header: t`Fills`,
              render: (r) =>
                [
                  r.kind ? labels.kind[r.kind] : null,
                  [r.manufacturer, r.model].filter(Boolean).join(" ") || null,
                  r.criticality ? labels.criticality[r.criticality] : null,
                  vendorName(r.vendor_id),
                ]
                  .filter(Boolean)
                  .join(" · ") || <span className="ui-muted">—</span>,
            },
            {
              key: "makes",
              header: t`Makes`,
              render: (r) => {
                const pm = r.pm.length;
                const bom = r.bom.length;
                return (
                  <span data-testid="asset-template-makes-cell">
                    <Trans>
                      {pm} PM · {bom} BOM
                    </Trans>
                  </span>
                );
              },
            },
            {
              key: "actions",
              header: t`Actions`,
              actions: true,
              render: (r) =>
                mayEditAssetTemplate(actor, r) ? (
                  <span className="settings__badges">
                    <Button
                      size="sm"
                      disabled={busy || editing !== null}
                      data-testid="asset-template-edit"
                      onClick={() => setEditing({ kind: "edit", template: r })}
                    >
                      <Trans>Edit</Trans>
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy}
                      onClick={() => setDeleting(r)}
                    >
                      <Trans>Delete</Trans>
                    </Button>
                  </span>
                ) : null,
            },
          ]}
        />
        {error ? (
          <p className="wo__error" role="alert">
            <Trans>The change could not be saved: {error}</Trans>
          </p>
        ) : null}
      </section>
      {deleting ? (
        <Dialog
          title={t`Delete “${deletingName}”?`}
          onClose={() => setDeleting(null)}
          closeLabel={t`Cancel`}
          busy={busy}
          data-testid="asset-template-delete"
          actions={
            <>
              <Button variant="danger" disabled={busy} onClick={() => void remove(deleting)}>
                <Trans>Delete</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setDeleting(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              Assets made from it stay as they are; new assets can no longer start from it.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </>
  );
}

function AssetTemplateForm({
  template,
  scopes,
  templates,
  scopeName,
  onDone,
}: {
  /** The template being edited; null for a new one. */
  template: AssetTemplateRow | null;
  /** Where this person may keep a template: null = all sites, else a site id. */
  scopes: ReadonlyArray<string | null>;
  templates: readonly AssetTemplateRow[];
  scopeName: (siteId: string | null) => string;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const labels = useAssetLabels();
  const defs = useCustomFieldDefs().live("asset");
  const draftProblemText = useDraftProblemText();
  const quantityText = useQuantityProblemText();
  const siteOf = useRefSiteOf();
  const parts = usePartData();
  const vendors = useVendors();
  const vendorLabel = useVendorName();
  const customIds = useId();
  const ids = {
    name: useId(),
    scope: useId(),
    kind: useId(),
    category: useId(),
    manufacturer: useId(),
    model: useId(),
    criticality: useId(),
    vendor: useId(),
    life: useId(),
  };
  const firstScope = scopes.find((s) => s !== null) ?? null;
  const [values, setValues] = useState<AssetTemplateFormValues>(() =>
    template ? formFromAssetTemplate(template, defs) : emptyAssetTemplateForm(firstScope, defs),
  );
  const [nextKey, setNextKey] = useState(values.pm.length);
  const [check, setCheck] = useState<AssetTemplateFormCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [scopeRefusal, setScopeRefusal] = useState<string | null>(null);
  const scope = values.site_id;
  const scopeOptions =
    template && !scopes.includes(template.site_id) ? [template.site_id, ...scopes] : scopes;
  const unitOf = (partId: string) => parts.partById.get(partId)?.unit ?? "pc";
  // Contracts §96.2: the live vendors of the scope (org-wide ones only for an org-wide template);
  // the template's own stays listed even when it no longer fits.
  const vendorOptions = vendorsInScope(vendors.live, scope);
  const keptVendor =
    values.vendor_id && !vendorOptions.some((x) => x.id === values.vendor_id)
      ? vendors.byId.get(values.vendor_id)
      : undefined;

  // The lines as they name things now (drafts with an empty procedure or team name nothing).
  const refs = {
    pm: values.pm.map((d) => ({
      title: d.title,
      mode: "fixed" as const,
      procedure_id: d.procedure_id || null,
      team_id: d.team_id || null,
    })),
    bom: values.bom.map((b) => ({ part_id: b.part_id, qty: 1 })),
    vendor_id: values.vendor_id || null,
  };
  const blockers = assetTemplateBlockers(refs, scope, siteOf);
  const blockerName: Record<TemplateRef, string> = {
    procedure: t`a schedule's procedure`,
    team: t`a schedule's team`,
    part: t`a part of the bill of materials`,
    vendor: t`the vendor`,
  };
  /** «Not available for this scope: a part of the bill of materials, the vendor.» */
  const scopeProblem = (off: readonly TemplateRef[]): string => {
    const blockerText = off.map((b) => blockerName[b]).join(", ");
    return t`Not available for this scope: ${blockerText}.`;
  };

  const problemText = {
    empty: t`The name cannot be empty.`,
    too_long: t`At most ${ASSET_TEMPLATE_NAME_MAX} characters.`,
    taken: t`There is already a template with this name here.`,
    text_too_long: t`At most 200 characters.`,
    too_many_pm: t`At most ${ASSET_TEMPLATE_PM_MAX} PM schedules.`,
    too_many_bom: t`At most ${ASSET_TEMPLATE_BOM_MAX} lines.`,
    life_invalid: t`A whole number of months from 1 to 1200.`,
  };
  const problem = (
    key: "name" | "manufacturer" | "model" | "pm" | "bom" | "expected_life_months",
  ) => {
    const p = check?.problems[key];
    return p ? problemText[p] : undefined;
  };
  const customProblem = (defId: string): string | undefined => {
    const p: DraftProblem | undefined = check?.custom[defId];
    return p ? draftProblemText(p) : undefined;
  };

  function set<K extends keyof AssetTemplateFormValues>(
    key: K,
    value: AssetTemplateFormValues[K],
  ): void {
    setValues((v) => ({ ...v, [key]: value }));
    setCheck(null);
    setFailure(null);
    setScopeRefusal(null);
  }

  /**
   * Contracts §113.2: a Scope that some line of the form does not fit is refused — nothing leaves
   * the form silently. The select stays where it was, the lines stay, and the form names what is in
   * the way (the lines are taken off, or the scope kept).
   */
  function chooseScope(next: string | null): void {
    const off = assetTemplateBlockers(refs, next, siteOf);
    if (off.length > 0) {
      setScopeRefusal(scopeProblem(off));
      return;
    }
    setValues((v) => ({ ...v, site_id: next }));
    setCheck(null);
    setFailure(null);
    setScopeRefusal(null);
  }

  function setLine(key: string, patch: Partial<PmLineDraft>): void {
    set(
      "pm",
      values.pm.map((d) => (d.key === key ? { ...d, ...patch } : d)),
    );
  }

  function addLine(): void {
    set("pm", [...values.pm, newPmLineDraft(`pm-${nextKey}`)]);
    setNextKey((n) => n + 1);
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const found = checkAssetTemplateForm(values, {
      defs,
      templates,
      self: template?.id ?? null,
      partUnit: unitOf,
      ...(template ? { keep: template.custom_values } : {}),
    });
    setCheck(found);
    if (!found.payload) return;
    if (blockers.length > 0) {
      setFailure(scopeProblem(blockers));
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      if (template === null) {
        // A create leaves the empty defaults out.
        const payload = Object.fromEntries(
          Object.entries(found.payload).filter(([, v]) => v !== null),
        );
        payload.site_id = found.payload.site_id ?? null;
        await sync.write({ entity: "asset_template", kind: "create", payload });
      } else {
        const patch = assetTemplatePatch(assetTemplatePayloadOf(template), found.payload);
        if (Object.keys(patch).length > 0) {
          await sync.write({
            entity: "asset_template",
            entity_id: template.id,
            kind: "update",
            payload: patch,
          });
        }
      }
      onDone();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const title = template ? t`Edit asset template` : t`New asset template`;
  return (
    <form
      className="settings__form settings__panel"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={title}
      data-testid="asset-template-form"
    >
      <h2 className="settings__subtitle">{title}</h2>
      <Field label={t`Name`} htmlFor={ids.name} error={problem("name")}>
        <Input
          id={ids.name}
          value={values.name}
          maxLength={ASSET_TEMPLATE_NAME_MAX}
          invalid={problem("name") !== undefined}
          disabled={busy}
          placeholder={t`e.g. Filler`}
          data-testid="asset-template-name"
          onChange={(e) => set("name", e.target.value)}
        />
      </Field>
      <Field
        label={t`Scope`}
        htmlFor={ids.scope}
        hint={t`A template of all sites names only procedures, teams and parts of all sites.`}
        error={scopeRefusal ?? undefined}
      >
        <Select
          id={ids.scope}
          value={scope ?? ORG}
          disabled={busy}
          data-testid="asset-template-scope"
          onChange={(e) => chooseScope(e.target.value === ORG ? null : e.target.value)}
        >
          {scopeOptions.map((s) => (
            <option key={s ?? ORG} value={s ?? ORG}>
              {scopeName(s)}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Kind`} htmlFor={ids.kind} optional={t`optional`}>
        <Select
          id={ids.kind}
          value={values.kind}
          disabled={busy}
          onChange={(e) => set("kind", e.target.value as AssetTemplateFormValues["kind"])}
        >
          <option value="">{t`The form's default`}</option>
          {ASSET_KINDS.map((k) => (
            <option key={k} value={k}>
              {labels.kind[k]}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Category`} htmlFor={ids.category} optional={t`optional`}>
        <CategorySelect
          id={ids.category}
          scope="asset"
          value={values.category_id}
          onChange={(v) => set("category_id", v)}
          disabled={busy}
        />
      </Field>
      <Field
        label={t`Manufacturer`}
        htmlFor={ids.manufacturer}
        optional={t`optional`}
        error={problem("manufacturer")}
      >
        <Input
          id={ids.manufacturer}
          value={values.manufacturer}
          maxLength={200}
          disabled={busy}
          data-testid="asset-template-manufacturer"
          onChange={(e) => set("manufacturer", e.target.value)}
        />
      </Field>
      <Field label={t`Model`} htmlFor={ids.model} optional={t`optional`} error={problem("model")}>
        <Input
          id={ids.model}
          value={values.model}
          maxLength={200}
          disabled={busy}
          data-testid="asset-template-model"
          onChange={(e) => set("model", e.target.value)}
        />
      </Field>
      <Field label={t`Criticality`} htmlFor={ids.criticality} optional={t`optional`}>
        <Select
          id={ids.criticality}
          value={values.criticality}
          disabled={busy}
          onChange={(e) =>
            set("criticality", e.target.value as AssetTemplateFormValues["criticality"])
          }
        >
          <option value="">{t`Not set`}</option>
          {CRITICALITIES.map((c) => (
            <option key={c} value={c}>
              {labels.criticality[c]}
            </option>
          ))}
        </Select>
      </Field>
      {/* Contracts §96.2: the vendor a new asset takes, of this scope or org-wide. */}
      <Field label={t`Vendor`} htmlFor={ids.vendor} optional={t`optional`}>
        <Select
          id={ids.vendor}
          value={values.vendor_id}
          disabled={busy}
          onChange={(e) => set("vendor_id", e.target.value)}
          data-testid="asset-template-vendor"
        >
          <option value="">{t`No vendor`}</option>
          {keptVendor ? <option value={keptVendor.id}>{vendorLabel(keptVendor.id)}</option> : null}
          {vendorOptions.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name}
            </option>
          ))}
        </Select>
      </Field>
      {/* Contracts §102.1: the expected life a new asset takes. */}
      <Field
        label={t`Expected life (months)`}
        htmlFor={ids.life}
        optional={t`optional`}
        error={problem("expected_life_months")}
      >
        <Input
          id={ids.life}
          value={values.expected_life_months ?? ""}
          inputMode="numeric"
          disabled={busy}
          data-testid="asset-template-life"
          onChange={(e) => set("expected_life_months", e.target.value)}
        />
      </Field>
      {defs.map((def) => (
        <Field
          key={def.id}
          label={def.label}
          htmlFor={`${customIds}-${def.id}`}
          optional={t`optional`}
          error={customProblem(def.id)}
        >
          <CustomFieldInput
            id={`${customIds}-${def.id}`}
            def={def}
            draft={values.custom[def.id] ?? ""}
            disabled={busy}
            invalid={customProblem(def.id) !== undefined}
            onChange={(draft: CustomDraft) => set("custom", { ...values.custom, [def.id]: draft })}
          />
        </Field>
      ))}

      <fieldset className="asset-template__lines" data-testid="asset-template-pm">
        <legend>
          <Trans>PM schedules</Trans>
        </legend>
        <p className="ui-muted">
          <Trans>
            Each new asset gets one schedule per line; the first is due one interval after the asset
            is created. A meter line adds a counter of that name and unit to the asset.
          </Trans>
        </p>
        {values.pm.map((draft, index) => (
          <PmLineEditor
            key={draft.key}
            index={index}
            draft={draft}
            scope={scope}
            busy={busy}
            problem={check?.pm[draft.key]}
            onChange={(patch) => setLine(draft.key, patch)}
            onRemove={() =>
              set(
                "pm",
                values.pm.filter((d) => d.key !== draft.key),
              )
            }
          />
        ))}
        {problem("pm") ? (
          <p className="ui-field__error" role="alert">
            {problem("pm")}
          </p>
        ) : null}
        <Button
          size="sm"
          disabled={busy || values.pm.length >= ASSET_TEMPLATE_PM_MAX}
          onClick={addLine}
          data-testid="asset-template-pm-add"
        >
          <Trans>Add a PM schedule</Trans>
        </Button>
      </fieldset>

      <BomLinesEditor
        lines={values.bom}
        scope={scope}
        busy={busy}
        problems={check?.bom ?? {}}
        problemText={problem("bom")}
        quantityText={quantityText}
        onChange={(bom) => set("bom", bom)}
      />

      {failure ? (
        <p className="ui-field__error" role="alert">
          <Trans>The template could not be saved: {failure}</Trans>
        </p>
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy} data-testid="asset-template-save">
          {template ? t`Save template` : t`Add template`}
        </Button>
        <Button disabled={busy} onClick={onDone}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}

function PmLineEditor({
  index,
  draft,
  scope,
  busy,
  problem,
  onChange,
  onRemove,
}: {
  index: number;
  draft: PmLineDraft;
  scope: string | null;
  busy: boolean;
  problem: PmLineProblem | undefined;
  onChange: (patch: Partial<PmLineDraft>) => void;
  onRemove: () => void;
}) {
  const { t } = useLingui();
  const pmLabels = usePmLabels();
  const woLabels = useWoLabels();
  const teams = useTeams();
  const teamOptions = teamsInScope(teams.live, scope);
  const ids = {
    title: useId(),
    priority: useId(),
    rule: useId(),
    count: useId(),
    unit: useId(),
    mode: useId(),
    lead: useId(),
    meterName: useId(),
    meterUnit: useId(),
    meterInterval: useId(),
    meterLead: useId(),
    procedure: useId(),
    team: useId(),
  };
  const problemText: Record<PmLineProblem, string> = {
    title_required: t`Give the schedule a title.`,
    title_too_long: t`At most 200 characters.`,
    interval_invalid: t`Enter a whole number from 1 to ${PM_INTERVAL_MAX}.`,
    lead_invalid: t`Enter a whole number of days from 0 to ${PM_LEAD_DAYS_MAX}.`,
    meter_name_required: t`Name the counter, e.g. Run hours.`,
    meter_unit_invalid: t`Enter the counter's unit, at most 20 characters.`,
    meter_interval_invalid: t`Enter an interval above zero.`,
    meter_lead_invalid: t`Enter zero or more.`,
    estimate_invalid: t`Enter the estimate as h:mm or minutes, at most a week.`,
  };
  const n = index + 1;
  const meter = draft.rule === "meter";
  return (
    <fieldset className="asset-template__line" data-testid="asset-template-pm-line">
      <legend>
        <Trans>Schedule {n}</Trans>
      </legend>
      <Field label={t`Title`} htmlFor={ids.title}>
        <Input
          id={ids.title}
          value={draft.title}
          maxLength={200}
          disabled={busy}
          data-testid="asset-template-pm-title"
          onChange={(e) => onChange({ title: e.target.value })}
        />
      </Field>
      <Field label={t`Trigger`} htmlFor={ids.rule}>
        <Select
          id={ids.rule}
          value={draft.rule}
          disabled={busy}
          data-testid="asset-template-pm-rule"
          onChange={(e) => onChange({ rule: e.target.value as PmLineDraft["rule"] })}
        >
          <option value="calendar">{t`Calendar`}</option>
          <option value="meter">{t`Meter`}</option>
        </Select>
      </Field>
      {meter ? (
        <>
          <Field label={t`Counter`} htmlFor={ids.meterName}>
            <Input
              id={ids.meterName}
              value={draft.meter_name}
              maxLength={200}
              disabled={busy}
              placeholder={t`e.g. Run hours`}
              data-testid="asset-template-pm-meter-name"
              onChange={(e) => onChange({ meter_name: e.target.value })}
            />
          </Field>
          <Field label={t`Unit`} htmlFor={ids.meterUnit}>
            <Input
              id={ids.meterUnit}
              value={draft.meter_unit}
              maxLength={20}
              disabled={busy}
              placeholder={t`e.g. h`}
              data-testid="asset-template-pm-meter-unit"
              onChange={(e) => onChange({ meter_unit: e.target.value })}
            />
          </Field>
          <Field label={t`Every`} htmlFor={ids.meterInterval}>
            <Input
              id={ids.meterInterval}
              inputMode="decimal"
              value={draft.meter_interval}
              disabled={busy}
              data-testid="asset-template-pm-meter-interval"
              onChange={(e) => onChange({ meter_interval: e.target.value })}
            />
          </Field>
          <Field label={t`Open the work order this much early`} htmlFor={ids.meterLead}>
            <Input
              id={ids.meterLead}
              inputMode="decimal"
              value={draft.meter_lead}
              disabled={busy}
              onChange={(e) => onChange({ meter_lead: e.target.value })}
            />
          </Field>
        </>
      ) : (
        <>
          <div className="pm-form__every">
            <Field label={t`Every`} htmlFor={ids.count}>
              <Input
                id={ids.count}
                type="number"
                inputMode="numeric"
                min={1}
                max={PM_INTERVAL_MAX}
                value={draft.interval_count}
                disabled={busy}
                data-testid="asset-template-pm-count"
                onChange={(e) => onChange({ interval_count: e.target.value })}
              />
            </Field>
            <Field label={t`Unit`} htmlFor={ids.unit}>
              <Select
                id={ids.unit}
                value={draft.interval_unit}
                disabled={busy}
                data-testid="asset-template-pm-unit"
                onChange={(e) => onChange({ interval_unit: e.target.value as PmIntervalUnit })}
              >
                {PM_INTERVAL_UNITS.map((u) => (
                  <option key={u} value={u}>
                    {pmLabels.unit[u]}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <Field label={t`Schedule type`} htmlFor={ids.mode} hint={pmLabels.modeHint[draft.mode]}>
            <Select
              id={ids.mode}
              value={draft.mode}
              disabled={busy}
              onChange={(e) => onChange({ mode: e.target.value as PmMode })}
            >
              <option value="fixed">{pmLabels.mode.fixed}</option>
              <option value="floating">{pmLabels.mode.floating}</option>
            </Select>
          </Field>
          <Field label={t`Lead time, days`} htmlFor={ids.lead}>
            <Input
              id={ids.lead}
              type="number"
              inputMode="numeric"
              min={0}
              max={PM_LEAD_DAYS_MAX}
              value={draft.lead_days}
              disabled={busy}
              onChange={(e) => onChange({ lead_days: e.target.value })}
            />
          </Field>
        </>
      )}
      <Field label={t`Priority`} htmlFor={ids.priority} optional={t`optional`}>
        <Select
          id={ids.priority}
          value={draft.priority}
          disabled={busy}
          onChange={(e) => onChange({ priority: e.target.value as Priority | "" })}
        >
          <option value="">{t`The form's default`}</option>
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {woLabels.priority[p]}
            </option>
          ))}
        </Select>
      </Field>
      <ProcedurePicker
        id={ids.procedure}
        siteId={scope ?? ""}
        value={draft.procedure_id}
        onChange={(v) => onChange({ procedure_id: v })}
        disabled={busy}
      />
      <EstimateField
        value={draft.estimate}
        onChange={(v) => onChange({ estimate: v })}
        disabled={busy}
      />
      <Field label={t`Team`} htmlFor={ids.team} optional={t`optional`}>
        <Select
          id={ids.team}
          value={draft.team_id}
          disabled={busy}
          onChange={(e) => onChange({ team_id: e.target.value })}
        >
          <option value="">{t`No team`}</option>
          {draft.team_id !== "" && !teamOptions.some((x) => x.id === draft.team_id) ? (
            <option value={draft.team_id}>{t`Unknown team`}</option>
          ) : null}
          {teamOptions.map((team) => (
            <option key={team.id} value={team.id}>
              {team.name}
            </option>
          ))}
        </Select>
      </Field>
      {problem ? (
        <p className="ui-field__error" role="alert" data-testid="asset-template-pm-problem">
          {problemText[problem]}
        </p>
      ) : null}
      <Button size="sm" variant="danger" disabled={busy} onClick={onRemove}>
        <Trans>Remove schedule {n}</Trans>
      </Button>
    </fieldset>
  );
}

/** How many search hits the part picker shows. */
const PART_HITS = 8;

function BomLinesEditor({
  lines,
  scope,
  busy,
  problems,
  problemText,
  quantityText,
  onChange,
}: {
  lines: AssetTemplateFormValues["bom"];
  scope: string | null;
  busy: boolean;
  problems: Readonly<Record<string, Parameters<ReturnType<typeof useQuantityProblemText>>[0]>>;
  problemText: string | undefined;
  quantityText: ReturnType<typeof useQuantityProblemText>;
  onChange: (lines: AssetTemplateFormValues["bom"]) => void;
}) {
  const { t } = useLingui();
  const data = usePartData();
  const searchId = useId();
  const qtyIds = useId();
  const [query, setQuery] = useState("");
  // Parts a template of this scope may name: org-wide ones, and the site's for a site's template.
  const candidates = useMemo(
    () =>
      data.parts.filter(
        (p) =>
          (p.site_id === null || p.site_id === scope) && !lines.some((l) => l.part_id === p.id),
      ),
    [data.parts, scope, lines],
  );
  const hits = query.trim() === "" ? [] : searchParts(candidates, query).slice(0, PART_HITS);
  const label = (p: PartRow | undefined, id: string) =>
    p ? (p.code ? `${p.code} · ${p.name}` : p.name) : t`Unknown part ${id}`;
  return (
    <fieldset className="asset-template__lines" data-testid="asset-template-bom">
      <legend>
        <Trans>Bill of materials</Trans>
      </legend>
      {lines.length === 0 ? (
        <p className="ui-muted">
          <Trans>No parts yet: each new asset gets these parts on its bill of materials.</Trans>
        </p>
      ) : (
        <ul className="asset-template__bom">
          {lines.map((line) => {
            const part = data.partById.get(line.part_id);
            const unit = part?.unit ?? "pc";
            const partLabel = label(part, line.part_id);
            const problem = problems[line.part_id];
            return (
              <li key={line.part_id} data-testid="asset-template-bom-line">
                <Field
                  label={t`Quantity of ${partLabel}`}
                  htmlFor={`${qtyIds}-${line.part_id}`}
                  hint={unit}
                  error={problem ? quantityText(problem, unit) : undefined}
                >
                  <Input
                    id={`${qtyIds}-${line.part_id}`}
                    inputMode="decimal"
                    value={line.qty}
                    disabled={busy}
                    invalid={problem !== undefined}
                    data-testid="asset-template-bom-qty"
                    onChange={(e) =>
                      onChange(
                        lines.map((l) =>
                          l.part_id === line.part_id ? { ...l, qty: e.target.value } : l,
                        ),
                      )
                    }
                  />
                </Field>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => onChange(lines.filter((l) => l.part_id !== line.part_id))}
                >
                  <Trans>Remove {partLabel}</Trans>
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {problemText ? (
        <p className="ui-field__error" role="alert">
          {problemText}
        </p>
      ) : null}
      {lines.length < ASSET_TEMPLATE_BOM_MAX ? (
        <>
          <Field label={t`Add a part`} htmlFor={searchId} optional={t`code or name`}>
            <Input
              id={searchId}
              type="search"
              value={query}
              autoComplete="off"
              disabled={busy}
              data-testid="asset-template-bom-search"
              onChange={(e) => setQuery(e.target.value)}
            />
          </Field>
          {hits.length > 0 ? (
            <ul className="wo-template__options">
              {hits.map((p) => (
                <li key={p.id}>
                  <Button
                    size="sm"
                    disabled={busy}
                    data-testid="asset-template-bom-option"
                    onClick={() => {
                      onChange([...lines, { part_id: p.id, qty: "1" }]);
                      setQuery("");
                    }}
                  >
                    {label(p, p.id)}
                  </Button>
                  <span className="ui-muted"> · {p.unit}</span>
                </li>
              ))}
            </ul>
          ) : query.trim() !== "" ? (
            <p className="ui-muted">
              <Trans>No part matches.</Trans>
            </p>
          ) : null}
        </>
      ) : null}
    </fieldset>
  );
}
