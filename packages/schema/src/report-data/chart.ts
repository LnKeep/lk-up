// The chart of a report's result (contracts §91.2, §135.7): bars or a line over a time group, at
// most a few series, the rest summed as «Other». Pure and shared: the builder's screen
// (`ReportChart.tsx`) draws it as SVG, the server's PDFs (the builder's PDF, the scheduled
// sending) draw the same model with pdf-lib, so a printed chart shows what the screen shows.

import {
  isTimeGroup,
  type ReportGroup,
  type ReportMetric,
  type ReportResult,
  type ReportRow,
  type ReportTimeGroup,
  timeKeysBetween,
} from "../index.ts";
import { displayNumber } from "./table.ts";

/** Most bars (or points) a chart draws; the table holds the rest. */
export const CHART_CATEGORIES_MAX = 30;
/** Most series of a stacked bar or a line chart; the others are summed as «Other». */
export const CHART_SERIES_MAX = 5;
/** The key of the «Other» series. */
export const OTHER_SERIES = "\u0000other";

export interface ChartSeries {
  /** A key of the series group; `OTHER_SERIES` for the rest; null for the facts without one. */
  key: string | null;
  /** One value per category (in display units); null = nothing to draw there (an average of none). */
  values: Array<number | null>;
}

export interface ChartModel {
  /** The x axis (a time group) or the bars (any other group), in order. */
  axis: ReportGroup;
  categories: Array<string | null>;
  /** The second group when there is one; null for a single series. */
  seriesGroup: ReportGroup | null;
  series: ChartSeries[];
  /** Categories left out (beyond `CHART_CATEGORIES_MAX`). */
  hidden: number;
  /** Whether the series add up (a count or a sum): bars stack; an average's stand side by side. */
  stacked: boolean;
  /** Smallest and largest stacked total, 0 included (the stacked bars' axis). */
  stackExtent: [number, number];
  /** Smallest and largest single value, 0 included (side-by-side bars and lines). */
  eachExtent: [number, number];
}

function cellValue(rows: readonly ReportRow[], metric: ReportMetric): number | null {
  if (rows.length === 0) return metric.op === "avg" ? null : 0;
  if (metric.op === "avg") {
    const n = rows.reduce((s, r) => s + r.n, 0);
    return n > 0 ? rows.reduce((s, r) => s + r.sum, 0) / n : null;
  }
  return rows.reduce((s, r) => s + (r.value ?? 0), 0);
}

/**
 * The chart of a result: the time group (if any) is the axis, else the first group; the other
 * group, when there is one, makes the series — the largest few by their total, the rest summed
 * into «Other» (an average: the average of the rest). A time axis is filled from its first key to
 * its last (an empty week is 0, an average of none a gap). `null` without a group.
 */
