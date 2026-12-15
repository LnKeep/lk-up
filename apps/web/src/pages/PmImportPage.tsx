// `/pm/import` (contracts §38), manager and up, online only: a CSV file or pasted rows → the
// column mapping (English and Spanish headers matched) → a preview that marks each row's problems
// (unknown asset, bad interval, bad limits…) → the clean rows are written in chunks as
// `pm_schedule` creates with progress → a summary that follows the server's answer. The generator
// picks the schedules up as usual. Contracts §58.4: the checklist's sections, text and signature
// items and `#if` conditions, meter schedules (Meter, Meter every, Meter first due, Meter lead) and
// a procedure by title; the help and the template list them. Contracts §71.1: no upsert here (a
// schedule has no stable key); the page says so.

import "./assets.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { pmZone, procedureUsable } from "@lkup/schema";
import { Button, Field, PageHeader, Select } from "@lkup/ui";
import { useId, useMemo, useState } from "react";
import { Link } from "react-router";
import {
  ColumnMapping,
  CsvSource,
  ImportFailed,
  ImportProgress,
  NotImportedLine,
  SourceChoice,
  useImportRunner,
} from "../components/CsvImport.tsx";
import { ChecklistPreview } from "../components/ProcedurePicker.tsx";
import { ManagerGate, useAssetData, useWritableSites } from "../lib/assets.tsx";
import { formatCsv } from "../lib/csv.ts";
import { applySource, type ImportSource } from "../lib/import-sources.ts";
import { templateRows } from "../lib/import-templates.ts";
import { toMeter } from "../lib/meters.ts";
import {
  autoMapPmColumns,
  type ChecklistSpecProblem,
  PM_IMPORT_FIELDS,
  type PmColumnMapping,
  type PmImportField,
  type PmImportPlan,
  type PmRowMeter,
  type PmRowProblem,
  planPmImport,
  pmImportWrites,
} from "../lib/pm-import.ts";
import { usePmLabels } from "../lib/pm-labels.tsx";
import { formatAmount } from "../lib/pm-meter.ts";
import { useSync } from "../sync/context.tsx";
import { fieldString, useLive } from "../sync/replica.ts";

export function PmImportPage() {
  return (
    <ManagerGate back="/pm">
      <PmImportScreen />
    </ManagerGate>
  );
}

function useFieldLabels(): Record<PmImportField, string> {
  const { t } = useLingui();
  return {
    title: t`Title`,
    asset: t`Asset (code)`,
    every: t`Every`,
    unit: t`Unit`,
    mode: t`Schedule type`,
    first_due: t`First due date`,
    priority: t`Priority`,
    assignee: t`Assignee`,
    lead_days: t`Lead time, days`,
    checklist: t`Checklist`,
    description: t`Description`,
    site: t`Site`,
    meter: t`Meter (name)`,
    meter_every: t`Meter every`,
    meter_first_due: t`Meter first due`,
    meter_lead: t`Meter lead`,
    procedure: t`Procedure (title)`,
    require_scan: t`Scan at the machine`,
  };
}

function useChecklistProblemText(): (p: ChecklistSpecProblem) => string {
  const { t } = useLingui();
  return (p) => {
    switch (p.kind) {
      case "item_empty": {
        const n = p.index;
        return t`Checklist item ${n} has no text.`;
      }
      case "item_too_long": {
        const n = p.index;
        return t`Checklist item ${n} is longer than 200 characters.`;
      }
      case "unit_too_long": {
        const n = p.index;
        return t`The unit of checklist item ${n} is longer than 20 characters.`;
      }
      case "limit_invalid": {
        const n = p.index;
        const text = p.text;
        return t`Checklist item ${n}: "${text}" is not a number.`;
      }
      case "limits_reversed": {
        const n = p.index;
        return t`Checklist item ${n}: the minimum is above the maximum.`;
      }
      case "too_many_items":
        return t`A checklist has at most 50 items.`;
      case "condition_invalid": {
        const n = p.index;
        return t`Checklist item ${n}: "#if" needs pass or fail and a pass/fail item above it to follow.`;
      }
      case "section_invalid": {
        const n = p.index;
        return t`Checklist item ${n}: a section is only a heading, without "!" or "#if".`;
      }
    }
  };
}

