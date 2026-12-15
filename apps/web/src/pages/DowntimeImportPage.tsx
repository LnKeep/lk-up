// `/downtime/import` (contracts §143), manager and up, online only: the plant's downtime history
// from a CSV or an Excel sheet → the column mapping → a preview with each row's problems and
// action → the clean rows are written in chunks of 25 (`writeMany`): the new reasons first, then
// the stops. «When a record already exists» (§71): report a stop of the same machine and start, or
// update its end, reason, note and work order from the file — never its start.

import "./assets.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { downtimeReasonOf, pmZone } from "@lkup/schema";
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
  useImportRunner,
} from "../components/CsvImport.tsx";
import { ManagerGate, useAssetData, useWritableSites } from "../lib/assets.tsx";
import { formatCsv } from "../lib/csv.ts";
import { isDowntimeReason } from "../lib/downtime.ts";
import { useDowntimeReasonLabels } from "../lib/downtime-hooks.ts";
import {
  autoMapDowntimeColumns,
  DOWNTIME_IMPORT_FIELDS,
  type DowntimeChangeField,
  type DowntimeColumnMapping,
  type DowntimeImportField,
  type DowntimeImportPlan,
  type DowntimeRowProblem,
  downtimeImportWrites,
  planDowntimeImport,
} from "../lib/downtime-import.ts";
import { useDowntimeReasonDefs } from "../lib/downtime-reasons.ts";
import { templateRows } from "../lib/import-templates.ts";
import { countActions, type ImportMode } from "../lib/import-upsert.ts";
import { useSync } from "../sync/context.tsx";
import { fieldString, useLive } from "../sync/replica.ts";

const TEMPLATE = formatCsv(templateRows("downtime"));

export function DowntimeImportPage() {
  return (
    <ManagerGate back="/reports">
      <DowntimeImportScreen />
    </ManagerGate>
  );
}

function useFieldLabels(): Record<DowntimeImportField, string> {
  const { t } = useLingui();
  return {
    asset: t`Asset`,
    started: t`Started`,
    ended: t`Ended`,
    minutes: t`Minutes down`,
    hours: t`Hours down`,
    reason: t`Reason`,
    note: t`Note`,
    work_order: t`Work order`,
    site: t`Site`,
  };
}

function useProblemText(): (p: DowntimeRowProblem) => string {
  const { t } = useLingui();
  const labels = useFieldLabels();
  return (p) => {
    switch (p.kind) {
      case "asset_missing":
        return t`No machine on the row.`;
      case "asset_not_found": {
        const value = p.value;
        return t`No asset with the code or name ${value} on this site.`;
      }
      case "started_missing":
        return t`No start time on the row.`;
      case "date_invalid": {
        const field = labels[p.field];
        const value = p.value;
        return t`${field}: "${value}" is not a date (YYYY-MM-DD, with a time if you like).`;
      }
      case "date_in_future": {
        const field = labels[p.field];
        return t`${field} is in the future.`;
      }
      case "end_before_start":
        return t`The stop ends before it starts.`;
      case "duration_invalid": {
        const value = p.value;
        return t`"${value}" is not a number of minutes or hours.`;
      }
      case "too_long": {
        const field = labels[p.field];
        return t`${field} is too long.`;
      }
      case "unknown_value": {
        const value = p.value;
        return t`No site named ${value}.`;
      }
      case "work_order_not_found": {
        const value = p.value;
        return t`No work order ${value} on this site.`;
      }
      case "already_down": {
        const asset = p.asset;
        return t`${asset} is already down: a machine has one open stop at a time.`;
      }
      case "duplicate_in_file": {
        const rows = p.rows.join(", ");
        return t`The same machine and start appears on rows ${rows}.`;
      }
      case "exists":
        return t`A stop of this machine at this start is already recorded.`;
      case "not_allowed": {
        const site = p.site;
        return t`Not allowed on ${site}.`;
      }
    }
  };
}