export function chartModel(result: ReportResult): ChartModel | null {
  const groups = result.group;
  const first = groups[0];
  if (first === undefined) return null;
  const axisIndex = groups.findIndex(isTimeGroup) >= 0 ? groups.findIndex(isTimeGroup) : 0;
  const axis = groups[axisIndex] as ReportGroup;
  const seriesIndex = groups.length === 2 ? 1 - axisIndex : -1;
  const seriesGroup = seriesIndex >= 0 ? (groups[seriesIndex] as ReportGroup) : null;
  const metric = result.metric;

  // the categories: the result's own order (a time group by date, else by value)
  let categories: Array<string | null> = [];
  for (const r of result.rows) {
    const k = r.keys[axisIndex] ?? null;
    if (!categories.includes(k)) categories.push(k);
  }
  if (isTimeGroup(axis)) {
    const keys = categories.filter((k): k is string => k !== null).sort();
    const firstKey = keys[0];
    const lastKey = keys[keys.length - 1];
    categories =
      firstKey && lastKey ? timeKeysBetween(axis as ReportTimeGroup, firstKey, lastKey) : [];
  } else if (seriesIndex >= 0 && axisIndex === 0) {
    categories = result.firsts.map((r) => r.keys[0] ?? null);
  }
  const hidden = Math.max(0, categories.length - CHART_CATEGORIES_MAX);
  categories = categories.slice(0, CHART_CATEGORIES_MAX);

  const rowsAt = (category: string | null, seriesKey?: string | null) =>
    result.rows.filter(
      (r) =>
        (r.keys[axisIndex] ?? null) === category &&
        (seriesKey === undefined || (r.keys[seriesIndex] ?? null) === seriesKey),
    );
  const shown = (v: number | null) => (v === null ? null : displayNumber(metric, v));

  let series: ChartSeries[];
  if (seriesGroup === null) {
    series = [{ key: null, values: categories.map((c) => shown(cellValue(rowsAt(c), metric))) }];
  } else {
    const totals = new Map<string | null, number>();
    for (const r of result.rows) {
      const k = r.keys[seriesIndex] ?? null;
      totals.set(k, (totals.get(k) ?? 0) + Math.abs(metric.op === "avg" ? r.sum : (r.value ?? 0)));
    }
    const ranked = [...totals.entries()]
      .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
      .map(([k]) => k);
    const top = ranked.slice(0, CHART_SERIES_MAX);
    const rest = new Set(ranked.slice(CHART_SERIES_MAX));
    series = top.map((key) => ({
      key,
      values: categories.map((c) => shown(cellValue(rowsAt(c, key), metric))),
    }));
    if (rest.size > 0) {
      series.push({
        key: OTHER_SERIES,
        values: categories.map((c) =>
          shown(
            cellValue(
              rowsAt(c).filter((r) => rest.has(r.keys[seriesIndex] ?? null)),
              metric,
            ),
          ),
        ),
      });
    }
  }

  const stackExtent: [number, number] = [0, 0];
  const eachExtent: [number, number] = [0, 0];
  categories.forEach((_, i) => {
    let pos = 0;
    let neg = 0;
    for (const s of series) {
      const v = s.values[i] ?? 0;
      if (v >= 0) pos += v;
      else neg += v;
      eachExtent[0] = Math.min(eachExtent[0], v);
      eachExtent[1] = Math.max(eachExtent[1], v);
    }
    stackExtent[1] = Math.max(stackExtent[1], pos);
    stackExtent[0] = Math.min(stackExtent[0], neg);
  });
  return {
    axis,
    categories,
    seriesGroup,
    series,
    hidden,
    stacked: metric.op !== "avg",
    stackExtent,
    eachExtent,
  };
}

// ----- the chart a PDF draws (contracts §135.7) -----

/** The longest label of a category, a series or the measure a printed chart carries. */
export const PRINT_CHART_LABEL_MAX = 80;

/**
 * A chart as the table PDF draws it: the words already in the reader's language, the numbers in
 * display units. The builder sends it with the table (the server only typesets, §70.2); the
 * scheduled sending makes it from the same model on the server.
 */
export interface PrintChart {
  kind: "bar" | "line";
  /** Bars stack (a count or a sum); side by side for an average. */
  stacked: boolean;
  /** The measure, written over the value axis («Cost», «Labour (h)»). */
  valueLabel: string;
  categories: string[];
  series: Array<{ label: string; values: Array<number | null> }>;
  /** Categories left out of the chart (the table has them). */
  hidden: number;
}

export interface PrintChartWords {
  category(key: string | null): string;
  /** A series by its key; `OTHER_SERIES` and the single series of no group are asked too. */
  series(key: string | null): string;
  valueLabel: string;
}

function clipLabel(text: string): string {
  return text.length > PRINT_CHART_LABEL_MAX
    ? `${text.slice(0, PRINT_CHART_LABEL_MAX - 1)}…`
    : text;
}

/** The printed chart of a model, in the words given. */
export function printChart(
  model: ChartModel,
  kind: "bar" | "line",
  words: PrintChartWords,
): PrintChart {
  return {
    kind,
    stacked: kind === "bar" && model.stacked && model.series.length > 1,
    valueLabel: clipLabel(words.valueLabel),
    categories: model.categories.map((c) => clipLabel(words.category(c))),
    series: model.series.map((s) => ({
      label: clipLabel(words.series(s.key)),
      values: s.values.map((v) => (v === null || !Number.isFinite(v) ? null : v)),
    })),
    hidden: model.hidden,
  };
}

