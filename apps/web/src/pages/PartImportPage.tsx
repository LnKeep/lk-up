// `/parts/import` (plan 4.2, 4.3 item 1 for parts, 5.10; contracts §35), manager and up, online
// only: a CSV file or pasted rows → the column mapping (English and Spanish headers matched) → a
// preview that marks each row's problems and the categories it will create → the clean rows are
// written in chunks with progress: new categories first, then the parts, their compatibility rows,
// and one receipt per opening stock → a summary that follows the server's answer. Contracts §71:
// "When a record already exists" — report it (the default) or update it from the file (by the
// code on the row's site); the preview's Action column and the counts line.

import "./assets.css";
import "./parts.css";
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
import { useAssetData, useWritableSites } from "../lib/assets.tsx";
import { useCategories } from "../lib/categories.tsx";
import { formatCsv } from "../lib/csv.ts";
import { applySource, type ImportSource } from "../lib/import-sources.ts";
import { templateRows } from "../lib/import-templates.ts";
import { countActions, type ImportMode } from "../lib/import-upsert.ts";
import {
  autoMapPartColumns,
  PART_IMPORT_FIELDS,
  type PartColumnMapping,
  type PartImportField,
  type PartImportPlan,
  type PartRowProblem,
  partImportWrites,
  planPartImport,
} from "../lib/part-import.ts";
import { mayWriteParts, PartsGate, usePartData } from "../lib/parts.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor } from "../sync/replica.ts";

export function PartImportPage() {
  return (
    <PartsGate minimum="manager">
      <PartImportScreen />
    </PartsGate>
  );
}

function useFieldLabels(): Record<PartImportField, string> {
  const { t } = useLingui();
  return {
    name: t`Name`,
    code: t`Code`,
    description: t`Description`,
    manufacturer: t`Manufacturer`,
    part_no: t`Manufacturer part number`,
    unit: t`Unit`,
    unit_cost: t`Unit cost`,
    min_qty: t`Minimum`,
    max_qty: t`Maximum`,
    bin: t`Bin`,
    category: t`Category`,
    compatible: t`Compatible machines (asset codes)`,
    stock: t`Opening stock`,
    site: t`Site`,
  };
}

/** The wording of a row problem; a hook because the macro binds `t` to the component. */
function useProblemText(): (p: PartRowProblem) => string {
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
      case "not_a_number": {
        const field = fields[p.field];
        const value = p.value;
        return t`${field}: "${value}" is not a number.`;
      }
      case "negative": {
        const field = fields[p.field];
        return t`${field} cannot be negative.`;
      }
      case "max_below_min":
        return t`The maximum is below the minimum.`;
      case "not_whole": {
        const field = fields[p.field];
        const unit = p.unit;
        return t`${field}: whole numbers only for ${unit}.`;
      }
      case "too_many_decimals": {
        const field = fields[p.field];
        const value = p.value;
        return t`${field}: "${value}" has more than 4 decimal places.`;
      }
      case "duplicate_code": {
        const code = p.code;
        const rows = p.rows.join(", ");
        return t`The code ${code} appears more than once (rows ${rows}).`;
      }
      case "code_exists": {
        const code = p.code;
        return t`A part with the code ${code} already exists on this site.`;
      }
      case "unknown_asset": {
        const code = p.code;
        return t`No machine with the code ${code} on this site.`;
      }
      case "unknown_site": {
        const value = p.value;
        return t`Site: unknown value "${value}".`;
      }
      case "storeroom_missing":
        return t`The site's storeroom has not reached this device yet; sync and try again.`;
      case "invalid": {
        const reason = p.reason;
        return t`Not accepted: ${reason}`;
      }
      case "deleted_exists": {
        const code = p.code;
        return t`The part ${code} is deleted — restore it first.`;
      }
      case "not_allowed": {
        const site = p.site;
        return t`Not allowed on ${site}.`;
      }
    }
  };
}

const TEMPLATE = formatCsv(templateRows("parts"));