function DowntimeImportScreen() {
  const { t } = useLingui();
  const sync = useSync();
  const data = useAssetData();
  const sites = useWritableSites();
  const siteStates = useLive("site");
  const woStates = useLive("work_order");
  const eventStates = useLive("downtime_event");
  const reasonDefs = useDowntimeReasonDefs();
  const labels = useFieldLabels();
  const reasonLabels = useDowntimeReasonLabels();
  const problemText = useProblemText();
  const siteId = useId();
  const [file, setFile] = useState<{ rows: string[][]; name: string | null } | null>(null);
  const [mapping, setMapping] = useState<DowntimeColumnMapping>([]);
  const [targetSite, setTargetSite] = useState(sites[0]?.id ?? "");
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [mode, setMode] = useState<ImportMode>("report");
  const [started, setStarted] = useState<DowntimeImportPlan | null>(null);
  const { state, run, status } = useImportRunner();

  const rows = file?.rows ?? null;
  const zones = useMemo(
    () => new Map(siteStates.map((s) => [s.entity_id, pmZone(s.fields.timezone)])),
    [siteStates],
  );

  const plan: DowntimeImportPlan | null = useMemo(() => {
    if (!rows) return null;
    const writable = new Set(sites.map((s) => s.id));
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    return planDowntimeImport(rows, mapping, {
      sites,
      defaultSiteId: writable.has(targetSite) ? targetSite : (sites[0]?.id ?? ""),
      knownSites: data.sites,
      assets: data.assets
        .filter((a) => writable.has(a.site_id))
        .map((a) => ({ id: a.id, site_id: a.site_id, code: a.code, name: a.name })),
      reasonDefs: reasonDefs.live.map((d) => ({ id: d.id, site_id: d.site_id, label: d.label })),
      workOrders: woStates.map((w) => ({
        id: w.entity_id,
        site_id: fieldString(w, "site_id") ?? "",
        number: fieldString(w, "number"),
        external_ref: fieldString(w, "external_ref"),
      })),
      events: eventStates.map((e) => ({
        id: e.entity_id,
        site_id: fieldString(e, "site_id") ?? "",
        asset_id: fieldString(e, "asset_id") ?? "",
        started_at: num(e.fields.started_at) ?? 0,
        ended_at: num(e.fields.ended_at),
        reason: downtimeReasonOf(fieldString(e, "reason")),
        reason_def_id: fieldString(e, "reason_def_id"),
        note: fieldString(e, "note"),
        work_order_id: fieldString(e, "work_order_id"),
      })),
      zones,
      mode,
    });
  }, [rows, mapping, sites, targetSite, data, reasonDefs, woStates, eventStates, zones, mode]);
  // The plan the run was started with stays on the screen while the replica changes under it.
  const shown = started ?? plan;

  function onRows(loaded: string[][], fileName?: string): void {
    setFile({ rows: loaded, name: fileName ?? null });
    setMapping(autoMapDowntimeColumns(loaded[0] ?? []));
    setStarted(null);
  }

  async function start(): Promise<void> {
    if (!plan || !sync.node || plan.creates.length + plan.updates.length === 0) return;
    const node = sync.node;
    setStarted(plan);
    await run(downtimeImportWrites(plan, () => node.node.newId()));
  }

  const actions = shown ? countActions(shown.rows) : null;
  const counts =
    shown && actions
      ? {
          total: shown.rows.length,
          clean: shown.rows.length - actions.problem,
          problems: actions.problem,
          reasons: shown.reasonDefs.length,
          writing: shown.creates.length + shown.updates.length,
        }
      : null;
  const when = (siteId: string | null, ms: number | undefined): string => {
    if (ms === undefined || siteId === null) return "";
    try {
      return new Intl.DateTimeFormat(undefined, {
        timeZone: zones.get(siteId) ?? "UTC",
        dateStyle: "short",
        timeStyle: "short",
      }).format(ms);
    } catch {
      return new Date(ms).toISOString();
    }
  };
  const changeLabel = (field: DowntimeChangeField): string =>
    field === "work_order" ? labels.work_order : labels[field];
  // The stored reason of an update row is a code; the preview shows its words (contracts §144).
  const changeValue = (
    siteId: string | null,
    field: DowntimeChangeField,
    value: string,
  ): string => {
    if (field === "ended" && value !== "") return when(siteId, Number(value));
    if (field === "reason" && isDowntimeReason(value)) return reasonLabels[value];
    return value;
  };
  const finished = state.phase === "written";
  const noAsset = rows !== null && !mapping.includes("asset");
  const noStart = rows !== null && !mapping.includes("started");
  const header = file?.rows[0] ?? [];

  return (
    <>
      <PageHeader
        title={t`Import downtime`}
        description={t`Bring the downtime history in from a spreadsheet: one row per stop, with the machine, the times and the reason.`}
      />

      {!started ? (
        <>
          <p className="ui-muted csv-help">
            <Trans>
              Columns in English or Spanish are recognised: asset (the machine's code or name),
              started, ended (or minutes / hours down), reason (built in, or your own word, created
              on the site), note, work order (its number or your ref), site. A stop without an end
              is still going: one per machine.
            </Trans>
          </p>
          <CsvSource
            sheetHint={["downtime", "stop", "paro", "parada"]}
            onRows={onRows}
            placeholder="asset,started,ended,reason,note,work order"
            template={{ name: "downtime-template.csv", text: TEMPLATE }}
          />
        </>
      ) : null}

      {rows && shown && counts ? (
        <>
          {!started ? (
            <section className="wo__section" aria-labelledby="dtimp-map-title">
              <h2 id="dtimp-map-title" className="wo__section-title">
                <Trans>Columns</Trans>
              </h2>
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
                    A stop is found by its machine and its start. The start is never changed by an
                    import; the end, the reason, the note and the work order are.
                  </Trans>
                }
              />
              <ColumnMapping
                header={header}
                sample={rows[1]}
                mapping={mapping}
                fields={DOWNTIME_IMPORT_FIELDS.map((f) => ({ value: f, label: labels[f] }))}
                onChange={setMapping}
              />
              <NotImportedLine header={header} mapping={mapping} />
              {noAsset || noStart ? (
                <p className="asset__error" role="alert">
                  <Trans>Choose the columns that hold the machine and the start time.</Trans>
                </p>
              ) : null}
            </section>
          ) : null}

          <section className="wo__section" aria-labelledby="dtimp-preview-title">
            <h2 id="dtimp-preview-title" className="wo__section-title">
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
              {counts.reasons > 0 ? (
                <li data-testid="import-new-reasons">
                  <Plural value={counts.reasons} one="# new reason" other="# new reasons" />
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
                    <th scope="col">{t`Asset`}</th>
                    <th scope="col">{t`Started`}</th>
                    <th scope="col">{t`Ended`}</th>
                    <th scope="col">{t`Reason`}</th>
                    <th scope="col">{t`Note`}</th>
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
                        <td className="ui-mono">{r.values.asset_text}</td>
                        <td className="ui-mono">{when(r.values.site_id, r.values.started?.ms)}</td>
                        <td className="ui-mono" data-testid="downtime-import-ended">
                          {r.values.ended
                            ? when(r.values.site_id, r.values.ended.ms)
                            : t`still down`}
                        </td>
                        <td>
                          {r.values.reason_text === "" ? t`Not specified` : r.values.reason_text}
                        </td>
                        <td>{r.values.note ?? ""}</td>
                        <ImportActionCell
                          action={r.action}
                          changes={r.changes.map((c) => ({
                            label: changeLabel(c.field),
                            from: changeValue(r.values.site_id, c.field, c.from),
                            to: changeValue(r.values.site_id, c.field, c.to),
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
                  disabled={counts.writing === 0 || noAsset || noStart}
                  onClick={() => void start()}
                >
                  <Plural value={counts.writing} one="Import # stop" other="Import # stops" />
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
                    <Plural value={shown.creates.length} one="# stop" other="# stops" />
                  </li>
                  {shown.updates.length > 0 ? (
                    <li data-testid="import-updated">
                      <Plural
                        value={shown.updates.length}
                        one="# stop updated"
                        other="# stops updated"
                      />
                    </li>
                  ) : null}
                  {counts.reasons > 0 ? (
                    <li>
                      <Plural value={counts.reasons} one="# reason" other="# reasons" />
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
                  <Link to="/reports" className="ui-btn ui-btn--primary">
                    {t`Open the reports`}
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
