// `/assets/import` (plan 4.2, 4.3 item 1, 5.10; contracts §21), manager and up, online only:
// a CSV file or pasted rows → the column mapping (English and Spanish headers matched) → a
// preview that marks each row's problems and the categories it will create → the clean rows are
// written in chunks with progress: new categories and locations first, then assets, then parent
// links → a summary that follows the server's answer. Contracts §71: "When a record already
// exists" — report it (the default) or update it from the file (by the code on the row's site);
// custom field columns (§41) give values; the preview's Action column and the counts line.

import "./assets.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { canWrite } from "@lkup/schema";
import { Button, Field, PageHeader, Select } from "@lkup/ui";
import { useId, useMemo, useState } from "react";
import { Link } from "react-router";
import {
  ActionCountsLine,
  ColumnMapping,
  CsvSource,
  ImportActionCell,
  ImportFailed,
  ImportModeChoice,
  ImportProblemList,
  ImportProgress,
  NotImportedLine,
  SourceChoice,
  useImportRunner,
} from "../components/CsvImport.tsx";
import {
  ASSET_IMPORT_FIELDS,
  type AssetChangeField,
  type AssetImportField,
  type AssetImportPlan,
  type AssetRowProblem,
  autoMapAssetColumns,
  importWrites,
  type ColumnMapping as Mapping,
  planAssetImport,
} from "../lib/asset-import.ts";
import { ManagerGate, useAssetData, useAssetLabels, useWritableSites } from "../lib/assets.tsx";
import { useCategories } from "../lib/categories.tsx";
import { formatCsv } from "../lib/csv.ts";
import { useCustomFieldDefs } from "../lib/custom-fields.tsx";
import { applySource, type ImportSource } from "../lib/import-sources.ts";
import { templateRows } from "../lib/import-templates.ts";
import {
  countActions,
  customValuesByRecord,
  defIdOf,
  type ImportCustomDef,
  type ImportMode,
  isCustomColumn,
} from "../lib/import-upsert.ts";
import { useVendors } from "../lib/vendors.ts";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useReplica } from "../sync/replica.ts";

export function AssetImportPage() {
  return (
    <ManagerGate>
      <AssetImportScreen />
    </ManagerGate>
  );
}

function useFieldLabels(): Record<AssetImportField, string> {
  const { t } = useLingui();
  return {
    name: t`Name`,
    code: t`Code`,
    location: t`Location`,
    parent: t`Part of (parent code)`,
    kind: t`Kind`,
    manufacturer: t`Manufacturer`,
    model: t`Model`,
    serial: t`Serial number`,
    status: t`Status`,
    criticality: t`Criticality`,
    category: t`Category`,
    site: t`Site`,
    vendor: t`Vendor`,
    warranty_until: t`Warranty until`,
    // Contracts §102.5.
    purchase_date: t`Purchase date`,
    purchase_cost: t`Purchase cost`,
    expected_life_months: t`Expected life (months)`,
  };
}

/** The wording of a row problem; a hook because the macro binds `t` to the component. */
function useProblemText(): (p: AssetRowProblem) => string {
  const { t } = useLingui();
  const fields = useFieldLabels();
  return (p) => {
    switch (p.kind) {
      case "name_missing":
        return t`The name is missing.`;
      case "too_long": {
        const field = fields[p.field];
        return t`${field} is too long.`;
      }
      case "unknown_value": {
        const field = fields[p.field];
        const value = p.value;
        return t`${field}: unknown value "${value}".`;
      }
      case "duplicate_code": {
        const code = p.code;
        const rows = p.rows.join(", ");
        return t`The code ${code} appears more than once (rows ${rows}).`;
      }
      case "code_exists": {
        const code = p.code;
        return t`An asset with the code ${code} already exists on this site.`;
      }
      case "parent_not_found": {
        const parent = p.parent;
        return t`No asset with the code ${parent} to be part of.`;
      }
      case "parent_other_site": {
        const parent = p.parent;
        return t`${parent} is on another site.`;
      }
      case "parent_cycle":
        return t`The parent codes go in a circle.`;
      case "parent_not_imported": {
        const row = p.row;
        return t`Its parent (row ${row}) has problems and is not imported.`;
      }
      case "invalid": {
        const reason = p.reason;
        return t`Not accepted: ${reason}`;
      }
      case "deleted_exists": {
        const code = p.code;
        return t`The asset ${code} is deleted — restore it first.`;
      }
      case "not_allowed": {
        const site = p.site;
        return t`Not allowed on ${site}.`;
      }
      case "vendor_not_found": {
        const vendor = p.vendor;
        return t`No vendor called “${vendor}” for this site: add it under Settings → Vendors first.`;
      }
      case "custom_value": {
        const label = p.label;
        const value = p.value;
        return t`${label}: "${value}" does not fit the field.`;
      }
    }
  };
}

