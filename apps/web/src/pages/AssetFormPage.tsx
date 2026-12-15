// `/assets/new` and `/assets/:id/edit` (plan 4.2; contracts §21, §28), manager and up. Name is
// required; an empty code lets the authority number the asset (`A-0042`); the category is one of
// the live asset categories. A new asset is one
// `asset` create through `useSync().write`; an edit writes one update with only the changed
// fields (the UI sends patches, never whole forms). `?location=` and `?parent=` preselect. The
// organization's asset custom fields (contracts §41) follow the built-in ones; their values are
// separate `custom_field_value` ops, only the changed ones on an edit. Contracts §84.2: the vendor
// (a live one of the site or org-wide), the warranty's last day (stored as the end of that day in
// the site's zone) and the service contract. Contracts §85.2: a new asset may start **From
// template…** (the §77 fill rule: what the person typed stays); its Add asset then writes the
// asset, its custom values, the template's counters, PM schedules and BOM lines in one `writeMany`.
// Contracts §102.3: Purchase and value — the purchase day, its cost (two decimals at most) and the
// expected life in months (a template may fill the life).

import "./assets.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  ASSET_KINDS,
  ASSET_STATUSES,
  type AssetKind,
  type AssetStatus,
  CRITICALITIES,
  type Criticality,
  isCalendarDate,
  moneyText,
  SERVICE_CONTRACT_MAX,
} from "@lkup/schema";
import type { LocalWrite } from "@lkup/sync";
import { Button, EmptyState, Field, Input, PageHeader, Select, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { CustomFieldInput } from "../components/CustomFieldInput.tsx";
import { TemplatePickerView } from "../components/TemplatePicker.tsx";
import { useVendorName } from "../components/VendorFact.tsx";
import { type AssetTemplateDrop, fillAssetFromTemplate } from "../lib/asset-form-template.ts";
import { codeKey } from "../lib/asset-qr.ts";
import {
  type AssetTemplateRow,
  type TemplateUseDrop,
  templateUseWrites,
  useAssetTemplates,
  useTemplateUse,
} from "../lib/asset-templates.ts";
import {
  type AssetRow,
  compareAssets,
  descendantsOf,
  formatPath,
  locationPath,
  wouldCycle,
} from "../lib/asset-tree.ts";
import { costText, parseLifeMonths, parsePurchaseCost } from "../lib/asset-value.ts";
import {
  type AssetData,
  changedFields,
  ManagerGate,
  useAssetData,
  useAssetLabels,
  useWritableSites,
} from "../lib/assets.tsx";
import { CategorySelect, useCategories } from "../lib/categories.tsx";
import {
  type CustomDraft,
  type DraftProblem,
  draftsOf,
  draftWrites,
} from "../lib/custom-fields.ts";
import { useCustomFieldDefs, useCustomValues, useDraftProblemText } from "../lib/custom-fields.tsx";
import { checkProcedureOptions, washdownProcedureOptions } from "../lib/inspections.ts";
import { useModuleEnabled } from "../lib/modules.ts";
import { useVendors, vendorsInScope } from "../lib/vendors.ts";
import { dateInZone, endOfDayMs, safeZone } from "../lib/wo-form.ts";
import { assetChain } from "../shell/asset-crumbs.ts";
import { useCrumbs } from "../shell/crumbs.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useLive, useRecord } from "../sync/replica.ts";

interface AssetFormValues {
  name: string;
  code: string;
  kind: AssetKind;
  parent_id: string;
  location_id: string;
  manufacturer: string;
  model: string;
  serial: string;
  status: AssetStatus;
  criticality: Criticality | "";
  site_id: string;
  category_id: string;
  /** Contracts §84.2: a vendor id or empty. */
  vendor_id: string;
  /** Contracts §170.2: the machine's operator check — a procedure id or empty. */
  check_procedure_id: string;
  /** Contracts §172.2: the machine's washdown checklist — a procedure id or empty. */
  washdown_procedure_id: string;
  /** `YYYY-MM-DD` on the site's calendar, or empty. */
  warranty_until: string;
  service_contract: string;
  /** Contracts §102.1: the purchase day `YYYY-MM-DD`, the cost as typed, the life in months. */
  purchase_date: string;
  purchase_cost: string;
  expected_life_months: string;
}

type Stored = Record<keyof AssetFormValues, string | null>;

/** The form's values as the columns store them: empty text is null, text is trimmed. */
export function storedValues(v: AssetFormValues): Stored {
  const text = (s: string) => (s.trim() === "" ? null : s.trim());
  return {
    name: v.name.trim(),
    code: text(v.code),
    kind: v.kind,
    parent_id: v.parent_id || null,
    location_id: v.location_id || null,
    manufacturer: text(v.manufacturer),
    model: text(v.model),
    serial: text(v.serial),
    status: v.status,
    criticality: v.criticality || null,
    site_id: v.site_id,
    category_id: v.category_id || null,
    vendor_id: v.vendor_id || null,
    check_procedure_id: v.check_procedure_id || null,
    washdown_procedure_id: v.washdown_procedure_id || null,
    warranty_until: v.warranty_until || null,
    service_contract: text(v.service_contract),
    purchase_date: v.purchase_date || null,
    // Normalized (`18500.5` and `18 500,50` are one value), so an edit sends only real changes.
    purchase_cost: normalized(parsePurchaseCost(v.purchase_cost), v.purchase_cost, moneyText),
    expected_life_months: normalized(
      parseLifeMonths(v.expected_life_months),
      v.expected_life_months,
      String,
    ),
  };
}

/** A parsed number as the stored text, null when empty; the raw text when it does not parse. */
function normalized(
  parsed: { value: number | null } | { problem: string },
  raw: string,
  write: (n: number) => string,
): string | null {
  if ("problem" in parsed) return raw.trim();
  return parsed.value === null ? null : write(parsed.value);
}

/**
 * The payload of stored values: the warranty's day becomes the last millisecond of that day in
 * the site's zone (contracts §84.2); everything else as stored.
 */
export function payloadOf(stored: Partial<Stored>, zone: string): Record<string, unknown> {
  const out: Record<string, unknown> = { ...stored };
  if ("warranty_until" in stored) {
    out.warranty_until = stored.warranty_until ? endOfDayMs(stored.warranty_until, zone) : null;
  }
  // Contracts §102.1: the cost and the life as numbers.
  if ("purchase_cost" in stored) {
    const parsed = parsePurchaseCost(stored.purchase_cost ?? "");
    out.purchase_cost = "value" in parsed ? parsed.value : null;
  }
  if ("expected_life_months" in stored) {
    const parsed = parseLifeMonths(stored.expected_life_months ?? "");
    out.expected_life_months = "value" in parsed ? parsed.value : null;
  }
  return out;
}

function valuesOf(
  a: AssetRow,
  zone: string,
  checkProcedureId: string | null,
  washdownProcedureId: string | null,
): AssetFormValues {
  return {
    name: a.name,
    code: a.code ?? "",
    kind: a.kind as AssetKind,
    parent_id: a.parent_id ?? "",
    location_id: a.location_id ?? "",
    manufacturer: a.manufacturer ?? "",
    model: a.model ?? "",
    serial: a.serial ?? "",
    status: a.status as AssetStatus,
    criticality: (a.criticality ?? "") as Criticality | "",
    site_id: a.site_id,
    category_id: a.category_id ?? "",
    vendor_id: a.vendor_id ?? "",
    check_procedure_id: checkProcedureId ?? "",
    washdown_procedure_id: washdownProcedureId ?? "",
    warranty_until: typeof a.warranty_until === "number" ? dateInZone(a.warranty_until, zone) : "",
    service_contract: a.service_contract ?? "",
    purchase_date: a.purchase_date ?? "",
    purchase_cost: costText(a.purchase_cost),
    expected_life_months:
      typeof a.expected_life_months === "number" ? String(a.expected_life_months) : "",
  };
}

/** A well-formed id for the dry run of a template's writes (never written). */
const PREVIEW_ID = "00000000000000000000000000";

export function AssetFormPage() {
  return (
    <ManagerGate>
      <AssetFormScreen />
    </ManagerGate>
  );
}

function AssetFormScreen() {
  const { t } = useLingui();
  const { id } = useParams();
  const [params] = useSearchParams();
  const data = useAssetData();
  const sites = useWritableSites();
  const editing = id !== undefined;
  const current = editing ? data.assetById.get(id) : undefined;
  // Contracts §170.2, §172.2: `check_procedure_id` and `washdown_procedure_id` are not on the shared
  // asset row; the record has them.
  const record = useRecord("asset", id);
  const zoneOf = useSiteZones();

  if (editing && !current) {
    return (
      <>
        <PageHeader title={t`Edit asset`} />
        <EmptyState
          title={<Trans>Asset not found</Trans>}
          description={
            <Trans>It may belong to another site, or it has not reached this device yet.</Trans>
          }
          action={
            <Link to="/assets" className="ui-btn ui-btn--secondary">
              {t`Back to assets`}
            </Link>
          }
        />
      </>
    );
  }
  if (sites.length === 0) {
    return (
      <EmptyState
        title={<Trans>No site to add assets to</Trans>}
        description={<Trans>You need the manager role on a site to add assets there.</Trans>}
      />
    );
  }

  let initial: AssetFormValues;
  if (current) {
    initial = valuesOf(
      current,
      zoneOf(current.site_id),
      fieldString(record, "check_procedure_id"),
      fieldString(record, "washdown_procedure_id"),
    );
  } else {
    const parent = data.assetById.get(params.get("parent") ?? "");
    const location = data.locationById.get(params.get("location") ?? "");
    const siteId =
      [parent?.site_id, location?.site_id].find((s) => s && sites.some((w) => w.id === s)) ??
      sites[0]?.id ??
      "";
    initial = {
      name: "",
      code: "",
      kind: parent ? "sub_assembly" : "machine",
      parent_id: parent && parent.site_id === siteId ? parent.id : "",
      location_id: location && location.site_id === siteId ? location.id : "",
      manufacturer: "",
      model: "",
      serial: "",
      status: "operational",
      criticality: "",
      site_id: siteId,
      category_id: "",
      vendor_id: "",
      check_procedure_id: "",
      washdown_procedure_id: "",
      warranty_until: "",
      service_contract: "",
      purchase_date: "",
      purchase_cost: "",
      expected_life_months: "",
    };
  }
  return <AssetForm key={id ?? "new"} current={current} initial={initial} data={data} />;
}

/** A site's IANA zone by id (the warranty's calendar, contracts §84.2). */
function useSiteZones(): (siteId: string) => string {
  const sites = useLive("site");
  return useMemo(() => {
    const zones = new Map(sites.map((s) => [s.entity_id, safeZone(fieldString(s, "timezone"))]));
    return (siteId: string) => zones.get(siteId) ?? safeZone(null);
  }, [sites]);
}

function AssetForm({
  current,
  initial,
  data,
}: {
  current: AssetRow | undefined;
  initial: AssetFormValues;
  data: AssetData;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const navigate = useNavigate();
  const labels = useAssetLabels();
  const sites = useWritableSites();
  const zoneOf = useSiteZones();
  const vendors = useVendors();
  const procedures = useLive("procedure");
  const vendorsOn = useModuleEnabled("vendors");
  const vendorLabel = useVendorName();
  const defs = useCustomFieldDefs().live("asset");
  const customValues = useCustomValues("asset", current?.id ?? "");
  const draftProblemText = useDraftProblemText();
  const customIds = useId();
  const [customBefore] = useState(() => draftsOf(defs, customValues));
  const [custom, setCustom] = useState<Record<string, CustomDraft>>(customBefore);
  const [customErrors, setCustomErrors] = useState<Record<string, DraftProblem>>({});
  const customErrorText = (id: string): string | undefined => {
    const problem = customErrors[id];
    return problem ? draftProblemText(problem) : undefined;
  };
  const [v, setV] = useState<AssetFormValues>(initial);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<keyof AssetFormValues, string>>>(
    {},
  );
  const [busy, setBusy] = useState(false);
  // Contracts §85.2: From template… on a new asset; what the person typed or picked stays.
  const templates = useAssetTemplates();
  const templateUse = useTemplateUse();
  const assetCategories = useCategories().live("asset");
  const [template, setTemplate] = useState<AssetTemplateRow | null>(null);
  const [dropped, setDropped] = useState<AssetTemplateDrop[]>([]);
  const [typed, setTyped] = useState<ReadonlySet<string>>(new Set());
  const [customTyped, setCustomTyped] = useState<ReadonlySet<string>>(new Set());
  const ids = {
    name: useId(),
    code: useId(),
    kind: useId(),
    parent: useId(),
    location: useId(),
    manufacturer: useId(),
    model: useId(),
    serial: useId(),
    status: useId(),
    criticality: useId(),
    site: useId(),
    category: useId(),
    vendor: useId(),
    check: useId(),
    washdown: useId(),
    warranty: useId(),
    contract: useId(),
    purchaseDate: useId(),
    purchaseCost: useId(),
    life: useId(),
  };

  const set = <K extends keyof AssetFormValues>(key: K, value: AssetFormValues[K]) => {
    setV((prev) => ({ ...prev, [key]: value }));
    setFieldErrors((prev) => ({ ...prev, [key]: undefined }));
    setTyped((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
  };

  function pickTemplate(picked: AssetTemplateRow): void {
    const fill = fillAssetFromTemplate(
      picked,
      { values: v, initial, typed, custom, customInitial: customBefore, customTyped },
      {
        defs,
        categoryFits: (id) => assetCategories.some((c) => c.id === id),
        vendorFits: (id) => vendorsInScope(vendors.live, v.site_id).some((x) => x.id === id),
      },
    );
    setV(fill.values);
    setCustom(fill.custom);
    setDropped(fill.dropped);
    setTemplate(picked);
  }

  // What the template makes with the asset at the chosen site (counts and notes; the ids of this
  // dry run are never written).
  const use = useMemo(
    () =>
      template
        ? templateUseWrites(
            template,
            { id: PREVIEW_ID, site_id: v.site_id },
            templateUse.contextAt(v.site_id),
          )
        : null,
    [template, v.site_id, templateUse],
  );

  const excluded = useMemo(() => {
    if (!current) return new Set<string>();
    const out = descendantsOf(current.id, data.assets);
    out.add(current.id);
    return out;
  }, [current, data.assets]);
  const parentOptions = data.assets
    .filter((a) => a.site_id === v.site_id && !excluded.has(a.id))
    .sort(compareAssets);
  const locationOptions = data.locations
    .filter((l) => l.site_id === v.site_id)
    .map((l) => ({ id: l.id, path: formatPath(locationPath(l.id, data.locationById)) }))
    .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));

  function changeSite(siteId: string): void {
    // A site's template of another site no longer applies (an org-wide one does).
    if (template && template.site_id !== null && template.site_id !== siteId) {
      setTemplate(null);
      setDropped([]);
    }
    setV((prev) => ({
      ...prev,
      site_id: siteId,
      parent_id: data.assetById.get(prev.parent_id)?.site_id === siteId ? prev.parent_id : "",
      location_id:
        data.locationById.get(prev.location_id)?.site_id === siteId ? prev.location_id : "",
      // Contracts §84.2: a vendor of the other site no longer fits.
      vendor_id: vendorsInScope(vendors.live, siteId).some((x) => x.id === prev.vendor_id)
        ? prev.vendor_id
        : "",
      // Contracts §170.2: …nor a check procedure of the other site (an org-wide one does).
      check_procedure_id: checkProcedureOptions(procedures, siteId).some(
        (x) => x.id === prev.check_procedure_id,
      )
        ? prev.check_procedure_id
        : "",
      // Contracts §172.2: …nor a washdown checklist of the other site.
      washdown_procedure_id: washdownProcedureOptions(procedures, siteId).some(
        (x) => x.id === prev.washdown_procedure_id,
      )
        ? prev.washdown_procedure_id
        : "",
    }));
  }
  // Contracts §170.2: the machine's check — the site's and org-wide procedures switched to Operator
  // check; the one it has stays listed when it was unmarked, deactivated or removed meanwhile.
  const checkOptions = checkProcedureOptions(procedures, v.site_id);
  const keptCheck =
    v.check_procedure_id && !checkOptions.some((x) => x.id === v.check_procedure_id)
      ? procedures.find((p) => p.entity_id === v.check_procedure_id)
      : undefined;
  // Contracts §172.2: the machine's washdown checklist — the site's and org-wide lists; the one it
  // has stays listed when it was unmarked, deactivated or removed meanwhile.
  const washdownOptions = washdownProcedureOptions(procedures, v.site_id);
  // (`useRecord` also finds a list deleted since, which `useLive` would not.)
  const currentList = useRecord("procedure", v.washdown_procedure_id || undefined);
  const keptWashdown =
    v.washdown_procedure_id && !washdownOptions.some((x) => x.id === v.washdown_procedure_id)
      ? currentList
      : undefined;
  // The live vendors of the site and org-wide ones; the current one stays listed (even removed).
  const vendorOptions = vendorsInScope(vendors.live, v.site_id);
  const keptVendor =
    v.vendor_id && !vendorOptions.some((x) => x.id === v.vendor_id)
      ? vendors.byId.get(v.vendor_id)
      : undefined;

  function validate(stored: Stored): boolean {
    const errors: Partial<Record<keyof AssetFormValues, string>> = {};
    if (!stored.name) errors.name = t`The name cannot be empty.`;
    else if (stored.name.length > 200) errors.name = t`At most 200 characters.`;
    if (stored.code) {
      if (stored.code.length > 64) errors.code = t`At most 64 characters.`;
      const taken = data.allAssets.find(
        (a) =>
          a.id !== current?.id &&
          a.site_id === stored.site_id &&
          a.code !== null &&
          codeKey(a.code) === codeKey(stored.code ?? ""),
      );
      if (taken) {
        const other = taken.name;
        errors.code = taken.deleted
          ? t`A removed asset of this site still holds this code.`
          : t`${other} already has this code on this site.`;
      }
    } else if (current && initial.code.trim() !== "") {
      errors.code = t`The code cannot be removed: labels already carry it.`;
    }
    for (const key of ["manufacturer", "model", "serial"] as const) {
      if ((stored[key]?.length ?? 0) > 200) errors[key] = t`At most 200 characters.`;
    }
    if ((stored.service_contract?.length ?? 0) > SERVICE_CONTRACT_MAX) {
      errors.service_contract = t`At most ${SERVICE_CONTRACT_MAX} characters.`;
    }
    if (stored.warranty_until && endOfDayMs(stored.warranty_until, "UTC") === null) {
      errors.warranty_until = t`Enter a date.`;
    }
    // Contracts §102.3: a day, an amount of up to two decimals, whole months 1–1200.
    if (stored.purchase_date && !isCalendarDate(stored.purchase_date)) {
      errors.purchase_date = t`Enter a date.`;
    }
    const cost = parsePurchaseCost(v.purchase_cost);
    if ("problem" in cost) {
      errors.purchase_cost =
        cost.problem === "decimals"
          ? t`Up to 2 decimal places.`
          : cost.problem === "too_large"
            ? t`At most 10,000,000,000.`
            : t`Enter an amount of 0 or more.`;
    }
    if ("problem" in parseLifeMonths(v.expected_life_months)) {
      errors.expected_life_months = t`A whole number of months from 1 to 1200.`;
    }
    const byId = new Map(data.assets.map((a) => [a.id, a]));
    if (current && stored.parent_id && wouldCycle(current.id, stored.parent_id, byId)) {
      errors.parent_id = t`An asset cannot sit under itself or one of its parts.`;
    }
    if (!sites.some((s) => s.id === stored.site_id)) errors.site_id = t`Choose a site.`;
    setFieldErrors(errors);
    return Object.keys(errors).length === 0;
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const stored = storedValues(v);
    const ok = validate(stored);
    // Contracts §41: only the custom fields whose draft changed since the form opened.
    const changed: Record<string, CustomDraft> = {};
    for (const [defId, draft] of Object.entries(custom)) {
      if (draft !== customBefore[defId]) changed[defId] = draft;
    }
    const customWrites = (id: string) =>
      draftWrites(
        { entity: "asset", id, site_id: stored.site_id ?? "" },
        defs,
        customValues,
        changed,
      );
    const problems = customWrites(current?.id ?? "").problems;
    setCustomErrors(problems);
    if (!ok || Object.keys(problems).length > 0) return;
    setBusy(true);
    setError(null);
    try {
      if (current) {
        // Only what the person changed since the form opened: a field someone else changed
        // meanwhile is not written back.
        const patch = changedFields(storedValues(initial), stored);
        if (Object.keys(patch).length > 0) {
          await sync.write({
            entity: "asset",
            entity_id: current.id,
            kind: "update",
            payload: payloadOf(patch, zoneOf(stored.site_id ?? "")),
          });
        }
        for (const write of customWrites(current.id).writes) await sync.write(write);
        navigate(`/assets/${current.id}`);
      } else {
        const given: Partial<Stored> = {};
        for (const [key, value] of Object.entries(stored) as [keyof Stored, string | null][]) {
          if (value !== null) given[key] = value;
        }
        const payload = payloadOf(given, zoneOf(stored.site_id ?? ""));
        if (template && (template.site_id === null || template.site_id === stored.site_id)) {
          // Contracts §85.2: the asset, its values and what the template makes, one `writeMany`.
          const ctx = templateUse.contextAt(stored.site_id ?? "");
          const id = ctx.newId();
          const asset = { id, site_id: stored.site_id ?? "" };
          const writes: LocalWrite[] = [
            { entity: "asset", entity_id: id, kind: "create", payload },
            ...customWrites(id).writes,
            ...templateUseWrites(template, asset, ctx).writes,
          ];
          await sync.writeMany(writes);
          navigate(`/assets/${id}`);
          return;
        }
        const op = await sync.write({ entity: "asset", kind: "create", payload });
        for (const write of customWrites(op.entity_id).writes) await sync.write(write);
        navigate(`/assets/${op.entity_id}`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const title = current ? t`Edit asset` : t`New asset`;
  const back = current ? `/assets/${current.id}` : "/assets";
  // Contracts §182.2: the edit form leads up to the machine (Assets › its places › the machine).
  useCrumbs(current ? assetChain(current, data.assetById, data.locationById, t`Assets`) : null);
  return (
    <>
      <PageHeader
        title={title}
        label={
          current ? <span className="ui-mono">{current.code ?? current.name}</span> : undefined
        }
      />
      <form
        className="settings__form asset-form"
        onSubmit={onSubmit}
        noValidate
        aria-label={title}
        data-testid="asset-form"
      >
        {current ? null : (
          <AssetTemplateChoice
            templates={templates.live}
            siteId={v.site_id}
            template={template}
            dropped={dropped}
            use={use}
            disabled={busy}
            onPick={pickTemplate}
            onRemove={() => {
              setTemplate(null);
              setDropped([]);
            }}
          />
        )}
        <Field label={t`Name`} htmlFor={ids.name} error={fieldErrors.name}>
          <Input
            id={ids.name}
            value={v.name}
            onChange={(e) => set("name", e.target.value)}
            maxLength={200}
            invalid={Boolean(fieldErrors.name)}
            autoFocus={!current}
          />
        </Field>
        <Field
          label={t`Code`}
          htmlFor={ids.code}
          optional={t`optional`}
          hint={current ? undefined : t`Leave empty and the server numbers it, like A-0042.`}
          error={fieldErrors.code}
        >
          <Input
            id={ids.code}
            value={v.code}
            onChange={(e) => set("code", e.target.value)}
            maxLength={64}
            className="ui-mono"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            invalid={Boolean(fieldErrors.code)}
          />
        </Field>
        {sites.length > 1 ? (
          <Field label={t`Site`} htmlFor={ids.site} error={fieldErrors.site_id}>
            <Select id={ids.site} value={v.site_id} onChange={(e) => changeSite(e.target.value)}>
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <Field label={t`Kind`} htmlFor={ids.kind}>
          <Select
            id={ids.kind}
            value={v.kind}
            onChange={(e) => set("kind", e.target.value as AssetKind)}
          >
            {ASSET_KINDS.map((k) => (
              <option key={k} value={k}>
                {labels.kind[k]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t`Location`} htmlFor={ids.location} optional={t`optional`}>
          <Select
            id={ids.location}
            value={v.location_id}
            onChange={(e) => set("location_id", e.target.value)}
          >
            <option value="">{t`No location`}</option>
            {locationOptions.map((l) => (
              <option key={l.id} value={l.id}>
                {l.path}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label={t`Part of`}
          htmlFor={ids.parent}
          optional={t`optional`}
          error={fieldErrors.parent_id}
        >
          <Select
            id={ids.parent}
            value={v.parent_id}
            onChange={(e) => set("parent_id", e.target.value)}
            invalid={Boolean(fieldErrors.parent_id)}
          >
            <option value="">{t`Not part of another asset`}</option>
            {parentOptions.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code ? `${a.code} · ${a.name}` : a.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t`Status`} htmlFor={ids.status}>
          <Select
            id={ids.status}
            value={v.status}
            onChange={(e) => set("status", e.target.value as AssetStatus)}
          >
            {ASSET_STATUSES.map((s) => (
              <option key={s} value={s}>
                {labels.status[s]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t`Criticality`} htmlFor={ids.criticality} optional={t`optional`}>
          <Select
            id={ids.criticality}
            value={v.criticality}
            onChange={(e) => set("criticality", e.target.value as Criticality | "")}
          >
            <option value="">{t`Not set`}</option>
            {CRITICALITIES.map((c) => (
              <option key={c} value={c}>
                {labels.criticality[c]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t`Category`} htmlFor={ids.category} optional={t`optional`}>
          <CategorySelect
            id={ids.category}
            scope="asset"
            value={v.category_id}
            onChange={(value) => set("category_id", value)}
          />
        </Field>
        <Field
          label={t`Manufacturer`}
          htmlFor={ids.manufacturer}
          optional={t`optional`}
          error={fieldErrors.manufacturer}
        >
          <Input
            id={ids.manufacturer}
            value={v.manufacturer}
            onChange={(e) => set("manufacturer", e.target.value)}
            maxLength={200}
          />
        </Field>
        <Field
          label={t`Model`}
          htmlFor={ids.model}
          optional={t`optional`}
          error={fieldErrors.model}
        >
          <Input
            id={ids.model}
            value={v.model}
            onChange={(e) => set("model", e.target.value)}
            maxLength={200}
          />
        </Field>
        <Field
          label={t`Serial number`}
          htmlFor={ids.serial}
          optional={t`optional`}
          error={fieldErrors.serial}
        >
          <Input
            id={ids.serial}
            value={v.serial}
            onChange={(e) => set("serial", e.target.value)}
            maxLength={200}
            className="ui-mono"
            autoCorrect="off"
            spellCheck={false}
          />
        </Field>
        {/* Contracts §95.1: only while Vendors are on — or a vendor is set already. */}
        {vendorsOn || v.vendor_id !== "" ? (
          <Field label={t`Vendor`} htmlFor={ids.vendor} optional={t`optional`}>
            <Select
              id={ids.vendor}
              value={v.vendor_id}
              onChange={(e) => set("vendor_id", e.target.value)}
              data-testid="asset-vendor"
            >
              <option value="">{t`No vendor`}</option>
              {keptVendor ? (
                <option value={keptVendor.id}>{vendorLabel(keptVendor.id)}</option>
              ) : null}
              {vendorOptions.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        {/* Contracts §170.2: the machine's operator check, one per machine; managers pick it. */}
        <Field
          label={t`Operator check`}
          htmlFor={ids.check}
          optional={t`optional`}
          hint={
            checkOptions.length === 0 && !keptCheck
              ? t`Switch a procedure to Operator check first (Procedures).`
              : t`Operators of the site answer it from the scan.`
          }
        >
          <Select
            id={ids.check}
            value={v.check_procedure_id}
            onChange={(e) => set("check_procedure_id", e.target.value)}
            data-testid="asset-check-procedure"
          >
            <option value="">{t`None`}</option>
            {keptCheck ? (
              <option value={keptCheck.entity_id}>{fieldString(keptCheck, "title") ?? ""}</option>
            ) : null}
            {checkOptions.map((x) => (
              <option key={x.id} value={x.id}>
                {x.title}
              </option>
            ))}
          </Select>
        </Field>
        {/* Contracts §172.2: the machine's washdown checklist, one per machine beside its check. */}
        <Field
          label={t`Washdown checklist`}
          htmlFor={ids.washdown}
          optional={t`optional`}
          hint={
            washdownOptions.length === 0 && !keptWashdown
              ? t`Use a procedure as a washdown checklist first (Procedures, Operator check).`
              : t`The crew answers it on Washdown done.`
          }
        >
          <Select
            id={ids.washdown}
            value={v.washdown_procedure_id}
            onChange={(e) => set("washdown_procedure_id", e.target.value)}
            data-testid="asset-washdown-procedure"
          >
            <option value="">{t`None`}</option>
            {keptWashdown ? (
              <option value={keptWashdown.entity_id}>
                {fieldString(keptWashdown, "title") ?? ""}
              </option>
            ) : null}
            {washdownOptions.map((x) => (
              <option key={x.id} value={x.id}>
                {x.title}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label={t`Warranty until`}
          htmlFor={ids.warranty}
          optional={t`optional`}
          hint={t`The last day of the warranty. Managers are reminded 30 days before.`}
          error={fieldErrors.warranty_until}
        >
          <Input
            id={ids.warranty}
            type="date"
            value={v.warranty_until}
            onChange={(e) => set("warranty_until", e.target.value)}
            invalid={Boolean(fieldErrors.warranty_until)}
            data-testid="asset-warranty-until"
          />
        </Field>
        <Field
          label={t`Service contract`}
          htmlFor={ids.contract}
          optional={t`optional`}
          error={fieldErrors.service_contract}
        >
          <Textarea
            id={ids.contract}
            value={v.service_contract}
            onChange={(e) => set("service_contract", e.target.value)}
            maxLength={SERVICE_CONTRACT_MAX}
            rows={2}
            data-testid="asset-service-contract"
          />
        </Field>
        {/* Contracts §102.3: what it cost and how long it should last — the asset page's value. */}
        <fieldset className="asset-form__group" data-testid="asset-purchase">
          <legend className="asset-form__legend">
            <Trans>Purchase and value</Trans>
          </legend>
          <Field
            label={t`Purchase date`}
            htmlFor={ids.purchaseDate}
            optional={t`optional`}
            error={fieldErrors.purchase_date}
          >
            <Input
              id={ids.purchaseDate}
              type="date"
              value={v.purchase_date}
              onChange={(e) => set("purchase_date", e.target.value)}
              invalid={Boolean(fieldErrors.purchase_date)}
              data-testid="asset-purchase-date"
            />
          </Field>
          <Field
            label={t`Purchase cost`}
            htmlFor={ids.purchaseCost}
            optional={t`optional`}
            hint={t`In the site's currency.`}
            error={fieldErrors.purchase_cost}
          >
            <Input
              id={ids.purchaseCost}
              value={v.purchase_cost}
              inputMode="decimal"
              onChange={(e) => set("purchase_cost", e.target.value)}
              invalid={Boolean(fieldErrors.purchase_cost)}
              className="ui-mono"
              data-testid="asset-purchase-cost"
            />
          </Field>
          <Field
            label={t`Expected life (months)`}
            htmlFor={ids.life}
            optional={t`optional`}
            hint={t`The current value falls in equal steps each month until this ends.`}
            error={fieldErrors.expected_life_months}
          >
            <Input
              id={ids.life}
              value={v.expected_life_months}
              inputMode="numeric"
              onChange={(e) => set("expected_life_months", e.target.value)}
              invalid={Boolean(fieldErrors.expected_life_months)}
              className="ui-mono"
              data-testid="asset-expected-life"
            />
          </Field>
        </fieldset>
        {defs.map((def) => (
          <Field
            key={def.id}
            label={def.label}
            htmlFor={`${customIds}-${def.id}`}
            optional={t`optional`}
            error={customErrorText(def.id)}
          >
            <CustomFieldInput
              id={`${customIds}-${def.id}`}
              def={def}
              draft={custom[def.id] ?? ""}
              disabled={busy}
              invalid={customErrors[def.id] !== undefined}
              onChange={(draft) => {
                setCustom((c) => ({ ...c, [def.id]: draft }));
                setCustomTyped((prev) => new Set(prev).add(def.id));
                setCustomErrors(({ [def.id]: _gone, ...rest }) => rest);
              }}
            />
          </Field>
        ))}
        <div className="settings__form-actions">
          <Button type="submit" variant="primary" disabled={busy}>
            {current ? <Trans>Save</Trans> : <Trans>Add asset</Trans>}
          </Button>
          <Link to={back} className="ui-btn ui-btn--secondary">
            {t`Cancel`}
          </Link>
          {error ? (
            <span className="ui-field__error" role="alert">
              <Trans>The change could not be saved: {error}</Trans>
            </span>
          ) : null}
        </div>
      </form>
    </>
  );
}

/**
 * From template… on a new asset (contracts §85.2): the picker, then what the template makes with
 * the asset here — «With it: 2 PM schedules, 3 BOM lines» — and what it could not fill or make here.
 */
function AssetTemplateChoice({
  templates,
  siteId,
  template,
  dropped,
  use,
  disabled,
  onPick,
  onRemove,
}: {
  templates: readonly AssetTemplateRow[];
  siteId: string;
  template: AssetTemplateRow | null;
  dropped: readonly AssetTemplateDrop[];
  use: { pm: number; bom: number; dropped: TemplateUseDrop[] } | null;
  disabled: boolean;
  onPick: (template: AssetTemplateRow) => void;
  onRemove: () => void;
}) {
  const { t } = useLingui();
  const fills = dropped.map((d) =>
    d.kind === "category" ? t`category` : d.kind === "vendor" ? t`vendor` : d.label,
  );
  const lines = (use?.dropped ?? []).map((d) =>
    d.kind === "procedure"
      ? t`the procedure of «${d.line}»`
      : d.kind === "team"
        ? t`the team of «${d.line}»`
        : d.kind === "part"
          ? t`a BOM part not available here`
          : t`a BOM quantity that does not fit its part's unit`,
  );
  const droppedText = [...fills, ...lines].join(", ");
  const pm = use?.pm ?? 0;
  const bom = use?.bom ?? 0;
  return (
    <div className="asset-template">
      <TemplatePickerView
        templates={templates}
        siteId={siteId}
        template={template}
        droppedText={droppedText}
        onPick={onPick}
        onRemove={onRemove}
        disabled={disabled}
        subtitle={(tpl) => [tpl.manufacturer, tpl.model].filter(Boolean).join(" ") || null}
        testIdPrefix="asset-template"
      />
      {template && use && pm + bom > 0 ? (
        <p className="ui-muted" data-testid="asset-template-makes">
          <Trans>
            With it: <Plural value={pm} one="# PM schedule" other="# PM schedules" />,{" "}
            <Plural value={bom} one="# BOM line" other="# BOM lines" />.
          </Trans>
        </p>
      ) : null}
    </div>
  );
}
