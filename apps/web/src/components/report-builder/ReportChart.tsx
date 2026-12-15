// A report's chart (contracts §91.1): hand-written SVG, colours from the tokens only
// (`report-builder.css`, `color-literals.test.ts`), no chart library. Bars run across — a row
// per category with its words on the left, so long asset names fit a phone — stacked when the
// series add up (a count, a sum), side by side for an average; a line runs over a time group, one
// line per series, an empty bucket a gap only for an average. The chart takes its container's
// width; the table under it holds every number (the chart is `aria-hidden` beside its summary).

import { Trans, useLingui } from "@lingui/react/macro";
import { type RefObject, useLayoutEffect, useMemo, useRef, useState } from "react";
import { niceTicks } from "../../lib/meter-chart.ts";
import { type ChartModel, OTHER_SERIES } from "../../lib/report-builder/present.ts";
import "./report-builder.css";

/** Before the first measure (and in tests, which have no layout). */
const DEFAULT_WIDTH = 640;
/** One character of the axis text (11.5 px) is about this wide. */
const CHAR = 7;
/** One character of a bar's label (13 px proportional) at its widest. */
const LABEL_CHAR = 8;
const ROW = 28;
const BAR = 18;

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

function cut(text: string, chars: number): string {
  return text.length > chars ? `${text.slice(0, Math.max(1, chars - 1))}…` : text;
}

export interface ReportChartProps {
  model: ChartModel;
  kind: "bar" | "line";
  /** A category's words (the axis group's key). */
  categoryText(key: string | null): string;
  /** A category's short words under a line chart's axis («Sep 21»); `categoryText` by default. */
  axisText?(key: string | null): string;
  /** A series' words (the other group's key); «Other» for the rest. */
  seriesText(key: string | null): string;
  /** A number in display units, worded. */
  numberText(n: number): string;
  /** What the chart shows, for screen readers («Work orders by asset»). */
  summary: string;
}

export function ReportChart(props: ReportChartProps) {
  const { model } = props;
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  const multi = model.series.length > 1;
  return (
    <figure
      className="rb-chart"
      data-testid="rb-chart"
      data-kind={props.kind}
      data-categories={model.categories.length}
      data-series={model.series.length}
    >
      <div ref={box} className="rb-chart__plot" role="img" aria-label={props.summary}>
        {props.kind === "line" ? (
          <LineChart {...props} width={width} />
        ) : (
          <BarChart {...props} width={width} />
        )}
      </div>
      {multi ? (
        <ul className="rb-chart__legend" data-testid="rb-chart-legend">
          {model.series.map((s, i) => (
            <li key={String(s.key)}>
              <span className={`rb-chart__swatch rb-chart__s${i}`} aria-hidden="true" />
              {s.key === OTHER_SERIES ? <Trans>Other</Trans> : props.seriesText(s.key)}
            </li>
          ))}
        </ul>
      ) : null}
      {model.hidden > 0 ? (
        <figcaption className="ui-muted rb-chart__note">
          <Trans>
            The chart shows the first {model.categories.length}; the table has all{" "}
            {model.categories.length + model.hidden}.
          </Trans>
        </figcaption>
      ) : null}
    </figure>
  );
}

function BarChart({
  model,
  categoryText,
  numberText,
  width,
}: ReportChartProps & { width: number }) {
  const geometry = useMemo(() => {
    const [lo0, hi0] = model.stacked ? model.stackExtent : model.eachExtent;
    const ticks = niceTicks(lo0, hi0 === lo0 ? lo0 + 1 : hi0, width < 480 ? 3 : 5);
    const lo = Math.min(0, ticks[0] ?? 0);
    const hi = Math.max(0, ticks[ticks.length - 1] ?? 1);
    const labelWidth = Math.min(Math.round(width * 0.38), 220);
    const left = labelWidth + 8;
    const right = width - 64;
    const span = hi - lo || 1;
    const x = (v: number) => left + ((v - lo) / span) * (right - left);
    const height = model.categories.length * ROW + 24;
    return { ticks, x, left, right, height, chars: Math.floor(labelWidth / LABEL_CHAR) };
  }, [model, width]);
  const { ticks, x, height, chars } = geometry;
  const zero = x(0);
  const seriesCount = model.series.length;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <g className="rb-chart__grid">
        {ticks.map((tick) => (
          <g key={tick}>
            <line x1={x(tick)} x2={x(tick)} y1={0} y2={height - 20} />
            <text x={x(tick)} y={height - 6} textAnchor="middle">
              {numberText(tick)}
            </text>
          </g>
        ))}
      </g>
      {model.categories.map((category, i) => {
        const top = i * ROW + (ROW - BAR) / 2;
        let pos = 0;
        let neg = 0;
        let total = 0;
        return (
          <g key={String(category)} className="rb-chart__row" data-testid="rb-chart-bar">
            <text
              className="rb-chart__label"
              x={geometry.left - 8}
              y={top + BAR - 4}
              textAnchor="end"
            >
              {cut(categoryText(category), chars)}
            </text>
            {model.series.map((s, j) => {
              const v = s.values[i];
              if (v === null || v === undefined || v === 0) return null;
              total += v;
              if (!model.stacked) {
                const h = BAR / seriesCount;
                const a = x(Math.min(0, v));
                const b = x(Math.max(0, v));
                return (
                  <rect
                    key={String(s.key)}
                    className={`rb-chart__s${j}`}
                    x={a}
                    y={top + j * h}
                    width={Math.max(1, b - a)}
                    height={Math.max(1, h - 1)}
                  />
                );
              }
              const from = v >= 0 ? pos : neg + v;
              if (v >= 0) pos += v;
              else neg += v;
              const a = x(from);
              const b = x(from + Math.abs(v));
              return (
                <rect
                  key={String(s.key)}
                  className={`rb-chart__s${j}`}
                  x={a}
                  y={top}
                  width={Math.max(1, b - a)}
                  height={BAR}
                />
              );
            })}
            {model.stacked ? (
              <text className="rb-chart__value" x={x(Math.max(pos, 0)) + 6} y={top + BAR - 4}>
                {numberText(total)}
              </text>
            ) : null}
          </g>
        );
      })}
      <line className="rb-chart__axis" x1={zero} x2={zero} y1={0} y2={height - 20} />
    </svg>
  );
}

