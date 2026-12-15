// `/work-orders/import` (contracts §82), manager and up, online only: the history of the old CMMS
// from a CSV — LineKeeper's own columns or another system's export (the Source, §82.3) → the
// column mapping → a preview with each row's problems and action → the clean rows are written in
// chunks of 25 (`writeMany`): the work order with its custom values, the assignee's labour and the
// money as «Imported parts» / «Imported other» cost lines; no stock movement, no status
// transition. «When a record already exists» (§71): report a taken external ref, or update that
// work order from the file (never its status, labour or money).

import "./assets.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { canWrite, pmZone } from "@lkup/schema";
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
import { ManagerGate, useAssetData, useWritableSites } from "../lib/assets.tsx";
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
import { dateInZone } from "../lib/wo-form.ts";
import {
  autoMapWoColumns,
  planWoImport,
  WO_CSV_FIELDS,
  type WoChangeField,
  type WoColumnMapping,
  type WoCsvField,
  type WoImportPlan,
  type WoRowProblem,
  woImportWrites,
} from "../lib/wo-import.ts";
import { useWoLabels } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useReplica } from "../sync/replica.ts";

export function WorkOrderImportPage() {
  return (
    <ManagerGate back="/work-orders">
      <WorkOrderImportScreen />
    </ManagerGate>
  );
}

function useFieldLabels(): Record<WoCsvField, string> {
  const { t } = useLingui();
  return {
    external_ref: t`External ref (id in the old system)`,
    title: t`Title`,
    asset_code: t`Asset (code or name)`,
    type: t`Type`,
    priority: t`Priority`,
    status: t`Status`,
    reported_at: t`Reported at`,
    due_at: t`Due date`,
    closed_at: t`Closed at`,
    assignee: t`Assignee (email or name)`,
    category: t`Category`,
    description: t`Description`,
    cause: t`Cause`,
    action: t`Action taken`,
    labour_hours: t`Labour hours`,
    parts_cost: t`Parts cost`,
    other_cost: t`Other cost`,
    site: t`Site`,
  };
}

/** The wording of a row problem; a hook because the macro binds `t` to the component. */
function useProblemText(): (p: WoRowProblem) => string {
  const { t } = useLingui();
  const labels = useFieldLabels();
  return (p) => {
    switch (p.kind) {
      case "title_missing":
        return t`The title is missing.`;
      case "too_long": {
        const field = labels[p.field];
        return t`${field} is too long.`;
      }
      case "unknown_value": {
        const field = labels[p.field];
        const value = p.value;
        return t`${field}: unknown value "${value}".`;
      }
      case "asset_not_found": {
        const value = p.value;
        return t`No asset with the code or name ${value} on this site.`;
      }
      case "assignee_not_found": {
        const value = p.value;
        return t`No person "${value}" on this site.`;
      }
      case "date_invalid": {
        const field = labels[p.field];
        const value = p.value;
        return t`${field}: "${value}" is not a date (YYYY-MM-DD, with a time if you like).`;
      }
      case "date_in_future": {
        const field = labels[p.field];
        return t`${field} is in the future: history happened before today.`;
      }
      case "closed_before_reported":
        return t`It is closed before it was reported.`;
      case "status_needs_ref":
        return t`A done or closed work order is history: give it its id in the old system (External ref).`;
      case "closed_at_missing":
        return t`A done or closed work order needs the date it was closed.`;
      case "labour_invalid": {
        const value = p.value;
        return t`Labour hours: "${value}" is not a number of hours above zero.`;
      }
      case "labour_too_long":
        return t`Labour hours: at most 240 hours on one work order.`;
      case "labour_needs_assignee":
        return t`Labour hours need the assignee who worked them.`;
      case "money_invalid": {
        const field = labels[p.field];
        const value = p.value;
        return t`${field}: "${value}" is not an amount.`;
      }
      case "duplicate_ref": {
        const ref = p.ref;
        const rows = p.rows.join(", ");
        return t`The external ref ${ref} is in rows ${rows}.`;
      }
      case "ref_exists": {
        const ref = p.ref;
        return t`A work order with the external ref ${ref} was already imported on this site.`;
      }
      case "not_allowed": {
        const site = p.site;
        return t`Not allowed on ${site}.`;
      }
      case "custom_value": {
        const label = p.label;
        const value = p.value;
        return t`${label}: "${value}" does not fit the field.`;
      }
      case "invalid": {
        const reason = p.reason;
        return t`Not accepted: ${reason}`;
      }
    }
  };
}

const TEMPLATE = formatCsv(templateRows("work_orders"));