function PartImportScreen() {
  const { t } = useLingui();
  const sync = useSync();
  const data = usePartData();
  const assets = useAssetData();
  const sites = useWritableSites("edit_parts");
  const categoryData = useCategories();
  const partCategories = useMemo(() => categoryData.live("part"), [categoryData]);
  const labels = useFieldLabels();
  const problemText = useProblemText();
  const siteId = useId();
  const [rows, setRows] = useState<string[][] | null>(null);
  // Contracts §82.3: the system the file comes from, and the rows as its map reads them.
  const [source, setSource] = useState<ImportSource>("linekeeper");
  const planRows = useMemo(
    () => (rows ? (applySource(source, "part", rows)?.rows ?? rows) : null),
    [rows, source],
  );
  const [mapping, setMapping] = useState<PartColumnMapping>([]);
  const [targetSite, setTargetSite] = useState(sites[0]?.id ?? "");
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [mode, setMode] = useState<ImportMode>("report");
  const actor = useActor();
  const { state, run, status } = useImportRunner();
  const allSitesLabel = t`All sites`;

  const plan: PartImportPlan | null = useMemo(() => {
    if (!planRows) return null;
    const writable = new Set(sites.map((s) => s.id));
    return planPartImport(planRows, mapping, {
      sites,
      defaultSiteId: writable.has(targetSite) ? targetSite : (sites[0]?.id ?? ""),
      parts: data.allParts,
      assets: assets.assets.map((a) => ({ id: a.id, site_id: a.site_id, code: a.code })),
      categories: partCategories,
      storerooms: new Map(data.storerooms.map((r) => [r.site_id, r.id])),
      mode,
      knownSites: assets.sites,
      // contracts §76.3: «All sites» (or an empty site cell) makes an org-wide part
      orgWide: mayWriteParts(actor, null),
      allSitesLabels: [allSitesLabel],
      compat: data.compat,
      mayUpdate: (row, patch) => actor !== null && canWrite(actor, "part", "update", row, patch).ok,
    });
  }, [
    planRows,
    mapping,
    sites,
    targetSite,
    data.allParts,
    data.storerooms,
    data.compat,
    assets.assets,
    assets.sites,
    partCategories,
    mode,
    actor,
    allSitesLabel,
  ]);
  // Freeze the plan once the import starts: new rows from our own writes must not re-plan it.
  const [started, setStarted] = useState<PartImportPlan | null>(null);
  const shown = started ?? plan;

  /** The mapping of a file: the source's map, else the header words of this import. */
  function mappingFor(next: string[][], from: ImportSource): PartColumnMapping {
    const applied = applySource(from, "part", next);
    return applied ? (applied.mapping as PartColumnMapping) : autoMapPartColumns(next[0] ?? []);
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
    if (!plan || !sync.node || plan.parts.length + plan.updates.length === 0) return;
    const node = sync.node;
    setStarted(plan);
    await run(partImportWrites(plan, () => node.node.newId()));
  }

  const actions = shown ? countActions(shown.rows) : null;
  const counts =
    shown && actions
      ? {
          total: shown.rows.length,
          clean: shown.rows.length - actions.problem,
          problems: actions.problem,
          categories: shown.categories.length,
          compatible:
            shown.parts.reduce((n, p) => n + p.compatible.length, 0) +
            shown.updates.reduce((n, u) => n + u.compatible.length, 0),
          receipts: shown.parts.filter((p) => p.opening !== null).length,
          // what Import writes: the new rows and the changed ones (contracts §71.3)
          writing: shown.parts.length + shown.updates.length,
        }
      : null;
  const newCategoryRows = new Set(
    (shown?.parts ?? []).filter((p) => p.category && "key" in p.category).map((p) => p.row),
  );
  const finished = state.phase === "written";
  const noName = rows !== null && !mapping.includes("name");

  return (
    <>
      <PageHeader
        title={t`Import parts`}
        description={t`Bring the parts list in from a spreadsheet: one row per part.`}
      />

      {!started ? (
        <>
          <p className="ui-muted csv-help">
            <Trans>
              Columns in English or Spanish are recognised: code, name, description, manufacturer,
              part no, unit, unit cost, minimum, bin, category (missing categories are created),
              compatible (asset codes separated by ";"), stock (the opening quantity, entered into
              the storeroom; it is not counted as spend), site.
            </Trans>{" "}
            <Trans>
              An empty site cell, or “All sites”, makes one part for all sites; its opening stock
              goes to the storeroom of the site for rows without one.
            </Trans>
          </p>
          <CsvSource
            sheetHint={["part", "repuesto", "pieza", "spare", "stock"]}
            onRows={onRows}
            placeholder="code,name,unit,unit cost,minimum,bin,compatible,stock"
            template={{ name: "parts-template.csv", text: TEMPLATE }}
          />
        </>
      ) : null}

      {rows && shown && counts ? (
        <>
          {!started ? (
            <section className="wo__section" aria-labelledby="pimp-map-title">
              <h2 id="pimp-map-title" className="wo__section-title">
                <Trans>Columns</Trans>
              </h2>
              <SourceChoice kind="part" value={source} onChange={onSource} />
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
                    A part is found by its code on the row's site; a deleted one is reported.
                    Compatible machines the part lacks are added, none is removed; the stock column
                    is read for new parts only.
                  </Trans>
                }
              />
              <ColumnMapping
                header={rows[0] ?? []}
                sample={rows[1]}
                mapping={mapping}
                fields={PART_IMPORT_FIELDS.map((f) => ({ value: f, label: labels[f] }))}
                onChange={setMapping}
              />
              <NotImportedLine header={rows[0] ?? []} mapping={mapping} />
              {noName ? (
                <p className="asset__error" role="alert">
                  <Trans>Choose the column that holds the part names.</Trans>
                </p>
              ) : null}
            </section>
          ) : null}

          <section className="wo__section" aria-labelledby="pimp-preview-title">
            <h2 id="pimp-preview-title" className="wo__section-title">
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
              {counts.categories > 0 ? (
                <li data-testid="import-new-categories">
                  <Plural value={counts.categories} one="# new category" other="# new categories" />
                </li>
              ) : null}
              <li>
                <Plural
                  value={counts.compatible}
                  one="# compatible machine"
                  other="# compatible machines"
                />
              </li>
              <li data-testid="import-receipts">
                <Plural value={counts.receipts} one="# opening stock" other="# opening stocks" />
              </li>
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
                    <th scope="col">{t`Bin`}</th>
                    <th scope="col">{t`Stock`}</th>
                    <th scope="col">{t`Compatible`}</th>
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
                        <td className="ui-mono">{r.values.bin ?? ""}</td>
                        <td className="ui-mono">{r.values.stock ?? ""}</td>
                        <td className="ui-mono">{r.values.compatible.join("; ")}</td>
                        <td>
                          {r.values.category ?? ""}
                          {newCategoryRows.has(r.row) ? (
                            <span className="csv-new ui-muted"> · {t`new category`}</span>
                          ) : null}
                        </td>
                        <ImportActionCell
                          action={r.action}
                          changes={r.changes.map((c) => ({
                            label: labels[c.field],
                            from: c.from,
                            to: c.to,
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
                  <Plural value={counts.writing} one="Import # part" other="Import # parts" />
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
                    <Plural value={shown.parts.length} one="# part" other="# parts" />
                  </li>
                  {shown.updates.length > 0 ? (
                    <li data-testid="import-updated">
                      <Plural
                        value={shown.updates.length}
                        one="# part updated"
                        other="# parts updated"
                      />
                    </li>
                  ) : null}
                  {counts.categories > 0 ? (
                    <li>
                      <Plural value={counts.categories} one="# category" other="# categories" />
                    </li>
                  ) : null}
                  <li>
                    <Plural
                      value={counts.compatible}
                      one="# compatible machine"
                      other="# compatible machines"
                    />
                  </li>
                  <li>
                    <Plural
                      value={counts.receipts}
                      one="# opening stock"
                      other="# opening stocks"
                    />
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
                  <Link to="/parts" className="ui-btn ui-btn--primary">
                    {t`Open the parts list`}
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
