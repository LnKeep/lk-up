// A report's result on this device (contracts §91.1, §91.2): the total and what it rests on, the
// chart (bars or a line), the table, and — on the builder's page — Export as CSV (on the device)
// and PDF / Excel through the server's table typesetter (§70.2–70.3). The builder and every tile of
// a dashboard draw a report through this one component.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { ReportSpec } from "@lkup/schema";
import {
  builderFileName,
  changeText,
  dayOf,
  nameSlug,
  type PrintKpi,
  printChart,
  reportKpis,
} from "@lkup/schema/report-data";
import { Button } from "@lkup/ui";
import { useMemo, useState } from "react";
import { canSaveFiles, saveBlob } from "../../lib/download.ts";
import { fetchTableFile, TABLE_MAX_ROWS, type TableKind } from "../../lib/list-export.ts";
import { filterValues } from "../../lib/list-query.ts";
import { formatCost, useCurrency } from "../../lib/parts.tsx";
import { useReportWords } from "../../lib/report-builder/labels.tsx";
import {
  chartModel,
  displayText,
  OTHER_SERIES,
  reportTable,
  reportTableBody,
  valueText,
} from "../../lib/report-builder/present.ts";
import { type ReportSource, useReportSource } from "../../lib/report-builder/source.tsx";
import { reportCsv } from "../../lib/reports.ts";
import { AdminTable } from "../../pages/settings/shared.tsx";
import { isSyncError } from "../../sync/transport.ts";
import { useValueText } from "../list/FilterBar.tsx";
import { ReportChart } from "./ReportChart.tsx";

// The file names live in @lkup/schema (contracts §91.3: a mailed report is named the same way);
// kept here by name.
export { builderFileName, dayOf, nameSlug };

/** The filters, the period and the site in words (the PDF's subtitle). */
export function useReportDescription(): (
  source: ReportSource,
  spec: ReportSpec,
  siteName: string | null,
) => string {
  const { t } = useLingui();
  const words = useReportWords();
  const valueWords = useValueText();
  return (source, spec, siteName) => {
    const parts: string[] = [words.dataset[spec.dataset]];
    parts.push(words.period[spec.period.kind]);
    parts.push(siteName ?? t`All my sites`);
    for (const field of source.fields) {
      const values = filterValues(source.query, field.key);
      if (values.length === 0) continue;
      const label = field.label;
      const list = values.map((v) => valueWords(field, v)).join(", ");
      parts.push(`${label}: ${list}`);
    }
    return parts.join(" · ");
  };
}

type Note = { kind: "idle" } | { kind: "saved"; name: string } | { kind: "error"; text: string };

/** A saved report drawn on its own (a dashboard tile): reads the replica, then the result. */
export function ReportView(props: {
  spec: ReportSpec;
  site: string | null;
  siteName: string | null;
  name: string;
  now: number;
  compact?: boolean;
}) {
  const source = useReportSource(props.spec, props.site, props.now);
  return <ReportResultView {...props} source={source} />;
}

