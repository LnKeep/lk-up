// The meter page's chart as geometry (contracts §54; phone test 0.13.0, finding 9): the readings of
// the last 90 days with time to scale — a counter draws its total so a reset is no cliff, a gauge
// its values —, a y axis of round values and an x axis of whole days (or months) in the site's
// zone, the resets marked, the next due value as a threshold and the forecast as a segment from
// the latest reading to the day the total is expected to reach it. Pure: the page measures the
// width, formats the labels and draws; nothing here knows about words or colours.

import { counterTotals, type MeterKind } from "@lkup/schema";
import type { MeterReading } from "./meters.ts";
import { dateInZone, endOfDayMs } from "./wo-form.ts";

/** Days of readings the chart shows, back from the latest reading. */
export const METER_CHART_DAYS = 90;

const DAY = 86_400_000;
/** An x label is about this wide ("Sep 28"): at most one per this many pixels. */
const X_LABEL_SPACE = 56;
/** A y tick per this many pixels of plot height, about. */
const Y_TICK_SPACE = 44;

export interface ChartPoint {
  id: string;
  at: number;
  value: number;
  reset: boolean;
  x: number;
  y: number;
}

export interface ChartTick {
  value: number;
  y: number;
}

export interface ChartDateTick {
  at: number;
  x: number;
}

export interface MeterChartModel {
  count: number;
  /** A counter draws its total (a reset is no cliff), a gauge its values. */
  series: "total" | "value";
  /** The readings' span (unix ms), oldest to latest drawn. */
  from: number;
  to: number;
  /** The x axis' end: `to`, or later to leave room for the forecast. */
  end: number;
  /** The values drawn (the readings only). */
  min: number;
  max: number;
  width: number;
  height: number;
  /** The plot's box inside the chart: the axes' labels live outside it. */
  plot: { left: number; top: number; right: number; bottom: number };
  points: ChartPoint[];
  /** `x,y x,y …` for an SVG `<polyline points>`; empty below two readings. */
  line: string;
  yTicks: ChartTick[];
  xTicks: ChartDateTick[];
  /** How the x labels read: a day ("Sep 28"), a month ("Oct"), or a time (a span under two days). */
  xFormat: "day" | "month" | "time";
  /** The next due value, a horizontal line across the plot. */
  threshold: { value: number; y: number } | null;
  /**
   * From the latest reading to the forecast crossing of the threshold; `clipped` when the day
   * lies beyond the axis (the segment stops at the right edge, heading there).
   */
  forecast: { x1: number; y1: number; x2: number; y2: number; at: number; clipped: boolean } | null;
}