/** The wording of a row problem; a hook because the macro binds `t` to the component. */
function useProblemText(): (p: PmRowProblem) => string {
  const { t } = useLingui();
  const checklist = useChecklistProblemText();
  return (p) => {
    switch (p.kind) {
      case "title_missing":
        return t`The title is missing.`;
      case "title_too_long":
        return t`The title is longer than 200 characters.`;
      case "asset_missing":
        return t`The asset code is missing.`;
      case "asset_not_found": {
        const code = p.code;
        return t`No asset with the code ${code}.`;
      }
      case "interval_invalid": {
        const value = p.value;
        return t`Every: "${value}" is not a whole number from 1 to 365.`;
      }
      case "unit_unknown": {
        const value = p.value;
        return t`Unit: "${value}" is not day, week, month or year.`;
      }
      case "mode_unknown": {
        const value = p.value;
        return t`Schedule type: "${value}" is not fixed or floating.`;
      }
      case "first_due_missing":
        return t`The first due date is missing.`;
      case "first_due_invalid": {
        const value = p.value;
        return t`First due date: "${value}" is not a date (YYYY-MM-DD).`;
      }
      case "priority_unknown": {
        const value = p.value;
        return t`Priority: unknown value "${value}".`;
      }
      case "assignee_not_found": {
        const value = p.value;
        return t`No person named "${value}" on this site.`;
      }
      case "lead_invalid": {
        const value = p.value;
        return t`Lead time: "${value}" is not a whole number of days from 0 to 60.`;
      }
      case "site_unknown": {
        const value = p.value;
        return t`Site: unknown value "${value}".`;
      }
      case "checklist":
        return checklist(p.problem);
      case "meter_missing":
        return t`Name the meter: a meter schedule follows a counter meter of its asset.`;
      case "meter_not_found": {
        const name = p.name;
        return t`No meter named "${name}" on this asset.`;
      }
      case "meter_not_counter": {
        const name = p.name;
        return t`The meter "${name}" is not a counter: a meter schedule follows a counter.`;
      }
      case "meter_interval_missing":
        return t`Meter every is missing: the interval in the meter's unit.`;
      case "meter_interval_invalid": {
        const value = p.value;
        return t`Meter every: "${value}" is not a number above zero.`;
      }
      case "meter_due_invalid": {
        const value = p.value;
        return t`Meter first due: "${value}" is not a number.`;
      }
      case "meter_lead_invalid": {
        const value = p.value;
        return t`Meter lead: "${value}" is not a number of zero or more.`;
      }
      case "procedure_not_found": {
        const value = p.value;
        return t`No active procedure titled "${value}" for this site.`;
      }
      case "scan_unknown": {
        const value = p.value;
        return t`Scan at the machine: "${value}" is not none, start, close or both.`;
      }
      case "invalid": {
        const reason = p.reason;
        return t`Not accepted: ${reason}`;
      }
    }
  };
}

const TEMPLATE = formatCsv(templateRows("pm"));

