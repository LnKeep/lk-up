// `/reports/new` and `/reports/saved/:id` (plan 6.1 П2; contracts §91.1, §91.2), managers and up:
// the report builder. What to count (work orders, PM, downtime, parts movements, labour,
// requests, assets) → its list's filters → the period (and, for work orders, which date) and the
// site → group by up to two of site, asset, category, type, priority, status, reason, person,
// team, month / week / day → count, or the sum / average of a number → a table, bars or a line.
// It runs on this device's replica, offline too, like the Reports blocks. Saved, it is the
// owner's (`saved_report`), shared with the managers of its site on request; a shared one opens
// read-only for the others, who may save a copy of their own. Export as CSV, PDF or Excel.
// Contracts §91.3: a saved report can be mailed on a schedule (**Send by email…**).

import { Trans, useLingui } from "@lingui/react/macro";
import {
  canonicalJson,
  DATASET_FIELDS,
  DATASET_GROUPS,
  defaultReportSpec,
  isTimeGroup,
  normalizeReportSpec,
  pmZone,
  REPORT_CHARTS,
  REPORT_DATASETS,
  REPORT_NAME_MAX,
  REPORT_PERIODS,
  REPORT_WO_DATES,
  type ReportDataset,
  type ReportGroup,
  type ReportMetric,
  type ReportSpec,
} from "@lkup/schema";
import { Button, Dialog, EmptyState, Field, Input, PageHeader, Select } from "@lkup/ui";
import { type FormEvent, useEffect, useId, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useValueText } from "../components/list/FilterBar.tsx";
import { FilterPanel } from "../components/list/FilterPanel.tsx";
import { dayOf, ReportResultView } from "../components/report-builder/ReportResultView.tsx";
import { ReportSchedules } from "../components/report-builder/ReportSchedules.tsx";
import "../components/list/list.css";
import "../components/report-builder/report-builder.css";
import { useNow } from "../lib/downtime-hooks.ts";
import {
  activeFilterCount,
  filterValues,
  type ListQuery,
  serializeListQuery,
  toggleValue,
  withFilter,
} from "../lib/list-query.ts";
import { useReportWords } from "../lib/report-builder/labels.tsx";
import { deviceZone, useReportSource } from "../lib/report-builder/source.tsx";
import {
  cleanName,
  createReportWrite,
  mayEditSaved,
  maySave,
  type SavedReportRow,
  updateReportWrite,
  useSavedReports,
} from "../lib/saved-reports.ts";
import { usePersonNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";
import { RoleGate } from "./settings/shared.tsx";

export function ReportBuilderPage() {
  return (
    <RoleGate minimum="manager">
      <BuilderScreen />
    </RoleGate>
  );
}

function BuilderScreen() {
  const { t } = useLingui();
  const { id } = useParams();
  const reports = useSavedReports();
  if (id === undefined) return <Builder saved={null} />;
  const saved = reports.find((r) => r.id === id);
  if (!saved || saved.deleted) {
    return (
      <>
        <PageHeader title={t`Report`} />
        <EmptyState
          title={saved ? <Trans>This report was deleted</Trans> : <Trans>Report not found</Trans>}
          description={<Trans>It is not on this device: deleted, or not shared with you.</Trans>}
          action={
            <Link to="/reports" className="ui-btn ui-btn--secondary">
              {t`Back to Reports`}
            </Link>
          }
        />
      </>
    );
  }
  return <Builder key={saved.id} saved={saved} />;
}

/** `sum:minutes` / `avg:cost` / `count`: the measure select's value. */
function metricValue(m: ReportMetric): string {
  return m.op === "count" ? "count" : `${m.op}:${m.field}`;
}

function metricOf(value: string): ReportMetric {
  const [op, field] = value.split(":");
  if ((op === "sum" || op === "avg") && field) {
    return { op, field } as ReportMetric;
  }
  return { op: "count" };
}

function Builder({ saved }: { saved: SavedReportRow | null }) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const sync = useSync();
  const actor = useActor();
  const words = useReportWords();
  const valueWords = useValueText();
  const names = usePersonNames();
  const allSites = useLive("site");
  const sites = useMemo(
    () => allSites.filter((s) => actor?.site_ids.includes(s.entity_id)),
    [allSites, actor],
  );
  const now = useNow(60_000);
  const [spec, setSpecState] = useState<ReportSpec>(() => saved?.spec ?? defaultReportSpec());
  const [site, setSite] = useState<string | null>(saved?.site_id ?? null);
  const [name, setName] = useState(saved?.name ?? "");
  const [shared, setShared] = useState(saved?.shared ?? false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const ids = {
    dataset: useId(),
    period: useId(),
    from: useId(),
    to: useId(),
    date: useId(),
    site: useId(),
    group1: useId(),
    group2: useId(),
    metric: useId(),
    chart: useId(),
    name: useId(),
  };
  // A saved report changed elsewhere (another device of the owner) shows its new state.
  const savedJson = saved ? canonicalJson(saved) : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload only when the saved row changes
  useEffect(() => {
    if (!saved) return;
    setSpecState(saved.spec);
    setSite(saved.site_id);
    setName(saved.name);
    setShared(saved.shared);
  }, [savedJson]);

  const setSpec = (patch: Partial<ReportSpec>) => {
    setDone(null);
    setSpecState((s) => normalizeReportSpec({ ...s, ...patch }));
  };
  const source = useReportSource(spec, site, now);
  const siteName = site
    ? (fieldString(
        sites.find((s) => s.entity_id === site),
        "name",
      ) ?? "")
    : null;

  const owner = saved === null || saved.person_id === sync.personId;
  const editable = saved !== null && owner && mayEditSaved(actor, "saved_report", saved);
  const canSave = maySave(actor, site);
  const dirty =
    saved === null ||
    canonicalJson(saved.spec) !== canonicalJson(spec) ||
    saved.site_id !== site ||
    saved.name !== cleanName(name) ||
    saved.shared !== shared;

  const groups = DATASET_GROUPS[spec.dataset];
  const first = spec.group[0] ?? "";
  const second = spec.group[1] ?? "";
  const secondChoices = groups.filter(
    (g) => g !== first && !(isTimeGroup(g) && isTimeGroup(first)),
  );
  const hasTime = spec.group.some(isTimeGroup);
  const query = source.query;
  const setQuery = (next: ListQuery) =>
    setSpec({ query: serializeListQuery(next, source.querySpec) });

  function setGroups(a: string, b: string): void {
    const next = [a, b].filter((g): g is ReportGroup => g !== "");
    // a line needs its time group; bars need a group
    const chart =
      spec.chart === "line" && !next.some(isTimeGroup)
        ? next.length > 0
          ? "bar"
          : "table"
        : spec.chart === "bar" && next.length === 0
          ? "table"
          : spec.chart;
    setSpec({ group: next, chart });
  }

  async function save(asNew: boolean): Promise<void> {
    const clean = cleanName(name);
    if (clean === "") {
      setProblem(t`Give the report a name.`);
      return;
    }
    if (!sync.personId) return;
    setProblem(null);
    setBusy(true);
    try {
      if (saved && !asNew && editable) {
        await sync.write(updateReportWrite(saved.id, { name: clean, site_id: site, shared, spec }));
        setDone(t`Saved.`);
      } else {
        const op = await sync.write(
          createReportWrite(sync.personId, clean, site, saved && !owner ? false : shared, spec),
        );
        navigate(`/reports/saved/${op.entity_id}`, { replace: saved === null });
      }
    } catch {
      setProblem(t`The report could not be saved.`);
    } finally {
      setBusy(false);
    }
  }

  async function remove(): Promise<void> {
    if (!saved) return;
    setBusy(true);
    try {
      await sync.write({
        entity: "saved_report",
        entity_id: saved.id,
        kind: "delete",
        payload: {},
      });
      navigate("/reports");
    } catch {
      setProblem(t`The report could not be deleted.`);
      setDeleting(false);
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void save(!editable);
  }

  const ownerName = saved && !owner ? (names.get(saved.person_id) ?? t`Unknown person`) : null;
  const title = saved ? saved.name : t`New report`;
  const activeFilters = activeFilterCount(query);
  return (
    <>
      <PageHeader
        title={title}
        description={t`Build a report from the data on this device: what to count, which filters, how to group and what to measure.`}
      />
      <p className="settings__note">
        <Link to="/reports">{t`Back to Reports`}</Link>
      </p>
      {ownerName ? (
        <p className="settings__note" data-testid="rb-shared-by">
          <Trans>Shared by {ownerName}. You may change it here and save a copy of your own.</Trans>
        </p>
      ) : null}

      <div className="rb-builder" data-testid="rb-builder">
        <Field label={t`Count`} htmlFor={ids.dataset}>
          <Select
            id={ids.dataset}
            value={spec.dataset}
            data-testid="rb-dataset"
            onChange={(e) => {
              const dataset = e.target.value as ReportDataset;
              const base = defaultReportSpec(dataset);
              setSpec({ ...base, period: spec.period, chart: spec.chart });
            }}
          >
            {REPORT_DATASETS.map((d) => (
              <option key={d} value={d}>
                {words.dataset[d]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t`Period`} htmlFor={ids.period}>
          <Select
            id={ids.period}
            value={spec.period.kind}
            data-testid="rb-period"
            onChange={(e) => {
              const kind = e.target.value as ReportSpec["period"]["kind"];
              if (kind !== "custom") {
                setSpec({ period: { kind } });
                return;
              }
              // two dates to start from: the period shown now, on the report's calendar
              const range = source.range;
              const from = dayOf(range ? range.from : now, source.zone);
              const to = dayOf(range ? range.to - 1 : now, source.zone);
              setSpec({ period: { kind, from, to } });
            }}
          >
            {REPORT_PERIODS.map((p) => (
              <option key={p} value={p}>
                {words.period[p]}
              </option>
            ))}
          </Select>
        </Field>
        {spec.period.kind === "custom" ? (
          <>
            <Field label={t`From`} htmlFor={ids.from}>
              <Input
                id={ids.from}
                type="date"
                value={spec.period.from ?? ""}
                data-testid="rb-from"
                onChange={(e) => setSpec({ period: { ...spec.period, from: e.target.value } })}
              />
            </Field>
            <Field label={t`To`} htmlFor={ids.to}>
              <Input
                id={ids.to}
                type="date"
                value={spec.period.to ?? ""}
                data-testid="rb-to"
                onChange={(e) => setSpec({ period: { ...spec.period, to: e.target.value } })}
              />
            </Field>
          </>
        ) : null}
        {spec.dataset === "work_orders" ? (
          <Field label={t`Date`} htmlFor={ids.date}>
            <Select
              id={ids.date}
              value={spec.date ?? "created"}
              data-testid="rb-date"
              onChange={(e) => setSpec({ date: e.target.value as ReportSpec["date"] })}
            >
              {REPORT_WO_DATES.map((d) => (
                <option key={d} value={d}>
                  {words.woDate[d]}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        {sites.length > 1 ? (
          <Field label={t`Site`} htmlFor={ids.site}>
            <Select
              id={ids.site}
              value={site ?? ""}
              data-testid="rb-site"
              onChange={(e) => {
                setDone(null);
                setSite(e.target.value || null);
              }}
            >
              <option value="">{t`All my sites`}</option>
              {sites.map((s) => (
                <option key={s.entity_id} value={s.entity_id}>
                  {fieldString(s, "name")}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <Field label={t`Group by`} htmlFor={ids.group1}>
          <Select
            id={ids.group1}
            value={first}
            data-testid="rb-group-1"
            onChange={(e) => {
              const a = e.target.value;
              const keepSecond =
                second !== a && !(isTimeGroup(second) && isTimeGroup(a)) ? second : "";
              setGroups(a, a === "" ? "" : keepSecond);
            }}
          >
            <option value="">{t`No grouping`}</option>
            {groups.map((g) => (
              <option key={g} value={g}>
                {words.group(spec.dataset, g)}
              </option>
            ))}
          </Select>
        </Field>
        {first !== "" ? (
          <Field label={t`Then by`} htmlFor={ids.group2}>
            <Select
              id={ids.group2}
              value={second}
              data-testid="rb-group-2"
              onChange={(e) => setGroups(first, e.target.value)}
            >
              <option value="">{t`Nothing else`}</option>
              {secondChoices.map((g) => (
                <option key={g} value={g}>
                  {words.group(spec.dataset, g)}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <Field label={t`Measure`} htmlFor={ids.metric}>
          <Select
            id={ids.metric}
            value={metricValue(spec.metric)}
            data-testid="rb-metric"
            onChange={(e) => setSpec({ metric: metricOf(e.target.value) })}
          >
            <option value="count">{t`Count`}</option>
            {DATASET_FIELDS[spec.dataset].flatMap((f) => {
              const label = words.field(spec.dataset, f);
              return [
                <option key={`sum:${f}`} value={`sum:${f}`}>
                  {t`Sum of ${label}`}
                </option>,
                <option key={`avg:${f}`} value={`avg:${f}`}>
                  {t`Average of ${label}`}
                </option>,
              ];
            })}
          </Select>
        </Field>
        <Field label={t`Show as`} htmlFor={ids.chart}>
          <Select
            id={ids.chart}
            value={spec.chart}
            data-testid="rb-chart-kind"
            onChange={(e) => setSpec({ chart: e.target.value as ReportSpec["chart"] })}
          >
            {REPORT_CHARTS.map((c) => (
              <option
                key={c}
                value={c}
                disabled={(c === "line" && !hasTime) || (c === "bar" && spec.group.length === 0)}
              >
                {words.chart[c]}
              </option>
            ))}
          </Select>
        </Field>
      </div>

      <div className="rb-filters" data-testid="rb-filters">
        <Button size="sm" onClick={() => setFiltersOpen(true)} data-testid="rb-filter">
          {activeFilters > 0 ? <Trans>Filters ({activeFilters})</Trans> : <Trans>Filters</Trans>}
        </Button>
        {source.fields.flatMap((field) =>
          filterValues(query, field.key).map((value) => {
            const label = field.label;
            const words = valueWords(field, value);
            const text = `${label}: ${words}`;
            return (
              <button
                key={`${field.key}=${value}`}
                type="button"
                className="list-chip"
                data-testid="rb-chip"
                aria-label={t`Remove ${text}`}
                onClick={() =>
                  setQuery(
                    field.kind === "multi"
                      ? toggleValue(query, field.key, value)
                      : withFilter(query, field.key, []),
                  )
                }
              >
                <span>{text}</span>
                <span className="list-chip__x" aria-hidden="true">
                  ×
                </span>
              </button>
            );
          }),
        )}
      </div>
      {filtersOpen ? (
        <FilterPanel
          fields={source.fields}
          query={query}
          onChange={setQuery}
          onClose={() => setFiltersOpen(false)}
        />
      ) : null}

      <ReportResultView
        spec={spec}
        source={source}
        siteName={siteName}
        name={cleanName(name) || words.dataset[spec.dataset]}
        now={now}
        exports
      />

      {canSave ? (
        <form className="rb-save" onSubmit={submit} data-testid="rb-save-form">
          <Field label={t`Name`} htmlFor={ids.name} error={problem ?? undefined}>
            <Input
              id={ids.name}
              value={name}
              maxLength={REPORT_NAME_MAX}
              placeholder={t`e.g. Breakdowns by machine this quarter`}
              data-testid="rb-name"
              invalid={problem !== null}
              onChange={(e) => {
                setDone(null);
                setName(e.target.value);
              }}
            />
          </Field>
          {owner ? (
            <label className="rb-check">
              <input
                type="checkbox"
                checked={shared}
                data-testid="rb-shared"
                onChange={(e) => {
                  setDone(null);
                  setShared(e.target.checked);
                }}
              />
              {siteName ? (
                <Trans>Share with the managers of {siteName}</Trans>
              ) : (
                <Trans>Share with every manager</Trans>
              )}
            </label>
          ) : null}
          <div className="rb-save__actions">
            {editable ? (
              <>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={busy || !dirty}
                  data-testid="rb-save"
                >
                  <Trans>Save changes</Trans>
                </Button>
                <Button disabled={busy} onClick={() => void save(true)} data-testid="rb-save-new">
                  <Trans>Save as a new report</Trans>
                </Button>
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() => setDeleting(true)}
                  data-testid="rb-delete"
                >
                  <Trans>Delete…</Trans>
                </Button>
              </>
            ) : (
              <Button type="submit" variant="primary" disabled={busy} data-testid="rb-save">
                {saved ? <Trans>Save a copy</Trans> : <Trans>Save report</Trans>}
              </Button>
            )}
          </div>
          <p className="export__status" aria-live="polite" data-testid="rb-save-status">
            {done}
          </p>
        </form>
      ) : (
        <p className="ui-muted settings__note">
          <Trans>Reports over this site are saved by its managers.</Trans>
        </p>
      )}
      {deleting && saved ? (
        <Dialog
          title={<Trans>Delete this report?</Trans>}
          closeLabel={t`Close`}
          busy={busy}
          onClose={() => setDeleting(false)}
          data-testid="rb-delete-dialog"
          actions={
            <>
              <Button variant="danger" disabled={busy} onClick={() => void remove()}>
                <Trans>Delete</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setDeleting(false)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              Dashboards that show it will say it is gone. The data it counts stays as it is.
            </Trans>
          </p>
        </Dialog>
      ) : null}
      {/* Contracts §91.3: a saved report mailed on a schedule (managers and admins). */}
      {saved ? (
        <ReportSchedules
          reportId={saved.id}
          siteId={saved.site_id}
          zone={
            saved.site_id
              ? pmZone(allSites.find((s) => s.entity_id === saved.site_id)?.fields.timezone)
              : deviceZone()
          }
        />
      ) : null}
    </>
  );
}
