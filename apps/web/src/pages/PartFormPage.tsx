// `/parts/new` and `/parts/:id/edit` (plan 4.2; contracts §35), manager and up. Name is required;
// an empty code lets the authority number the part (`P-0042`); numbers are non-negative; the
// category is one of the live part categories. A new part is one `part` create through
// `useSync().write`; an edit writes one update with only the changed fields (patches, never
// whole forms). Contracts §72: the maximum (never below the minimum), the common units offered
// as a datalist (the unit stays free text), whole numbers for the minimum and the maximum of a
// part counted in pieces. Contracts §76.5: the Site select offers «All sites» (an org-wide part:
// one record for every site, each site keeps its own stock); the default stays the person's
// site. A code is checked against the org-wide parts too (`part_code_taken`, any case), and an
// org-wide part goes back to one site only while it is used there alone
// (`part_scope_has_other_sites`, as far as this device can see).

import "./parts.css";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  COMMON_PART_UNITS,
  DEFAULT_PART_UNIT,
  isCountUnit,
  maxBelowMin,
  PART_BIN_MAX,
  PART_UNIT_MAX,
  unitPriceFits,
} from "@lkup/schema";
import { Button, EmptyState, Field, Input, PageHeader, Select, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useVendorName } from "../components/VendorFact.tsx";
import { codeKey } from "../lib/asset-qr.ts";
import { useWritableSites } from "../lib/assets.tsx";
import { CategorySelect } from "../lib/categories.tsx";
import { useModuleEnabled } from "../lib/modules.ts";
import { readNumber } from "../lib/part-import.ts";
import {
  mayWriteParts,
  type PartData,
  type PartRow,
  PartsGate,
  usePartData,
} from "../lib/parts.tsx";
import { useVendors, vendorsInScope } from "../lib/vendors.ts";
import { useCrumbs } from "../shell/crumbs.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor } from "../sync/replica.ts";

/** The Site select's value for «All sites» (an org-wide part, `site_id` null). */
const ALL_SITES = "";

interface PartFormValues {
  name: string;
  code: string;
  /** A site id, or `ALL_SITES`. */
  site_id: string;
  category_id: string;
  manufacturer: string;
  manufacturer_part_no: string;
  unit: string;
  unit_cost: string;
  min_qty: string;
  max_qty: string;
  bin: string;
  description: string;
  /** Contracts §84.3: a vendor id or empty. */
  vendor_id: string;
}

type Stored = {
  name: string;
  code: string | null;
  /** Null: the whole organization (contracts §76.1). */
  site_id: string | null;
  category_id: string | null;
  manufacturer: string | null;
  manufacturer_part_no: string | null;
  unit: string;
  unit_cost: number | null;
  min_qty: number | null;
  max_qty: number | null;
  bin: string | null;
  description: string | null;
  vendor_id: string | null;
};

type Problems = Partial<Record<keyof PartFormValues, string>>;

/** The form's values as the columns store them: empty text is null, text is trimmed. */
export function storedPartValues(v: PartFormValues): Stored {
  const text = (s: string) => (s.trim() === "" ? null : s.trim());
  const number = (s: string) => {
    const n = readNumber(s);
    return n === undefined ? null : n;
  };
  return {
    name: v.name.trim(),
    code: text(v.code),
    site_id: v.site_id === ALL_SITES ? null : v.site_id,
    category_id: v.category_id || null,
    manufacturer: text(v.manufacturer),
    manufacturer_part_no: text(v.manufacturer_part_no),
    unit: v.unit.trim() === "" ? DEFAULT_PART_UNIT : v.unit.trim(),
    unit_cost: number(v.unit_cost),
    min_qty: number(v.min_qty),
    max_qty: number(v.max_qty),
    bin: text(v.bin),
    description: text(v.description),
    vendor_id: v.vendor_id || null,
  };
}

/** The fields of `next` that differ from `start`: an edit writes only what changed. */
export function changedPartFields(start: Stored, next: Stored): Partial<Stored> {
  const patch: Partial<Stored> = {};
  for (const key of Object.keys(next) as Array<keyof Stored>) {
    if ((start[key] ?? null) !== (next[key] ?? null)) {
      (patch as Record<string, unknown>)[key] = next[key];
    }
  }
  return patch;
}

function valuesOf(p: PartRow): PartFormValues {
  return {
    name: p.name,
    code: p.code ?? "",
    site_id: p.site_id ?? ALL_SITES,
    category_id: p.category_id ?? "",
    manufacturer: p.manufacturer ?? "",
    manufacturer_part_no: p.manufacturer_part_no ?? "",
    unit: p.unit,
    unit_cost: p.unit_cost === null ? "" : String(p.unit_cost),
    min_qty: p.min_qty === null ? "" : String(p.min_qty),
    max_qty: p.max_qty === null ? "" : String(p.max_qty),
    bin: p.bin ?? "",
    description: p.description ?? "",
    vendor_id: p.vendor_id ?? "",
  };
}