function LineChart({
  model,
  categoryText,
  axisText,
  numberText,
  width,
}: ReportChartProps & { width: number }) {
  const tickText = axisText ?? categoryText;
  const { t } = useLingui();
  const height = width < 480 ? 220 : 260;
  const geometry = useMemo(() => {
    const [lo0, hi0] = model.eachExtent;
    const ticks = niceTicks(lo0, hi0 === lo0 ? lo0 + 1 : hi0, 4);
    const lo = Math.min(0, ticks[0] ?? 0);
    const hi = Math.max(0, ticks[ticks.length - 1] ?? 1);
    const axisWidth = Math.max(...ticks.map((tk) => numberText(tk).length)) * CHAR + 10;
    const left = axisWidth;
    const right = width - 12;
    const top = 10;
    const bottom = height - 28;
    const n = model.categories.length;
    const x = (i: number) => (n <= 1 ? (left + right) / 2 : left + (i / (n - 1)) * (right - left));
    const y = (v: number) => bottom - ((v - lo) / (hi - lo || 1)) * (bottom - top);
    // every k-th label so they never overlap: the longest label and a gap
    const longest = Math.max(1, ...model.categories.map((c) => tickText(c).length));
    const every = Math.max(1, Math.ceil((n * (longest * CHAR + 16)) / Math.max(1, right - left)));
    return { ticks, left, right, top, bottom, x, y, every };
  }, [model, width, height, numberText, tickText]);
  const { ticks, left, right, bottom, x, y, every } = geometry;
  const dots = model.categories.length <= 40;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <g className="rb-chart__grid">
        {ticks.map((tick) => (
          <g key={tick}>
            <line x1={left} x2={right} y1={y(tick)} y2={y(tick)} />
            <text x={left - 6} y={y(tick) + 4} textAnchor="end">
              {numberText(tick)}
            </text>
          </g>
        ))}
      </g>
      <line className="rb-chart__axis" x1={left} x2={right} y1={y(0)} y2={y(0)} />
      {model.categories.map((c, i) =>
        i % every === 0 ? (
          <text
            key={String(c)}
            className="rb-chart__tick"
            x={x(i)}
            y={bottom + 18}
            textAnchor={
              model.categories.length > 1 && i === 0
                ? "start"
                : model.categories.length > 1 && i === model.categories.length - 1
                  ? "end"
                  : "middle"
            }
          >
            {tickText(c)}
          </text>
        ) : null,
      )}
      {model.series.map((s, j) => {
        // a gap where an average has nothing to average
        const runs: Array<Array<[number, number]>> = [[]];
        s.values.forEach((v, i) => {
          if (v === null) {
            runs.push([]);
            return;
          }
          runs[runs.length - 1]?.push([x(i), y(v)]);
        });
        return (
          <g
            key={String(s.key)}
            className={`rb-chart__line rb-chart__s${j}`}
            data-testid="rb-chart-line"
          >
            {runs
              .filter((r) => r.length > 0)
              .map((r) => (
                <polyline
                  key={r.map((p) => p.join(",")).join(" ")}
                  points={r.map((p) => p.join(",")).join(" ")}
                />
              ))}
            {dots
              ? s.values.map((v, i) =>
                  v === null ? null : (
                    // biome-ignore lint/suspicious/noArrayIndexKey: one point per category, in order
                    <circle key={i} cx={x(i)} cy={y(v)} r={3}>
                      <title>{`${categoryText(model.categories[i] ?? null)}: ${numberText(v)}`}</title>
                    </circle>
                  ),
                )
              : null}
          </g>
        );
      })}
      {model.categories.length === 0 ? (
        <text x={(left + right) / 2} y={(bottom + 10) / 2} textAnchor="middle">
          {t`Nothing in this period.`}
        </text>
      ) : null}
    </svg>
  );
}
