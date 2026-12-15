// The meter page's chart (contracts §54; phone test 0.13.0, finding 9), drawn on the board: the
// readings of the last 90 days as a line with points, time to scale; round values on the y axis
// (the top one with the unit) and whole days or months on the x axis in the site's zone; a reset
// marked where it happened; the next due value as a dashed threshold labelled "Due at 1,570 h";
// the forecast as a dashed segment from the latest reading to its day, labelled "≈ Oct 14 (in 16
// days)". The chart takes its container's width (390 px phones to desktops) and redraws on
// resize; the text keeps its size. Tapping, hovering or the arrow keys pick a reading, read out
// above the chart. The geometry is `lib/meter-chart.ts`; the readings list below is its table.

import { Trans, useLingui } from "@lingui/react/macro";
import type { MeterKind } from "@lkup/schema";
import {
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type ChartPoint, meterChartModel } from "../lib/meter-chart.ts";
import type { MeterReading } from "../lib/meters.ts";
import { useMeterText } from "./MeterText.tsx";
import "./meters.css";

/** Before the first measure (and in tests, which have no layout). */
const DEFAULT_WIDTH = 640;
/** One character of the axis text (11.5 px monospace) is about this wide. */
const CHAR = 7;

/** The width of `box`, following it as the page resizes. */
function useWidth(box: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setWidth(w);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [box]);
  return width;
}