export function PartFormPage() {
  return (
    <PartsGate minimum="manager">
      <PartFormScreen />
    </PartsGate>
  );
}

function PartFormScreen() {
  const { t } = useLingui();
  const { id } = useParams();
  const data = usePartData();
  const sites = useWritableSites("edit_parts");
  const editing = id !== undefined;
  const current = editing ? data.partById.get(id) : undefined;

  if (editing && !current) {
    return (
      <>
        <PageHeader title={t`Edit part`} />
        <EmptyState
          title={<Trans>Part not found</Trans>}
          description={
            <Trans>It may belong to another site, or it has not reached this device yet.</Trans>
          }
          action={
            <Link to="/parts" className="ui-btn ui-btn--secondary">
              {t`Back to parts`}
            </Link>
          }
        />
      </>
    );
  }
  if (sites.length === 0 && !(current && current.site_id === null)) {
    return (
      <EmptyState
        title={<Trans>No site to add parts to</Trans>}
        description={<Trans>You need the manager role on a site to add parts there.</Trans>}
      />
    );
  }
  const initial: PartFormValues = current
    ? valuesOf(current)
    : {
        name: "",
        code: "",
        site_id: sites[0]?.id ?? "",
        category_id: "",
        manufacturer: "",
        manufacturer_part_no: "",
        unit: DEFAULT_PART_UNIT,
        unit_cost: "",
        min_qty: "",
        max_qty: "",
        bin: "",
        description: "",
        vendor_id: "",
      };
  return <PartForm key={id ?? "new"} current={current} initial={initial} data={data} />;
}