function PmImportScreen() {
  const { t } = useLingui();
  const sync = useSync();
  const data = useAssetData();
  const sites = useWritableSites();
  const people = useLive("person");
  const memberships = useLive("membership");
  const siteStates = useLive("site");
  const meterStates = useLive("meter");
  const procedureStates = useLive("procedure");
  const labels = useFieldLabels();
  const pmLabels = usePmLabels();
  const problemText = useProblemText();
  const siteId = useId();
  const [rows, setRows] = useState<string[][] | null>(null);
  // Contracts §82.3: the system the file comes from, and the rows as its map reads them.
  const [source, setSource] = useState<ImportSource>("linekeeper");
  const planRows = useMemo(
    () => (rows ? (applySource(source, "pm", rows)?.rows ?? rows) : null),
    [rows, source],
  );
  const [mapping, setMapping] = useState<PmColumnMapping>([]);
  const [targetSite, setTargetSite] = useState(sites[0]?.id ?? "");
  const [onlyProblems, setOnlyProblems] = useState(false);
  const { state, run, status } = useImportRunner();

  const plan: PmImportPlan | null = useMemo(() => {
    if (!planRows) return null;
    const writable = new Set(sites.map((s) => s.id));
    const sitesOf = new Map<string, string[]>();
    for (const m of memberships) {
      const person = fieldString(m, "person_id");
      const site = fieldString(m, "site_id");
      if (!person || !site) continue;
      sitesOf.set(person, [...(sitesOf.get(person) ?? []), site]);
    }
    const zones = new Map(siteStates.map((s) => [s.entity_id, pmZone(s.fields.timezone)]));
    return planPmImport(planRows, mapping, {
      sites,
      defaultSiteId: writable.has(targetSite) ? targetSite : (sites[0]?.id ?? ""),
      assets: data.assets
        .filter((a) => writable.has(a.site_id))
        .map((a) => ({ id: a.id, site_id: a.site_id, code: a.code, name: a.name })),
      people: people.map((p) => ({
        id: p.entity_id,
        name: fieldString(p, "name") ?? "",
        email: fieldString(p, "email"),
        site_ids: sitesOf.get(p.entity_id) ?? [],
      })),
      zoneOf: (id) => zones.get(id) ?? "UTC",
      // contracts §58.4: the meters of the assets, the procedures a schedule may take
      meters: meterStates.flatMap((m) => {
        const meter = toMeter(m);
        return meter ? [meter] : [];
      }),
      procedures: procedureStates
        .filter((p) => procedureUsable(p.fields))
        .map((p) => ({
          id: p.entity_id,
          site_id: fieldString(p, "site_id"),
          title: fieldString(p, "title") ?? "",
        })),
      now: Date.now(),
    });
  }, [
    planRows,
    mapping,
    sites,
    targetSite,
    data.assets,
    people,
    memberships,
    siteStates,
    meterStates,
    procedureStates,
  ]);
  // Freeze the plan once the import starts: new rows from our own writes must not re-plan it.
  const [started, setStarted] = useState<PmImportPlan | null>(null);
  const shown = started ?? plan;

  /** The mapping of a file: the source's map, else the header words of this import. */
  function mappingFor(next: string[][], from: ImportSource): PmColumnMapping {
    const applied = applySource(from, "pm", next);
    return applied ? (applied.mapping as PmColumnMapping) : autoMapPmColumns(next[0] ?? []);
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
    if (!plan || !sync.node || plan.schedules.length === 0) return;
    const node = sync.node;
    setStarted(plan);
    await run(pmImportWrites(plan, () => node.node.newId()));
  }

  const counts = shown
    ? {
        total: shown.rows.length,
        clean: shown.schedules.length,
        problems: shown.rows.length - shown.schedules.length,
      }
    : null;
  const finished = state.phase === "written";
  const noTitle = rows !== null && !mapping.includes("title");

  return (
    <>
      <PageHeader
        title={t`Import PM schedules`}
        description={t`Bring the maintenance plan in from a spreadsheet: one row per schedule.`}
      />

      {!started ? (
        <>
          <p className="ui-muted csv-help">
            <Trans>
              Columns in English or Spanish are recognised: title, asset (its code), every (a
              count), unit (day, week, month, year), mode (fixed or floating), first due
              (YYYY-MM-DD), priority, assignee (name or email), lead days, checklist, description,
              procedure (a title of the row's site or for all sites). Checklist items are separated
              by "|" and are pass/fail; "#unit:min:max" after an item makes it a number (Heater
              temperature#°C:150:180), a leading "!" makes it required, a leading "@" makes it a
              photo.
            </Trans>
          </p>
          <p className="ui-muted csv-help" data-testid="pm-import-help-items">
            <Trans>
              "#section Safety" is a heading, "#text What was done" a text answer, "#sign
              Technician" a signature ("!#sign Technician" when it is required). "#if fail:" before
              an item shows it only when the nearest pass/fail item above it is Fail ("#if pass:" on
              Pass, "#if 2 fail:" follows item 2 of the cell): "Guard intact?|#if fail: !@Photo of
              the damage".
            </Trans>
          </p>
          <p className="ui-muted csv-help" data-testid="pm-import-help-meter">
            <Trans>
              A meter schedule: meter (the name of a counter meter of the row's asset), meter every
              (the interval in the meter's unit), and optionally meter first due (the meter value of
              the first work order) and meter lead (open the work order that much earlier). Such a
              row ignores every, unit, mode, first due and lead days.
            </Trans>
          </p>
          <p className="ui-muted csv-help" data-testid="pm-import-no-update">
            <Trans>
              Every row adds a new schedule: a schedule has no code to find it by, so this import
              never updates an existing one. Change schedules on their page.
            </Trans>
          </p>
          <CsvSource
            sheetHint={["pm", "preventive", "preventivo", "schedule", "programa"]}
            onRows={onRows}
            placeholder="title,asset,every,unit,mode,first due,checklist"
            template={{ name: "pm-template.csv", text: TEMPLATE }}
          />
        </>
      ) : null}

      {rows && shown && counts ? (
        <>
          {!started ? (
            <section className="wo__section" aria-labelledby="pmimp-map-title">
              <h2 id="pmimp-map-title" className="wo__section-title">
                <Trans>Columns</Trans>
              </h2>
              <SourceChoice kind="pm" value={source} onChange={onSource} />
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
              <ColumnMapping
                header={rows[0] ?? []}
                sample={rows[1]}
                mapping={mapping}
                fields={PM_IMPORT_FIELDS.map((f) => ({ value: f, label: labels[f] }))}
                onChange={setMapping}
              />
              <NotImportedLine header={rows[0] ?? []} mapping={mapping} />
              {noTitle ? (
                <p className="asset__error" role="alert">
                  <Trans>Choose the column that holds the schedule titles.</Trans>
                </p>
              ) : null}
            </section>
          ) : null}

          <section className="wo__section" aria-labelledby="pmimp-preview-title">
            <h2 id="pmimp-preview-title" className="wo__section-title">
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
            </ul>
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
                    <th scope="col">{t`Title`}</th>
                    <th scope="col">{t`Asset`}</th>
                    <th scope="col">{t`Repeats`}</th>
                    <th scope="col">{t`First due`}</th>
                    <th scope="col">{t`Checklist`}</th>
                    <th scope="col">{t`Check`}</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.rows
                    .filter((r) => !onlyProblems || r.problems.length > 0)
                    .map((r) => (
                      <tr key={r.row} data-problems={r.problems.length}>
                        <td className="ui-mono">{r.row}</td>
                        <td>{r.values.title}</td>
                        <td className="ui-mono">{r.values.asset_code ?? "—"}</td>
                        <td>
                          {r.values.meter ? (
                            <MeterRepeats meter={r.values.meter} />
                          ) : (
                            <>
                              {r.values.interval_count} {pmLabels.unit[r.values.interval_unit]}
                              {" · "}
                              {pmLabels.mode[r.values.mode]}
                            </>
                          )}
                        </td>
                        <td className="ui-mono">
                          {r.values.meter
                            ? r.values.meter.due === null
                              ? ""
                              : `${formatAmount(r.values.meter.due)} ${r.values.meter.unit}`.trim()
                            : (r.values.first_due ?? "")}
                        </td>
                        <td>
                          {r.values.procedure?.id ? (
                            <p className="csv-checklist" data-testid="pm-import-procedure">
                              {t`Procedure: ${r.values.procedure.name}`}
                            </p>
                          ) : null}
                          {r.values.items.length === 0 ? (
                            r.values.procedure?.id ? null : (
                              <span className="ui-muted">—</span>
                            )
                          ) : (
                            <ChecklistPreview items={r.values.items} />
                          )}
                        </td>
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
                  disabled={counts.clean === 0 || noTitle}
                  onClick={() => void start()}
                >
                  <Plural value={counts.clean} one="Import # schedule" other="Import # schedules" />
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
                <ul className="csv-counts">
                  <li>
                    <Plural value={counts.clean} one="# schedule" other="# schedules" />
                  </li>
                  {counts.problems > 0 ? (
                    <li>
                      <Plural value={counts.problems} one="# row skipped" other="# rows skipped" />
                    </li>
                  ) : null}
                </ul>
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
                  <Link to="/pm" className="ui-btn ui-btn--primary">
                    {t`Open the schedules`}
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

/** "Every 500 h · Meter: Run hours" for a meter row of the preview (contracts §58.4). */
function MeterRepeats({ meter }: { meter: PmRowMeter }) {
  const interval = meter.interval === null ? "?" : formatAmount(meter.interval);
  const unit = meter.unit;
  const name = meter.name;
  return (
    <Trans>
      Every {interval} {unit} · Meter: {name}
    </Trans>
  );
}