const TEMPLATE = formatCsv(templateRows("assets"));

function AssetImportScreen() {
  const { t } = useLingui();
  const sync = useSync();
  const data = useAssetData();
  const sites = useWritableSites();
  const categoryData = useCategories();
  const assetCategories = useMemo(() => categoryData.live("asset"), [categoryData]);
  const labels = useFieldLabels();
  const problemText = useProblemText();
  const siteId = useId();
  const [rows, setRows] = useState<string[][] | null>(null);
  // Contracts §82.3: the system the file comes from, and the rows as its map reads them.
  const [source, setSource] = useState<ImportSource>("linekeeper");
  const planRows = useMemo(
    () => (rows ? (applySource(source, "asset", rows)?.rows ?? rows) : null),
    [rows, source],
  );
  const [mapping, setMapping] = useState<Mapping>([]);
  const [targetSite, setTargetSite] = useState(sites[0]?.id ?? "");
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [mode, setMode] = useState<ImportMode>("report");
  const { state, run, status } = useImportRunner();
  const assetLabels = useAssetLabels();
  const actor = useActor();
  const siteStates = useLive("site");
  const defData = useCustomFieldDefs();
  const customFields: ImportCustomDef[] = useMemo(() => defData.live("asset"), [defData]);
  const vendors = useVendors();
  const valueStates = useReplica("custom_field_value");
  const customValues = useMemo(() => customValuesByRecord(valueStates, "asset"), [valueStates]);

  const plan: AssetImportPlan | null = useMemo(() => {
    if (!planRows) return null;
    const writable = new Set(sites.map((s) => s.id));
    const zones = new Map(siteStates.map((s) => [s.entity_id, fieldString(s, "timezone")]));
    return planAssetImport(planRows, mapping, {
      sites,
      defaultSiteId: writable.has(targetSite) ? targetSite : (sites[0]?.id ?? ""),
      locations: data.locations.filter((l) => writable.has(l.site_id)),
      assets: data.allAssets
        .filter((a) => writable.has(a.site_id) || !a.deleted)
        .map((a) => ({ ...a, code: a.code })),
      categories: assetCategories,
      mode,
      knownSites: data.sites,
      customFields,
      customValues,
      zoneOf: (siteId) => zones.get(siteId) ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      mayUpdate: (row, patch) =>
        actor !== null && canWrite(actor, "asset", "update", row, patch).ok,
      vendors: vendors.all,
    });
  }, [
    vendors.all,
    planRows,
    mapping,
    sites,
    targetSite,
    data.locations,
    data.allAssets,
    data.sites,
    assetCategories,
    mode,
    customFields,
    customValues,
    siteStates,
    actor,
  ]);
  // Freeze the plan once the import starts: new rows from our own writes must not re-plan it.
  const [started, setStarted] = useState<AssetImportPlan | null>(null);
  const shown = started ?? plan;

  /** The mapping of a file: the source's map, else the header words of this import. */
  function mappingFor(next: string[][], from: ImportSource): Mapping {
    const applied = applySource(from, "asset", next);
    return applied
      ? (applied.mapping as Mapping)
      : autoMapAssetColumns(next[0] ?? [], customFields);
  }

  function onSource(next: ImportSource): void {
    setSource(next);
    if (rows) setMapping(mappingFor(rows, next));
  }

  function onRows(next: string[][]): void {
    setRows(next);
    setMapping(mappingFor(next, source));
    setStarted(null);
  }

  async function start(): Promise<void> {
    if (!plan || !sync.node || plan.assets.length + plan.updates.length === 0) return;
    const node = sync.node;
    setStarted(plan);
    await run(importWrites(plan, () => node.node.newId()));
  }

  const actions = shown ? countActions(shown.rows) : null;
  const counts =
    shown && actions
      ? {
          total: shown.rows.length,
          clean: shown.rows.length - actions.problem,
          problems: actions.problem,
          locations: shown.locations.length,
          categories: shown.categories.length,
          links: shown.assets.filter((a) => a.parent !== null).length,
          // what Import writes: the new rows and the changed ones (contracts §71.3)
          writing: shown.assets.length + shown.updates.length,
        }
      : null;
  const fieldLabel = (field: AssetChangeField): string =>
    isCustomColumn(field)
      ? (customFields.find((d) => d.id === defIdOf(field))?.label ?? field)
      : labels[field];
  const shownValue = (field: AssetChangeField, value: string): string => {
    if (field === "kind") return assetLabels.kind[value as keyof typeof assetLabels.kind] ?? value;
    if (field === "status") {
      return assetLabels.status[value as keyof typeof assetLabels.status] ?? value;
    }
    if (field === "criticality") {
      return assetLabels.criticality[value as keyof typeof assetLabels.criticality] ?? value;
    }
    return value;
  };
  // Rows whose category the import creates: the preview says so (contracts §28).
  const newCategoryRows = new Set(
    (shown?.assets ?? []).filter((a) => a.category && "key" in a.category).map((a) => a.row),
  );
  const finished = state.phase === "written";
  const noName = rows !== null && !mapping.includes("name");

  return (
    <>
      <PageHeader
        title={t`Import assets`}
        description={t`Bring the asset list in from a spreadsheet: one row per asset.`}
      />

      {!started ? (
        <>
          <p className="ui-muted csv-help">
            <Trans>
              Columns in English or Spanish are recognised: name, code, location (a path such as
              "Hall 1 / Line 2"; missing locations are created), parent (the code of the asset it is
              part of), kind, manufacturer, model, serial, status, criticality, category (missing
              categories are created), site.
            </Trans>
          </p>
          <CsvSource
            sheetHint={["asset", "activo", "machine", "máquina", "equipment", "equipo"]}
            onRows={onRows}
            placeholder="name,code,location,parent"
            template={{ name: "assets-template.csv", text: TEMPLATE }}
          />
        </>
      ) : null}

      {rows && shown && counts ? (
        <>
          {!started ? (
            <section className="wo__section" aria-labelledby="imp-map-title">
              <h2 id="imp-map-title" className="wo__section-title">
                <Trans>Columns</Trans>
              </h2>
              <SourceChoice kind="asset" value={source} onChange={onSource} />
              {sites.length > 1 ? (
                <Field label={t`Site for rows without one`} htmlFor={siteId} className="csv-site">
                  <Select
                    id={siteId}
                    value={targetSite}
                    onChange={(e) => setTargetSite(e.target.value)}
                  >
                    {sites.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : null}
              <ImportModeChoice
                value={mode}
                onChange={setMode}
                hint={
                  <Trans>
                    An asset is found by its code on the row's site; a deleted one is reported.
                  </Trans>
                }
              />
              <ColumnMapping
                header={rows[0] ?? []}
                sample={rows[1]}
                mapping={mapping}
                fields={[
                  ...ASSET_IMPORT_FIELDS.map((f) => ({ value: f, label: labels[f] })),
                  ...customFields.map((d) => ({ value: `cf:${d.id}` as const, label: d.label })),
                ]}
                onChange={setMapping}
              />
              <NotImportedLine header={rows[0] ?? []} mapping={mapping} />
              {noName ? (
                <p className="asset__error" role="alert">
                  <Trans>Choose the column that holds the asset names.</Trans>
                </p>
              ) : null}
            </section>
          ) : null}

          <section className="wo__section" aria-labelledby="imp-preview-title">
            <h2 id="imp-preview-title" className="wo__section-title">
              <Trans>Preview</Trans>
            </h2>
            <ul className="csv-counts" data-testid="import-counts">
              <li>
                <Plural value={counts.total} one="# row" other="# rows" />
              </li>
              <li data-testid="import-ready">
                <Plural value={counts.clean} one="# ready to import" other="# ready to import" />
              </li>
              <li data-testid="import-problems" data-count={counts.problems}>
                <Plural
                  value={counts.problems}
                  one="# with problems (skipped)"
                  other="# with problems (skipped)"
                />
              </li>
              <li>
                <Plural value={counts.locations} one="# new location" other="# new locations" />
              </li>
              {counts.categories > 0 ? (
                <li data-testid="import-new-categories">
                  <Plural value={counts.categories} one="# new category" other="# new categories" />
                </li>
              ) : null}
            </ul>
            {mode === "update" && actions ? <ActionCountsLine counts={actions} /> : null}
            {counts.problems > 0 ? (
              <label className="settings__check">
                <input
                  type="checkbox"
                  checked={onlyProblems}
                  onChange={(e) => setOnlyProblems(e.target.checked)}
                />
                <Trans>Only rows with problems</Trans>
              </label>
            ) : null}
            <div className="ui-table-scroll csv-preview">
              <table className="ui-table" data-testid="import-preview">
                <caption className="ui-visually-hidden">{t`Rows of the file`}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t`Row`}</th>
                    <th scope="col">{t`Code`}</th>
                    <th scope="col">{t`Name`}</th>
                    <th scope="col">{t`Location`}</th>
                    <th scope="col">{t`Part of`}</th>
                    <th scope="col">{t`Category`}</th>
                    <th scope="col">{t`Action`}</th>
                    <th scope="col">{t`Check`}</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.rows
                    .filter((r) => !onlyProblems || r.problems.length > 0)
                    .map((r) => (
                      <tr key={r.row} data-problems={r.problems.length}>
                        <td className="ui-mono">{r.row}</td>
                        <td className="ui-mono">{r.values.code ?? "—"}</td>
                        <td>{r.values.name}</td>
                        <td>{r.values.location.join(" / ")}</td>
                        <td className="ui-mono">{r.values.parent ?? ""}</td>
                        <td>
                          {r.values.category ?? ""}
                          {newCategoryRows.has(r.row) ? (
                            <span className="csv-new ui-muted"> · {t`new category`}</span>
                          ) : null}
                        </td>
                        <ImportActionCell
                          action={r.action}
                          changes={r.changes.map((c) => ({
                            label: fieldLabel(c.field),
                            from: shownValue(c.field, c.from),
                            to: shownValue(c.field, c.to),
                          }))}
                        />
                        <td>
                          {r.problems.length === 0 ? (
                            <span className="csv-ok">{t`Ready`}</span>
                          ) : (
                            <ul className="csv-problems">
                              {r.problems.map((p, i) => (
                                // biome-ignore lint/suspicious/noArrayIndexKey: problems of one row, in order
                                <li key={i}>{problemText(p)}</li>
                              ))}
                            </ul>
                          )}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="wo__section" aria-label={t`Import`} data-testid="import-run">
            {state.phase === "idle" || state.phase === "offline" ? (
              <>
                <Button
                  variant="primary"
                  disabled={counts.writing === 0 || noName}
                  onClick={() => void start()}
                >
                  <Plural value={counts.writing} one="Import # asset" other="Import # assets" />
                </Button>
                {state.phase === "offline" ? (
                  <p className="asset__error" role="alert">
                    <Trans>
                      The import needs a connection to the server. Connect and try again.
                    </Trans>
                  </p>
                ) : null}
              </>
            ) : null}
            {state.phase === "checking" ? (
              <p className="ui-muted" aria-live="polite">
                <Trans>Checking the connection…</Trans>
              </p>
            ) : null}
            {state.phase === "writing" ? (
              <ImportProgress done={state.done} total={state.total} />
            ) : null}
            {state.phase === "failed" ? (
              <ImportFailed done={state.done} total={state.total} error={state.error} />
            ) : null}
            {finished && status ? (
              <div className="csv-summary" data-testid="import-summary">
                <h3 className="asset__subtitle">
                  <Trans>Imported</Trans>
                </h3>
                {mode === "update" && actions ? <ActionCountsLine counts={actions} /> : null}
                <ul className="csv-counts">
                  <li>
                    <Plural value={shown.assets.length} one="# asset" other="# assets" />
                  </li>
                  {shown.updates.length > 0 ? (
                    <li data-testid="import-updated">
                      <Plural
                        value={shown.updates.length}
                        one="# asset updated"
                        other="# assets updated"
                      />
                    </li>
                  ) : null}
                  <li>
                    <Plural value={counts.locations} one="# location" other="# locations" />
                  </li>
                  {counts.categories > 0 ? (
                    <li>
                      <Plural value={counts.categories} one="# category" other="# categories" />
                    </li>
                  ) : null}
                  <li>
                    <Plural value={counts.links} one="# parent link" other="# parent links" />
                  </li>
                  {counts.problems > 0 ? (
                    <li>
                      <Plural value={counts.problems} one="# row skipped" other="# rows skipped" />
                    </li>
                  ) : null}
                </ul>
                <ImportProblemList rows={shown.rows} text={problemText} />
                <p aria-live="polite" data-testid="import-server">
                  {status.waiting > 0 ? (
                    <Plural
                      value={status.waiting}
                      one="Waiting for the server: # change."
                      other="Waiting for the server: # changes."
                    />
                  ) : status.refused > 0 ? (
                    <Plural
                      value={status.refused}
                      one="The server refused # change: see Sync → Needs attention."
                      other="The server refused # changes: see Sync → Needs attention."
                    />
                  ) : (
                    <Trans>The server has confirmed everything.</Trans>
                  )}
                </p>
                <div className="settings__form-actions">
                  <Link to="/assets" className="ui-btn ui-btn--primary">
                    {t`Open the asset list`}
                  </Link>
                  {status.refused > 0 ? (
                    <Link to="/sync" className="ui-btn ui-btn--secondary">
                      {t`Needs attention`}
                    </Link>
                  ) : null}
                </div>
              </div>
            ) : null}
          </section>
        </>
      ) : null}
    </>
  );
}