export function ReportResultView({
  spec,
  source,
  siteName,
  name,
  now,
  exports = false,
  compact = false,
}: {
  spec: ReportSpec;
  /** The report run on this device (`useReportSource`). */
  source: ReportSource;
  siteName: string | null;
  /** The report's name (files and the PDF's title). */
  name: string;
  now: number;
  /** CSV, PDF and Excel under the result (the builder's page). */
  exports?: boolean;
  /** A dashboard tile: the chart alone when the report has one, else the table. */
  compact?: boolean;
}) {
  const { t, i18n } = useLingui();
  const words = useReportWords();
  const currency = useCurrency();
  const describe = useReportDescription();
  const [note, setNote] = useState<Note>({ kind: "idle" });
  const [making, setMaking] = useState<TableKind | null>(null);
  const savable = useMemo(() => canSaveFiles(), []);
  const { result } = source;
  const money = (n: number) => formatCost(n, i18n.locale, currency);
  const metricLabel = words.metric(spec.dataset, spec.metric);
  const text = (v: number | null) => valueText(spec.metric, v, i18n.locale, money);
  const table = reportTable(result, {
    groupLabel: (g) => words.group(spec.dataset, g),
    metricLabel,
    total: t({ message: "Total", context: "table total row" }),
    keyText: source.keyText,
    keyCell: source.keyCell,
    valueText: text,
  });
  const model = spec.chart === "table" ? null : chartModel(result);
  const groupWords = spec.group.map((g) => words.group(spec.dataset, g)).join(", ");
  const summary = groupWords ? t`${metricLabel} by ${groupWords}` : metricLabel;
  const axisGroup = model?.axis;
  const seriesGroup = model?.seriesGroup ?? null;

  // Contracts §135.8: the KPI strip — this period, the one before, the change, the records.
  const previous = source.previous;
  const kpiTiles: PrintKpi[] | null = (() => {
    if (!previous) return null;
    const k = reportKpis(result, previous);
    const shown = (n: number) => displayText(spec.metric, n, i18n.locale, money);
    const records = new Intl.NumberFormat(i18n.locale);
    return [
      { label: t`This period`, value: text(result.total.value) },
      { label: t`Previous period`, value: text(previous.total.value) },
      { label: t`Change`, value: changeText(k, shown) ?? "—" },
      {
        label: t`Records`,
        value: records.format(k.records),
        note: t`${records.format(k.previousRecords ?? 0)} in the period before`,
      },
    ];
  })();

  async function saveCsv(): Promise<void> {
    setNote({ kind: "idle" });
    const file = builderFileName(name, source.range, source.zone, now, "csv");
    try {
      const how = await saveBlob(reportCsv(table), file);
      if (how === "unsupported")
        setNote({ kind: "error", text: t`This device cannot save files.` });
      else if (how !== "cancelled") setNote({ kind: "saved", name: file });
    } catch {
      setNote({ kind: "error", text: t`The file could not be saved.` });
    }
  }

  async function serverFile(kind: TableKind): Promise<void> {
    setNote({ kind: "idle" });
    const max = TABLE_MAX_ROWS;
    if (table.rows.length > max) {
      setNote({
        kind: "error",
        text: t`One file holds at most ${max} rows. Narrow the filters first.`,
      });
      return;
    }
    setMaking(kind);
    try {
      // Contracts §135.7: the PDF draws the chart the screen shows, in the same words.
      const chart =
        model && axisGroup
          ? printChart(model, spec.chart === "line" ? "line" : "bar", {
              category: (key) => source.keyShort(axisGroup, key),
              series: (key) =>
                key === OTHER_SERIES
                  ? t`Other`
                  : seriesGroup
                    ? source.keyText(seriesGroup, key)
                    : metricLabel,
              valueLabel: metricLabel,
            })
          : null;
      const body = {
        ...reportTableBody(kind, table, name, describe(source, spec, siteName), spec.metric, chart),
        ...(kind === "pdf" && kpiTiles ? { kpis: kpiTiles } : {}),
      };
      const file = await fetchTableFile(kind, body, i18n.locale);
      const saveName = builderFileName(name, source.range, source.zone, now, kind);
      const how = await saveBlob(file.blob, saveName);
      if (how === "unsupported")
        setNote({ kind: "error", text: t`This device cannot save files.` });
      else if (how !== "cancelled") setNote({ kind: "saved", name: saveName });
    } catch (e) {
      setNote({
        kind: "error",
        text:
          isSyncError(e) && e.code === "too_large"
            ? t`One file holds at most ${max} rows. Narrow the filters first.`
            : t`The file could not be made. Check the connection to the server and try again.`,
      });
    } finally {
      setMaking(null);
    }
  }

  const based = result.total.count;
  return (
    <div className="rb-result" data-testid="rb-result" data-rows={result.rows.length}>
      <div className="rb-result__head">
        <span className="rb-result__total" data-testid="rb-total">
          {metricLabel}: {text(result.total.value)}
        </span>
        <span className="ui-muted rb-note" data-testid="rb-based">
          <Plural value={based} one="Based on # record" other="Based on # records" />
          {result.missing > 0 && spec.metric.op !== "count" ? (
            <>
              {"; "}
              <Plural
                value={result.missing}
                one="# has no value and is left out of the measure"
                other="# have no value and are left out of the measure"
              />
            </>
          ) : null}
          .
        </span>
        {exports ? (
          <span className="rb-result__exports">
            <Button
              size="sm"
              onClick={() => void saveCsv()}
              disabled={!savable}
              data-testid="rb-csv"
            >
              <Trans>Export as CSV</Trans>
            </Button>
            <Button
              size="sm"
              onClick={() => void serverFile("pdf")}
              disabled={!savable || making !== null}
              data-testid="rb-pdf"
            >
              {making === "pdf" ? <Trans>PDF…</Trans> : <Trans>PDF</Trans>}
            </Button>
            <Button
              size="sm"
              onClick={() => void serverFile("xlsx")}
              disabled={!savable || making !== null}
              data-testid="rb-xlsx"
            >
              {making === "xlsx" ? <Trans>Excel…</Trans> : <Trans>Excel</Trans>}
            </Button>
          </span>
        ) : null}
      </div>
      {exports ? (
        <p className="ui-muted rb-note">{words.dateNote(spec.dataset, spec.date)}</p>
      ) : null}
      {kpiTiles ? (
        <div className="rb-kpis" data-testid="rb-kpis">
          {kpiTiles.map((k) => (
            <div key={k.label} className="rb-kpi">
              <span className="rb-kpi__label">{k.label}</span>
              <span className="rb-kpi__value">{k.value}</span>
              {k.note ? <span className="rb-kpi__note ui-muted">{k.note}</span> : null}
            </div>
          ))}
        </div>
      ) : null}
      {model && axisGroup ? (
        <ReportChart
          model={model}
          kind={spec.chart === "line" ? "line" : "bar"}
          categoryText={(key) => source.keyText(axisGroup, key)}
          axisText={(key) => source.keyShort(axisGroup, key)}
          seriesText={(key) => (seriesGroup ? source.keyText(seriesGroup, key) : metricLabel)}
          numberText={(n) => displayText(spec.metric, n, i18n.locale, money)}
          summary={summary}
        />
      ) : null}
      {compact && model ? null : (
        <AdminTable<{ i: number; cells: string[] }>
          caption={summary}
          className="report__table"
          rowKey={(row) => String(row.i)}
          rows={table.rows.map((cells, i) => ({ i, cells }))}
          empty={t`Nothing in this period.`}
          columns={table.columns.map((header, i) => {
            const number = i === table.columns.length - 1;
            return {
              key: String(i),
              header,
              render: (row: { cells: string[] }) => row.cells[i] ?? "",
              align: number ? ("end" as const) : ("start" as const),
              mono: number,
              phone:
                i === 0 ? ("title" as const) : number ? ("end" as const) : ("labeled" as const),
            };
          })}
        />
      )}
      {exports ? (
        <p className="export__status" aria-live="polite" data-testid="rb-status">
          {note.kind === "saved" ? <Trans>Saved {note.name}.</Trans> : null}
          {note.kind === "error" ? (
            <span className="export__error" role="alert">
              {note.text}
            </span>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