export function MeterChart({
  readings,
  kind,
  unit,
  zone,
  due = null,
  forecast = null,
}: {
  readings: readonly MeterReading[];
  kind: MeterKind;
  unit: string;
  zone: string;
  /** The next due value of a schedule that follows the meter: the threshold. */
  due?: number | null;
  /** When the total is expected to reach it: the forecast segment. */
  forecast?: number | null;
}) {
  const { t, i18n } = useLingui();
  const text = useMeterText();
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  const height = width < 480 ? 230 : 280;
  const [picked, setPicked] = useState<string | null>(null);

  const model = useMemo(() => {
    // The y labels' width first (the top one carries the unit), then the geometry.
    const probe = meterChartModel({ readings, kind, width, height, zone, due, forecast });
    const labels = probe.yTicks.map((tick, i, all) =>
      i === all.length - 1 ? text.qty(tick.value, unit) : text.num(tick.value),
    );
    const axisWidth = Math.max(...labels.map((l) => l.length), 3) * CHAR + 14;
    return meterChartModel({ readings, kind, width, height, zone, due, forecast, axisWidth });
  }, [readings, kind, width, height, zone, due, forecast, unit, text]);

  const dayFormat = useMemo(() => {
    const options: Intl.DateTimeFormatOptions =
      model.xFormat === "month"
        ? { month: "short" }
        : model.xFormat === "time"
          ? { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }
          : { month: "short", day: "numeric" };
    return new Intl.DateTimeFormat(i18n.locale, { ...options, timeZone: zone });
  }, [model.xFormat, i18n.locale, zone]);
  const whenFormat = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.locale, {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: zone,
      }),
    [i18n.locale, zone],
  );

  const { plot, points } = model;
  const last = points.at(-1);
  const current: ChartPoint | undefined = points.find((p) => p.id === picked) ?? last;
  if (!last || !current) return null;

  function nearest(clientX: number, plotBox: HTMLElement): ChartPoint | undefined {
    const x = clientX - plotBox.getBoundingClientRect().left;
    let best: ChartPoint | undefined;
    for (const p of points) if (!best || Math.abs(p.x - x) < Math.abs(best.x - x)) best = p;
    return best;
  }
  function onPointer(event: PointerEvent<HTMLDivElement>): void {
    const p = nearest(event.clientX, event.currentTarget);
    if (p) setPicked(p.id);
  }
  function onKey(event: KeyboardEvent<HTMLDivElement>): void {
    const at = points.findIndex((p) => p.id === current?.id);
    const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = points[Math.min(points.length - 1, Math.max(0, at + step))];
    if (next) setPicked(next.id);
  }

  const counter = model.series === "total";
  const top = model.yTicks.length - 1;
  const threshold = model.threshold;
  const fc = model.forecast;
  // The threshold's labels — "Due at …" on the left, the forecast day on the right — sit above
  // the line, where the counter has not been yet; below it when the line runs along the top.
  const labelY = !threshold
    ? plot.top
    : threshold.y - plot.top >= 16
      ? threshold.y - 7
      : threshold.y + 15;
  const area = `${model.line} ${last.x},${plot.bottom} ${points[0]?.x ?? plot.left},${plot.bottom}`;
  const summary = t`${model.count} readings from ${whenFormat.format(model.from)} to ${whenFormat.format(model.to)}, ${text.qty(model.min, unit)} to ${text.qty(model.max, unit)}`;
  // A label near the plot's ends reads inwards, so it never leaves the chart.
  const anchor = (x: number) =>
    x - plot.left < 36 ? "start" : plot.right - x < 36 ? "end" : "middle";

  return (
    <figure
      className="meter-chart"
      data-testid="meter-chart"
      data-count={model.count}
      data-series={model.series}
      data-width={width}
    >
      <figcaption
        className="meter-chart__readout"
        aria-live="polite"
        data-testid="meter-chart-readout"
      >
        <span className="meter-chart__readout-label">
          {counter ? <Trans>Total</Trans> : <Trans>Reading</Trans>}
        </span>
        <span className="meter-chart__readout-value">{text.qty(current.value, unit)}</span>
        <span className="meter-chart__readout-when">
          {whenFormat.format(current.at)}
          {current.reset ? (
            <>
              {" · "}
              <Trans>counter reset</Trans>
            </>
          ) : null}
        </span>
      </figcaption>
      {/* A slider over the readings: tap, hover or the arrow keys pick one, read out above. */}
      <div
        className="meter-chart__plot"
        ref={box}
        role="slider"
        aria-label={summary}
        aria-orientation="horizontal"
        aria-valuemin={1}
        aria-valuemax={points.length}
        aria-valuenow={points.indexOf(current) + 1}
        aria-valuetext={`${text.qty(current.value, unit)}, ${whenFormat.format(current.at)}`}
        tabIndex={0}
        onPointerDown={onPointer}
        onPointerMove={onPointer}
        onKeyDown={onKey}
      >
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
          <g className="meter-chart__grid">
            {model.yTicks.map((tick, i) => (
              <g key={tick.value}>
                <line x1={plot.left} x2={plot.right} y1={tick.y} y2={tick.y} />
                <text x={plot.left - 8} y={tick.y + 4} textAnchor="end">
                  {i === top ? text.qty(tick.value, unit) : text.num(tick.value)}
                </text>
              </g>
            ))}
          </g>
          <g className="meter-chart__x">
            <line
              className="meter-chart__axis"
              x1={plot.left}
              x2={plot.right}
              y1={plot.bottom}
              y2={plot.bottom}
            />
            {model.xTicks.map((tick) => (
              <g key={tick.at}>
                <line x1={tick.x} x2={tick.x} y1={plot.bottom} y2={plot.bottom + 4} />
                <text x={tick.x} y={plot.bottom + 19} textAnchor={anchor(tick.x)}>
                  {dayFormat.format(tick.at)}
                </text>
              </g>
            ))}
          </g>
          {points
            .filter((p) => p.reset)
            .map((p) => (
              <g
                key={`reset-${p.id}`}
                className="meter-chart__reset"
                data-testid="meter-chart-reset"
              >
                <line x1={p.x} x2={p.x} y1={plot.top} y2={plot.bottom} />
                <text x={p.x} y={plot.top - 3} textAnchor={anchor(p.x)}>
                  {t`reset`}
                </text>
              </g>
            ))}
          {threshold ? (
            <g
              className="meter-chart__threshold"
              data-testid="meter-chart-due"
              data-value={threshold.value}
            >
              <line x1={plot.left} x2={plot.right} y1={threshold.y} y2={threshold.y} />
              <text x={plot.left + 6} y={labelY} textAnchor="start">
                {t`Due at ${text.qty(threshold.value, unit)}`}
              </text>
            </g>
          ) : null}
          {/* a wash under a counter's total; a gauge's values are points in time, not an amount */}
          {counter ? <polygon className="meter-chart__area" points={area} /> : null}
          <polyline className="meter-chart__line" points={model.line} />
          {fc ? (
            <g
              className="meter-chart__forecast"
              data-testid="meter-chart-forecast"
              data-clipped={fc.clipped || undefined}
            >
              <line x1={fc.x1} y1={fc.y1} x2={fc.x2} y2={fc.y2} />
              {fc.clipped ? null : <circle cx={fc.x2} cy={fc.y2} r={4.5} />}
              <text x={fc.x2} y={labelY} textAnchor="end">
                {fc.clipped ? `${text.day(fc.at, zone)} →` : text.day(fc.at, zone)}
              </text>
            </g>
          ) : null}
          {picked === null ? null : (
            <line
              className="meter-chart__cross"
              x1={current.x}
              x2={current.x}
              y1={plot.top}
              y2={plot.bottom}
            />
          )}
          {points.map((p) => (
            <circle
              key={p.id}
              className="meter-chart__dot"
              data-current={p.id === current.id || undefined}
              cx={p.x}
              cy={p.y}
              r={p.id === current.id ? 6 : 4}
            />
          ))}
        </svg>
      </div>
    </figure>
  );
}