function PartForm({
  current,
  initial,
  data,
}: {
  current: PartRow | undefined;
  initial: PartFormValues;
  data: PartData;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const navigate = useNavigate();
  const sites = useWritableSites("edit_parts");
  const actor = useActor();
  // Contracts §76.2: «All sites» for whoever may write an org-wide part (a manager anywhere).
  const orgWideAllowed = mayWriteParts(actor, null);
  const [v, setV] = useState<PartFormValues>(initial);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<Problems>({});
  const [busy, setBusy] = useState(false);
  const vendors = useVendors();
  const vendorsOn = useModuleEnabled("vendors");
  const vendorLabel = useVendorName();
  // Contracts §84.3: the site's and org-wide vendors (an org-wide part: org-wide ones only); the
  // current one stays listed even when it no longer fits.
  const vendorOptions = vendorsInScope(vendors.live, v.site_id === ALL_SITES ? null : v.site_id);
  const keptVendor =
    v.vendor_id && !vendorOptions.some((x) => x.id === v.vendor_id)
      ? vendors.byId.get(v.vendor_id)
      : undefined;
  const ids = {
    vendor: useId(),
    name: useId(),
    code: useId(),
    site: useId(),
    category: useId(),
    manufacturer: useId(),
    partNo: useId(),
    unit: useId(),
    cost: useId(),
    min: useId(),
    max: useId(),
    units: useId(),
    bin: useId(),
    description: useId(),
  };

  const set = <K extends keyof PartFormValues>(key: K, value: PartFormValues[K]) => {
    setV((prev) => ({ ...prev, [key]: value }));
    setProblems((prev) => ({ ...prev, [key]: undefined }));
  };

  function validate(stored: Stored): boolean {
    const next: Problems = {};
    if (!stored.name) next.name = t`The name cannot be empty.`;
    else if (stored.name.length > 200) next.name = t`At most 200 characters.`;
    if (stored.code) {
      if (stored.code.length > 64) next.code = t`At most 64 characters.`;
      // contracts §76.3: a site's code, and across scopes an org-wide part's (`part_code_taken`)
      const taken = data.allParts.find(
        (p) =>
          p.id !== current?.id &&
          (p.site_id === stored.site_id || p.site_id === null || stored.site_id === null) &&
          p.code !== null &&
          codeKey(p.code) === codeKey(stored.code ?? ""),
      );
      if (taken) {
        const other = taken.name;
        next.code =
          taken.site_id === null || stored.site_id === null
            ? taken.deleted
              ? t`A removed part still holds this code.`
              : t`${other} already has this code.`
            : taken.deleted
              ? t`A removed part of this site still holds this code.`
              : t`${other} already has this code on this site.`;
      }
    } else if (current && initial.code.trim() !== "") {
      next.code = t`The code cannot be removed: labels already carry it.`;
    }
    for (const key of ["manufacturer", "manufacturer_part_no"] as const) {
      if ((stored[key]?.length ?? 0) > 200) next[key] = t`At most 200 characters.`;
    }
    if (stored.unit.length > PART_UNIT_MAX) next.unit = t`At most ${PART_UNIT_MAX} characters.`;
    if ((stored.bin?.length ?? 0) > PART_BIN_MAX) next.bin = t`At most ${PART_BIN_MAX} characters.`;
    for (const key of ["unit_cost", "min_qty", "max_qty"] as const) {
      const raw = v[key].trim();
      if (raw !== "" && readNumber(raw) === undefined) next[key] = t`Enter a number.`;
      else if ((stored[key] ?? 0) < 0) next[key] = t`Cannot be negative.`;
    }
    // contracts §72.3: a part counted in pieces keeps whole minimums and maximums
    if (isCountUnit(stored.unit)) {
      const unit = stored.unit;
      for (const key of ["min_qty", "max_qty"] as const) {
        const value = stored[key];
        if (!next[key] && value !== null && !Number.isInteger(value)) {
          next[key] = t`Whole numbers only for ${unit}.`;
        }
      }
    }
    // contracts §72.1: the authority refuses a maximum below the minimum (`part_max_below_min`)
    if (!next.min_qty && !next.max_qty && maxBelowMin(stored.min_qty, stored.max_qty)) {
      next.max_qty = t`The maximum is below the minimum.`;
    }
    // contracts §67.1: a unit price is stored as typed, up to four decimal places — never rounded
    if (!next.unit_cost && stored.unit_cost !== null && !unitPriceFits(stored.unit_cost)) {
      next.unit_cost = t`Up to 4 decimal places.`;
    }
    if (stored.site_id === null) {
      if (!orgWideAllowed) next.site_id = t`Choose a site.`;
    } else if (!sites.some((s) => s.id === stored.site_id)) {
      next.site_id = t`Choose a site.`;
    } else if (current && current.site_id === null) {
      // contracts §76.4: back to one site only while the part is used there alone
      const site = stored.site_id;
      const elsewhere =
        data.movements.some(
          (m) =>
            m.part_id === current.id &&
            m.site_id !== site &&
            m.retracts === null &&
            m.retracted_by === null,
        ) || data.compat.some((c) => c.part_id === current.id && c.site_id !== site);
      if (elsewhere) {
        next.site_id = t`This part is used at other sites; it stays on all sites.`;
      }
    }
    setProblems(next);
    return Object.keys(next).length === 0;
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const stored = storedPartValues(v);
    if (!validate(stored)) return;
    setBusy(true);
    setError(null);
    try {
      if (current) {
        const patch = changedPartFields(storedPartValues(initial), stored);
        if (Object.keys(patch).length > 0) {
          await sync.write({
            entity: "part",
            entity_id: current.id,
            kind: "update",
            payload: patch,
          });
        }
        navigate(`/parts/${current.id}`);
      } else {
        // contracts §76.1: `site_id` is always named (null = the whole organization)
        const payload: Record<string, unknown> = { site_id: stored.site_id };
        for (const [key, value] of Object.entries(stored)) if (value !== null) payload[key] = value;
        const op = await sync.write({ entity: "part", kind: "create", payload });
        navigate(`/parts/${op.entity_id}`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const title = current ? t`Edit part` : t`New part`;
  const back = current ? `/parts/${current.id}` : "/parts";
  // Contracts §182.2: the edit form leads up to the part (Parts › the part); a new part leads up to
  // Parts, the route's own parent.
  useCrumbs(
    current
      ? [
          { label: t`Parts`, to: "/parts" },
          { label: current.name, to: back },
        ]
      : null,
  );
  return (
    <>
      <PageHeader
        title={title}
        label={
          current ? <span className="ui-mono">{current.code ?? current.name}</span> : undefined
        }
      />
      <form
        className="settings__form part-form"
        onSubmit={onSubmit}
        noValidate
        aria-label={title}
        data-testid="part-form"
      >
        <Field label={t`Name`} htmlFor={ids.name} error={problems.name}>
          <Input
            id={ids.name}
            value={v.name}
            onChange={(e) => set("name", e.target.value)}
            maxLength={200}
            invalid={Boolean(problems.name)}
            autoFocus={!current}
          />
        </Field>
        <Field
          label={t`Code`}
          htmlFor={ids.code}
          optional={t`optional`}
          hint={current ? undefined : t`Leave empty and the server numbers it, like P-0042.`}
          error={problems.code}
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
            invalid={Boolean(problems.code)}
          />
        </Field>
        {sites.length > 1 || orgWideAllowed || v.site_id === ALL_SITES ? (
          <Field
            label={t`Site`}
            htmlFor={ids.site}
            error={problems.site_id}
            hint={
              v.site_id === ALL_SITES
                ? t`One part for every site; each site keeps its own stock against the same minimum and maximum, unless it sets its own.`
                : undefined
            }
          >
            <Select
              id={ids.site}
              value={v.site_id}
              onChange={(e) => set("site_id", e.target.value)}
              data-testid="part-site"
            >
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
              {orgWideAllowed || v.site_id === ALL_SITES ? (
                <option value={ALL_SITES}>{t`All sites`}</option>
              ) : null}
            </Select>
          </Field>
        ) : null}
        <Field
          label={t`Bin`}
          htmlFor={ids.bin}
          optional={t`optional`}
          error={problems.bin}
          hint={t`The shelf or bin in the storeroom; printed on the label.`}
        >
          <Input
            id={ids.bin}
            value={v.bin}
            onChange={(e) => set("bin", e.target.value)}
            maxLength={PART_BIN_MAX}
            className="ui-mono"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            invalid={Boolean(problems.bin)}
          />
        </Field>
        <Field
          label={t`Unit`}
          htmlFor={ids.unit}
          error={problems.unit}
          hint={t`pc, pair, box, m, L, kg… Pieces, pairs, sets, boxes, packs and rolls are counted in whole numbers.`}
        >
          <Input
            id={ids.unit}
            value={v.unit}
            onChange={(e) => set("unit", e.target.value)}
            maxLength={PART_UNIT_MAX}
            invalid={Boolean(problems.unit)}
            list={ids.units}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            data-testid="part-unit"
          />
          <datalist id={ids.units}>
            {COMMON_PART_UNITS.map((u) => (
              <option key={u} value={u} />
            ))}
          </datalist>
        </Field>
        <Field
          label={t`Unit cost`}
          htmlFor={ids.cost}
          optional={t`optional`}
          error={problems.unit_cost}
        >
          <Input
            id={ids.cost}
            value={v.unit_cost}
            onChange={(e) => set("unit_cost", e.target.value)}
            inputMode="decimal"
            className="ui-mono"
            invalid={Boolean(problems.unit_cost)}
          />
        </Field>
        <Field
          label={t`Minimum`}
          htmlFor={ids.min}
          optional={t`optional`}
          error={problems.min_qty}
          hint={t`Below it the part lights up red in the list.`}
        >
          <Input
            id={ids.min}
            value={v.min_qty}
            onChange={(e) => set("min_qty", e.target.value)}
            inputMode="decimal"
            className="ui-mono"
            invalid={Boolean(problems.min_qty)}
            data-testid="part-min"
          />
        </Field>
        <Field
          label={t`Maximum`}
          htmlFor={ids.max}
          optional={t`optional`}
          error={problems.max_qty}
          hint={t`At or below the minimum, the part page says how many to order to reach it.`}
        >
          <Input
            id={ids.max}
            value={v.max_qty}
            onChange={(e) => set("max_qty", e.target.value)}
            inputMode="decimal"
            className="ui-mono"
            invalid={Boolean(problems.max_qty)}
            data-testid="part-max-input"
          />
        </Field>
        <Field label={t`Category`} htmlFor={ids.category} optional={t`optional`}>
          <CategorySelect
            id={ids.category}
            scope="part"
            value={v.category_id}
            onChange={(value) => set("category_id", value)}
          />
        </Field>
        <Field
          label={t`Manufacturer`}
          htmlFor={ids.manufacturer}
          optional={t`optional`}
          error={problems.manufacturer}
        >
          <Input
            id={ids.manufacturer}
            value={v.manufacturer}
            onChange={(e) => set("manufacturer", e.target.value)}
            maxLength={200}
          />
        </Field>
        <Field
          label={t`Manufacturer part number`}
          htmlFor={ids.partNo}
          optional={t`optional`}
          error={problems.manufacturer_part_no}
        >
          <Input
            id={ids.partNo}
            value={v.manufacturer_part_no}
            onChange={(e) => set("manufacturer_part_no", e.target.value)}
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
              data-testid="part-vendor"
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
        <Field label={t`Description`} htmlFor={ids.description} optional={t`optional`}>
          <Textarea
            id={ids.description}
            rows={3}
            value={v.description}
            onChange={(e) => set("description", e.target.value)}
            maxLength={5000}
          />
        </Field>
        <div className="settings__form-actions">
          <Button type="submit" variant="primary" disabled={busy}>
            {current ? <Trans>Save</Trans> : <Trans>Add part</Trans>}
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