export interface MeterChartInput {
  readings: readonly MeterReading[];
  kind: MeterKind;
  width: number;
  height: number;
  zone: string;
  /** The next due value of a schedule that follows the meter (counters only). */
  due?: number | null;
  /** When the total is expected to reach `due` (unix ms); null without a rate. */
  forecast?: number | null;
  /** The y labels' width: the page measures them (monospaced digits make it exact enough). */
  axisWidth?: number;
  days?: number;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** A round step near `raw`: 1, 2, 2.5 or 5 times a power of ten. */
export function niceStep(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  const base = 10 ** Math.floor(Math.log10(raw));
  const f = raw / base;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nice * base;
}

/** Round ticks covering `min`..`max`, about `target` of them; a flat range gets some room. */
export function niceTicks(min: number, max: number, target: number): number[] {
  let lo = min;
  let hi = max;
  if (hi === lo) {
    const pad = Math.max(1, Math.abs(hi) * 0.05);
    lo -= pad;
    hi += pad;
  }
  const step = niceStep((hi - lo) / Math.max(1, target));
  const first = Math.floor(lo / step) * step;
  const last = Math.ceil(hi / step) * step;
  const out: number[] = [];
  for (let i = 0; first + i * step <= last + step / 1e6; i++) {
    out.push(Number((first + i * step).toFixed(9)));
  }
  return out;
}

function addDays(date: string, days: number): string {
  const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** The first instant of a day in the zone. */
function startOfDay(date: string, zone: string): number {
  return (endOfDayMs(addDays(date, -1), zone) ?? 0) + 1;
}

/** Day starts from `from` to `end` every `step` days (weeks from a Monday). */
function dayTicks(from: number, end: number, zone: string, step: number): number[] {
  let date = dateInZone(from, zone);
  if (startOfDay(date, zone) < from) date = addDays(date, 1);
  if (step === 7 || step === 14) {
    const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
    const weekday = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; // Monday = 0
    if (weekday !== 0) date = addDays(date, 7 - weekday);
  }
  const out: number[] = [];
  for (let at = startOfDay(date, zone); at <= end && out.length < 400; ) {
    out.push(at);
    date = addDays(date, step);
    at = startOfDay(date, zone);
  }
  return out;
}

/** Month starts from `from` to `end` every `step` months. */
function monthTicks(from: number, end: number, zone: string, step: number): number[] {
  const [y0 = 1970, m0 = 1] = dateInZone(from, zone).split("-").map(Number);
  const out: number[] = [];
  for (let i = 0; out.length < 100; i++) {
    const month = m0 - 1 + i;
    if (month % step !== 0) continue;
    const date = new Date(Date.UTC(y0, month, 1)).toISOString().slice(0, 10);
    const at = startOfDay(date, zone);
    if (at > end) break;
    if (at >= from) out.push(at);
  }
  return out;
}

/** The x ticks: the finest whole-day or whole-month step whose labels fit `room` pixels. */
export function dateTicks(
  from: number,
  end: number,
  zone: string,
  room: number,
): { ticks: number[]; format: MeterChartModel["xFormat"] } {
  if (end - from < 2 * DAY) return { ticks: from === end ? [from] : [from, end], format: "time" };
  const most = Math.max(2, Math.floor(room / X_LABEL_SPACE));
  for (const step of [1, 2, 7, 14]) {
    const ticks = dayTicks(from, end, zone, step);
    if (ticks.length <= most) return { ticks, format: "day" };
  }
  for (const step of [1, 2, 3, 6, 12]) {
    const ticks = monthTicks(from, end, zone, step);
    if (ticks.length <= most) return { ticks, format: "month" };
  }
  return { ticks: [from, end], format: "day" };
}

/**
 * The chart's geometry in a `width` × `height` box: the live readings of the last `days` days
 * before the latest one, the threshold and the forecast when given, the axes' ticks.
 */
export function meterChartModel(input: MeterChartInput): MeterChartModel {
  const { readings, kind, width, height, zone } = input;
  const days = input.days ?? METER_CHART_DAYS;
  const series: MeterChartModel["series"] = kind === "counter" ? "total" : "value";
  const live =
    kind === "counter"
      ? counterTotals(readings).map((r) => ({
          id: r.id,
          at: r.read_at,
          v: r.total,
          reset: r.reset,
        }))
      : readings
          .filter((r) => !r.retracted)
          .sort((a, b) => a.read_at - b.read_at || a.id.localeCompare(b.id))
          .map((r) => ({ id: r.id, at: r.read_at, v: r.value, reset: false }));
  const plot = {
    left: input.axisWidth ?? 48,
    top: 14,
    right: width - 14,
    bottom: height - 26,
  };
  const latest = live.at(-1);
  const empty: MeterChartModel = {
    count: 0,
    series,
    from: 0,
    to: 0,
    end: 0,
    min: 0,
    max: 0,
    width,
    height,
    plot,
    points: [],
    line: "",
    yTicks: [],
    xTicks: [],
    xFormat: "day",
    threshold: null,
    forecast: null,
  };
  if (!latest) return empty;
  const shown = live.filter((r) => r.at >= latest.at - days * DAY);
  const from = shown[0]?.at ?? latest.at;
  const to = latest.at;
  const values = shown.map((r) => r.v);
  const min = Math.min(...values);
  const max = Math.max(...values);

  const due =
    series === "total" && input.due != null && Number.isFinite(input.due) ? input.due : null;
  const at = due !== null && input.forecast != null && input.forecast > to ? input.forecast : null;
  // Room for the forecast: as far ahead as the history reaches back (two weeks at least).
  const reach = to + Math.max(to - from, 14 * DAY);
  const end = at === null ? to : Math.min(at, reach);

  const yTicks = niceTicks(
    Math.min(min, due ?? min),
    Math.max(max, due ?? max),
    Math.max(2, Math.round((plot.bottom - plot.top) / Y_TICK_SPACE)),
  );
  const lo = yTicks[0] ?? min;
  const hi = yTicks.at(-1) ?? max;
  const x = (t: number) =>
    end === from
      ? (plot.left + plot.right) / 2
      : plot.left + ((plot.right - plot.left) * (t - from)) / (end - from);
  const y = (v: number) =>
    hi === lo
      ? (plot.top + plot.bottom) / 2
      : plot.bottom - ((plot.bottom - plot.top) * (v - lo)) / (hi - lo);

  const points = shown.map((r) => ({
    id: r.id,
    at: r.at,
    value: r.v,
    reset: r.reset,
    x: round1(x(r.at)),
    y: round1(y(r.v)),
  }));
  let forecast: MeterChartModel["forecast"] = null;
  if (due !== null && at !== null && points.length >= 2) {
    const clipped = at > end;
    const last = latest.v;
    const valueAt = clipped ? last + ((due - last) * (end - to)) / (at - to) : due;
    forecast = {
      x1: round1(x(to)),
      y1: round1(y(last)),
      x2: round1(x(clipped ? end : at)),
      y2: round1(y(valueAt)),
      at,
      clipped,
    };
  }
  const dates = dateTicks(from, end, zone, plot.right - plot.left);
  return {
    count: shown.length,
    series,
    from,
    to,
    end,
    min,
    max,
    width,
    height,
    plot,
    points,
    line: points.length < 2 ? "" : points.map((p) => `${p.x},${p.y}`).join(" "),
    yTicks: yTicks.map((value) => ({ value, y: round1(y(value)) })),
    xTicks: dates.ticks.map((t) => ({ at: t, x: round1(x(t)) })),
    xFormat: dates.format,
    threshold: due === null ? null : { value: due, y: round1(y(due)) },
    forecast,
  };
}