/** The largest and smallest value a printed chart's axis must hold, 0 included. */
export function printChartExtent(chart: PrintChart): [number, number] {
  let lo = 0;
  let hi = 0;
  chart.categories.forEach((_, i) => {
    if (chart.stacked) {
      let pos = 0;
      let neg = 0;
      for (const s of chart.series) {
        const v = s.values[i] ?? 0;
        if (v >= 0) pos += v;
        else neg += v;
      }
      hi = Math.max(hi, pos);
      lo = Math.min(lo, neg);
    } else {
      for (const s of chart.series) {
        const v = s.values[i] ?? 0;
        hi = Math.max(hi, v);
        lo = Math.min(lo, v);
      }
    }
  });
  return [lo, hi];
}

/**
 * Round ticks for a value axis from `lo` to `hi` (0 among them): steps of 1, 2, 2.5 or 5 times a
 * power of ten, about `count` of them; the first tick ≤ `lo`, the last ≥ `hi`. An empty (or a
 * vanishing) range gives `[0, 1]`.
 */
export function chartTicks(lo: number, hi: number, count = 5): number[] {
  const low = Math.min(0, lo);
  const high = Math.max(0, hi);
  // An empty range, or one too small to step (denormal values): the axis of nothing.
  if (!(high - low > 1e-9)) return [0, 1];
  const raw = (high - low) / Math.max(1, count);
  const power = 10 ** Math.floor(Math.log10(raw));
  // tolerances relative to the step, so a tiny range steps as cleanly as a large one
  const step =
    [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw * (1 - 1e-9)) ?? 10 * power;
  const eps = step * 1e-9;
  const first = Math.floor(low / step + 1e-9) * step;
  const ticks: number[] = [];
  for (let i = 0; i <= 50; i++) {
    const t = first + i * step;
    ticks.push(t);
    if (t >= high - eps) break;
  }
  return ticks.map((t) => (Math.abs(t) < eps ? 0 : Number(t.toPrecision(12))));
}

// ----- the KPI strip (contracts §135.8) -----

/** A report's headline numbers for its period, in display units (hours for minutes). */
export interface ReportKpis {
  /** The measure over the whole period; null for an average of nothing. */
  value: number | null;
  /** The same over the period before; null without one or for an average of nothing. */
  previous: number | null;
  /** `value − previous`, when both are numbers. */
  delta: number | null;
  /** The change in percent of `previous` (its size), when that is not 0. */
  percent: number | null;
  /** The records the period counts, and the period before's (null without one). */
  records: number;
  previousRecords: number | null;
}

/** The headline numbers of a result and, when there is one, the result of the period before. */
export function reportKpis(current: ReportResult, previous: ReportResult | null): ReportKpis {
  const shown = (r: ReportResult) =>
    r.total.value === null || r.total.value === undefined
      ? null
      : displayNumber(r.metric, r.total.value);
  const value = shown(current);
  const before = previous ? shown(previous) : null;
  const delta = value !== null && before !== null ? value - before : null;
  return {
    value,
    previous: before,
    delta,
    percent:
      delta !== null && before !== null && before !== 0 ? (delta / Math.abs(before)) * 100 : null,
    records: current.total.count,
    previousRecords: previous ? previous.total.count : null,
  };
}

/** One tile of the printed KPI strip: the words and the numbers already written. */
export interface PrintKpi {
  label: string;
  value: string;
  /** A second line under the value («−12 %», «last period 40»); optional. */
  note?: string;
}

/** Most tiles a strip holds. */
export const PRINT_KPIS_MAX = 4;

/**
 * A change in words: `+12` / `−3.5` and, when there is a percentage, ` (+15 %)`; «0» for no
 * change. `number` writes a magnitude in the reader's language.
 */
export function changeText(
  kpis: Pick<ReportKpis, "delta" | "percent">,
  number: (n: number) => string,
): string | null {
  if (kpis.delta === null) return null;
  const sign = kpis.delta > 0 ? "+" : kpis.delta < 0 ? "-" : "";
  const main = `${sign}${number(Math.abs(kpis.delta))}`;
  if (kpis.percent === null || kpis.delta === 0) return main;
  return `${main} (${sign}${Math.round(Math.abs(kpis.percent))}%)`;
}