function WorkOrderImportScreen() {
  const { t } = useLingui();
  const sync = useSync();
  const data = useAssetData();
  const sites = useWritableSites();
  const people = useLive("person");
  const memberships = useLive("membership");
  const siteStates = useLive("site");
  const woStates = useLive("work_order");
  const categoryData = useCategories();
  const categories = useMemo(() => categoryData.live("work_order"), [categoryData]);
  const defData = useCustomFieldDefs();
  const customFields: ImportCustomDef[] = useMemo(() => defData.live("work_order"), [defData]);
  const valueStates = useReplica("custom_field_value");
  const customValues = useMemo(
    () => customValuesByRecord(valueStates, "work_order"),
    [valueStates],
  );
  const actor = useActor();
  const labels = useFieldLabels();
  const woLabels = useWoLabels();
  const problemText = useProblemText();
  const siteId = useId();
  const [file, setFile] = useState<{ rows: string[][]; name: string | null } | null>(null);
  const [source, setSource] = useState<ImportSource>("linekeeper");
  const [mapping, setMapping] = useState<WoColumnMapping>([]);
  const [targetSite, setTargetSite] = useState(sites[0]?.id ?? "");
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [mode, setMode] = useState<ImportMode>("report");
  const { state, run, status } = useImportRunner();

  // Contracts §82.3: the rows as the source's map reads them (the values turned into ours).
  const rows = useMemo(() => {
    if (!file) return null;
    return applySource(source, "work_order", file.rows)?.rows ?? file.rows;
  }, [file, source]);
  const zones = useMemo(
    () => new Map(siteStates.map((s) => [s.entity_id, pmZone(s.fields.timezone)])),
    [siteStates],
  );

  const plan: WoImportPlan | null = useMemo(() => {
    if (!rows) return null;
    const writable = new Set(sites.map((s) => s.id));
    const sitesOf = new Map<string, string[]>();
    for (const m of memberships) {
      const person = fieldString(m, "person_id");
      const site = fieldString(m, "site_id");
      if (!person || !site) continue;
      sitesOf.set(person, [...(sitesOf.get(person) ?? []), site]);
    }
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    return planWoImport(rows, mapping, {
      sites,
      defaultSiteId: writable.has(targetSite) ? targetSite : (sites[0]?.id ?? ""),
      knownSites: data.sites,
      assets: data.assets
        .filter((a) => writable.has(a.site_id))
        .map((a) => ({ id: a.id, site_id: a.site_id, code: a.code, name: a.name })),
      people: people.map((p) => ({
        id: p.entity_id,
        name: fieldString(p, "name") ?? "",
        email: fieldString(p, "email"),
        site_ids: sitesOf.get(p.entity_id) ?? [],
        hourly_rate: num(p.fields.hourly_rate),
      })),
      categories,
      workOrders: woStates
        .filter((w) => writable.has(fieldString(w, "site_id") ?? ""))
        .map((w) => ({
          id: w.entity_id,
          site_id: fieldString(w, "site_id") ?? "",
          external_ref: fieldString(w, "external_ref"),
          title: fieldString(w, "title") ?? "",
          type: fieldString(w, "type") ?? "corrective",
          priority: fieldString(w, "priority") ?? "medium",
          status: fieldString(w, "status") ?? "open",
          description: fieldString(w, "description"),
          cause: fieldString(w, "cause"),
          action: fieldString(w, "action"),
          asset_id: fieldString(w, "asset_id"),
          assignee_id: fieldString(w, "assignee_id"),
          category_id: fieldString(w, "category_id"),
          reported_at: num(w.fields.reported_at),
          due_at: num(w.fields.due_at),
          closed_at: num(w.fields.closed_at),
        })),
      mode,
      customFields,
      customValues,
      zoneOf: (id) => zones.get(id) ?? "UTC",
      fileName: file?.name ?? null,
      mayWrite: (action, row, patch) =>
        actor !== null && canWrite(actor, "work_order", action, row, patch).ok,
      now: Date.now(),
    });
  }, [
    rows,
    mapping,
    sites,
    targetSite,
    data.sites,
    data.assets,
    people,
    memberships,
    categories,
    woStates,
    mode,
    customFields,
    customValues,
    zones,
    file,
    actor,
  ]);
  // Freeze the plan once the import starts: new rows from our own writes must not re-plan it.
  const [started, setStarted] = useState<WoImportPlan | null>(null);
  const shown = started ?? plan;

  function remap(next: { rows: string[][] } | null, nextSource: ImportSource): void {
    if (!next) return;
    const applied = applySource(nextSource, "work_order", next.rows);
    setMapping(
      (applied?.mapping as WoColumnMapping | undefined) ??
        autoMapWoColumns(next.rows[0] ?? [], customFields),
    );
  }

  function onRows(next: string[][], name?: string): void {
    const loaded = { rows: next, name: name ?? null };
    setFile(loaded);
    remap(loaded, source);
    setStarted(null);
  }

  function onSource(next: ImportSource): void {
    setSource(next);
    remap(file, next);
  }

  async function start(): Promise<void> {
    if (!plan || !sync.node || plan.creates.length + plan.updates.length === 0) return;
    const node = sync.node;
    setStarted(plan);
    await run(
      woImportWrites(plan, () => node.node.newId(), {
        parts: t`Imported parts`,
        other: t`Imported other`,
      }),
    );
  }

  const actions = shown ? countActions(shown.rows) : null;
  const counts =
    shown && actions
      ? {
          total: shown.rows.length,
          clean: shown.rows.length - actions.problem,
          problems: actions.problem,
          categories: shown.categories.length,
          writing: shown.creates.length + shown.updates.length,
        }
      : null;
  const fieldLabel = (field: WoChangeField): string =>
    isCustomColumn(field)
      ? (customFields.find((d) => d.id === defIdOf(field))?.label ?? field)
      : labels[field];
  const shownValue = (field: WoChangeField, value: string): string => {
    if (field === "type") return woLabels.type[value as keyof typeof woLabels.type] ?? value;
    if (field === "priority") {
      return woLabels.priority[value as keyof typeof woLabels.priority] ?? value;
    }
    return value;
  };
  const day = (siteId: string | null, ms: number | undefined) =>
    ms === undefined || siteId === null ? "" : dateInZone(ms, zones.get(siteId) ?? "UTC");
  const finished = state.phase === "written";
  const noTitle = rows !== null && !mapping.includes("title");
  const header = file?.rows[0] ?? [];

  return (
    <>
      <PageHeader
        title={t`Import work orders`}
        description={t`Bring the history of the old system in from a spreadsheet: one row per work order.`}
      />

      {!started ? (
        <>
          <p className="ui-muted csv-help">
            <Trans>
              Columns in English or Spanish are recognised: external_ref (the id in the old system),
              title, asset_code (or the asset's name), type, priority, status (open, done or closed;
              work in progress or on hold imports as open), reported_at, due_at, closed_at
              (YYYY-MM-DD, with a time if you like), assignee_email (or the name), category (missing
              ones are created), description, cause, action, labour_hours, parts_cost, other_cost,
              and work order custom fields by name.
            </Trans>
          </p>
          <p className="ui-muted csv-help" data-testid="wo-import-history">
            <Trans>
              A done or closed row is history: it needs its external ref and the date it was closed,
              and nobody is notified. Labour hours go to the assignee at their hourly rate; parts
              and other costs become the cost lines "Imported parts" and "Imported other". No stock
              moves.
            </Trans>
          </p>
          <CsvSource
            sheetHint={["work order", "orden", "history", "historial", "log"]}
            onRows={onRows}
            placeholder="external_ref,title,asset_code,status,reported_at,closed_at"
            template={{ name: "work-orders-template.csv", text: TEMPLATE }}
          />
        </>
      ) : null}

      {rows && shown && counts ? (
        <>
          {!started ? (
            <section className="wo__section" aria-labelledby="woimp-map-title">
              <h2 id="woimp-map-title" className="wo__section-title">
                <Trans>Columns</Trans>
              </h2>
              <SourceChoice kind="work_order" value={source} onChange={onSource} />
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
                    A work order is found by its external ref on the row's site. Its status, labour
                    and costs are never changed by an import.
                  </Trans>
                }
              />
              <ColumnMapping
                header={header}
                sample={rows[1]}
                mapping={mapping}
                fields={[
                  ...WO_CSV_FIELDS.map((f) => ({ value: f, label: labels[f] })),
                  ...customFields.map((d) => ({ value: `cf:${d.id}` as const, label: d.label })),
                ]}
                onChange={setMapping}
              />
              <NotImportedLine header={header} mapping={mapping} />
              {noTitle ? (
                <p className="asset__error" role="alert">
                  <Trans>Choose the column that holds the work order titles.</Trans>
                </p>
              ) : null}
            </section>
          ) : null}

          <section className="wo__section" aria-labelledby="woimp-preview-title">
            <h2 id="woimp-preview-title" className="wo__section-title">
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
                    <th scope="col">{t`External ref`}</th>
                    <th scope="col">{t`Title`}</th>
                    <th scope="col">{t`Asset`}</th>
                    <th scope="col">{t`Status`}</th>
                    <th scope="col">{t`Reported`}</th>
                    <th scope="col">{t`Closed`}</th>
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
                        <td className="ui-mono">{r.values.external_ref ?? "—"}</td>
                        <td>{r.values.title}</td>
                        <td className="ui-mono">{r.values.asset_code ?? ""}</td>
                        <td data-testid="wo-import-status">{woLabels.status[r.values.status]}</td>
                        <td className="ui-mono">
                          {day(r.values.site_id, r.values.reported_at?.ms)}
                        </td>
                        <td className="ui-mono">{day(r.values.site_id, r.values.closed_at?.ms)}</td>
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
                  disabled={counts.writing === 0 || noTitle}
                  onClick={() => void start()}
                >
                  <Plural
                    value={counts.writing}
                    one="Import # work order"
                    other="Import # work orders"
                  />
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
                    <Plural value={shown.creates.length} one="# work order" other="# work orders" />
                  </li>
                  {shown.updates.length > 0 ? (
                    <li data-testid="import-updated">
                      <Plural
                        value={shown.updates.length}
                        one="# work order updated"
                        other="# work orders updated"
                      />
                    </li>
                  ) : null}
                  {counts.categories > 0 ? (
                    <li>
                      <Plural value={counts.categories} one="# category" other="# categories" />
                    </li>
                  ) : null}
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
                  <Link to="/work-orders" className="ui-btn ui-btn--primary">
                    {t`Open the work orders`}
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
