// The report builder's engine (plan 6.1 П2; contracts §91.1): pure functions, no database, no
// clock. A dataset adapter (the web's `lib/report-builder/`) turns the replica's records into
// facts — one per work order, stop, movement, labour entry… — already filtered by the dataset's
// list filters and the period; the engine groups them by at most two keys and measures each group
// (a count, or the sum or average of one number). The same code runs wherever a report runs, so
// a saved report reads the same on every device that holds the same records.
//
// Invariants (property-tested in `test/reports.test.ts`): the groups partition the facts — their
// counts add up to the total count and their sums to the total sum; the order of the facts
// changes nothing; a spec normalizes once and a saved (JSON) spec reloads to the same spec.

import { instantOf, pmZone, type WallTime, wallOf } from "./pm.ts";
import {
  REPORT_CHARTS,
  REPORT_DATASETS,
  REPORT_FIELDS,
  REPORT_PERIODS,
  REPORT_QUERY_MAX,
  REPORT_TIME_GROUPS,
  REPORT_WO_DATES,
  type ReportChart,
  type ReportDataset,
  type ReportField,
  type ReportGroup,
  type ReportMetric,
  type ReportPeriodKind,
  type ReportSpec,
  type ReportTimeGroup,
} from "./tables/reports.ts";

/** At most two groups (contracts §91.1). */
export const REPORT_GROUPS_MAX = 2;

/** What each dataset may be grouped by. */
export const DATASET_GROUPS: Readonly<Record<ReportDataset, readonly ReportGroup[]>> = {
  work_orders: [
    "site",
    "asset",
    "category",
    "type",
    "priority",
    "status",
    "person",
    "team",
    "month",
    "week",
    "day",
  ],
  pm: ["site", "asset", "priority", "person", "team", "month", "week", "day"],
  downtime: ["site", "asset", "category", "reason", "person", "month", "week", "day"],
  movements: ["site", "asset", "category", "reason", "person", "month", "week", "day"],
  labour: [
    "site",
    "asset",
    "category",
    "type",
    "priority",
    "person",
    "team",
    "month",
    "week",
    "day",
  ],
  requests: ["site", "asset", "category", "priority", "status", "person", "month", "week", "day"],
  assets: ["site", "category", "type", "status", "month", "week", "day"],
};

/** What each dataset may sum or average (a count is always there). */
export const DATASET_FIELDS: Readonly<Record<ReportDataset, readonly ReportField[]>> = {
  work_orders: ["minutes", "cost"],
  pm: ["minutes"],
  downtime: ["downtime_hours"],
  movements: ["quantity", "cost"],
  labour: ["minutes", "cost"],
  requests: [],
  assets: [],
};

export function isReportDataset(value: unknown): value is ReportDataset {
  return typeof value === "string" && (REPORT_DATASETS as readonly string[]).includes(value);
}

export function isTimeGroup(group: unknown): group is ReportTimeGroup {
  return typeof group === "string" && (REPORT_TIME_GROUPS as readonly string[]).includes(group);
}

// ----- the spec -----

/** A report as it opens: work orders this month, counted by status, as a table. */
export function defaultReportSpec(dataset: ReportDataset = "work_orders"): ReportSpec {
  return normalizeReportSpec({
    v: 1,
    dataset,
    query: "",
    period: { kind: "month" },
    group: [DATASET_GROUPS[dataset][0] ?? "site"],
    metric: { op: "count" },
    chart: "table",
  });
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `YYYY-MM-DD` of a real calendar day. */
export function isReportDate(text: unknown): text is string {
  if (typeof text !== "string") return false;
  const m = DATE.exec(text);
  if (!m) return false;
  const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return (
    t.getUTCFullYear() === Number(m[1]) &&
    t.getUTCMonth() + 1 === Number(m[2]) &&
    t.getUTCDate() === Number(m[3])
  );
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

/**
 * The spec in its one saved shape, whatever came in (an old save, a hand-made URL): a known
 * dataset; groups the dataset has, without repeats, at most one time group and two in all; a
 * measured field the dataset has (else a count); a line only over a time group (else bars); a
 * custom period only with two dates in order (else this month); the work-order date only on work
 * orders. `normalizeReportSpec(normalizeReportSpec(s))` is `normalizeReportSpec(s)`.
 */
export function normalizeReportSpec(input: unknown): ReportSpec {
  const raw = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const dataset = pick(raw.dataset, REPORT_DATASETS, "work_orders");
  const query =
    typeof raw.query === "string" && raw.query.length <= REPORT_QUERY_MAX
      ? raw.query.replace(/^\?+/, "")
      : "";

  const period = (
    typeof raw.period === "object" && raw.period !== null ? raw.period : {}
  ) as Record<string, unknown>;
  let kind: ReportPeriodKind = pick(period.kind, REPORT_PERIODS, "month");
  let from: string | undefined;
  let to: string | undefined;
  if (kind === "custom") {
    if (isReportDate(period.from) && isReportDate(period.to) && period.from <= period.to) {
      from = period.from;
      to = period.to;
    } else kind = "month";
  }

  const allowedGroups = DATASET_GROUPS[dataset];
  const group: ReportGroup[] = [];
  for (const g of Array.isArray(raw.group) ? raw.group : []) {
    if (group.length >= REPORT_GROUPS_MAX) break;
    if (typeof g !== "string" || !(allowedGroups as readonly string[]).includes(g)) continue;
    const key = g as ReportGroup;
    if (group.includes(key)) continue;
    if (isTimeGroup(key) && group.some(isTimeGroup)) continue;
    group.push(key);
  }

  const m = (typeof raw.metric === "object" && raw.metric !== null ? raw.metric : {}) as Record<
    string,
    unknown
  >;
  let metric: ReportMetric = { op: "count" };
  if ((m.op === "sum" || m.op === "avg") && typeof m.field === "string") {
    const field = m.field as ReportField;
    if (
      (REPORT_FIELDS as readonly string[]).includes(field) &&
      DATASET_FIELDS[dataset].includes(field)
    ) {
      metric = { op: m.op, field };
    }
  }

  let chart: ReportChart = pick(raw.chart, REPORT_CHARTS, "table");
  if (chart === "line" && !group.some(isTimeGroup)) chart = group.length > 0 ? "bar" : "table";
  if (chart === "bar" && group.length === 0) chart = "table";

  const spec: ReportSpec = {
    v: 1,
    dataset,
    query,
    period: kind === "custom" ? { kind, from, to } : { kind },
    group,
    metric,
    chart,
  };
  if (dataset === "work_orders") {
    const date = pick(raw.date, REPORT_WO_DATES, "created");
    if (date !== "created") spec.date = date;
  }
  return spec;
}

/**
 * Why a spec is not in its saved shape (the authority refuses such a payload), or null. A spec is
 * in shape exactly when `normalizeReportSpec` leaves it as it is.
 */
export function reportSpecProblem(spec: unknown): string | null {
  const normal = normalizeReportSpec(spec);
  return canonicalJson(normal) === canonicalJson(spec) ? null : "report_spec_not_normal";
}

/** JSON with object keys sorted: two equal specs write the same text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortKeys(v);
    }
    return out;
  }
  return value;
}

// ----- the period -----

/** `[from, to)` in unix ms; null = all time. */
export interface ReportRange {
  from: number;
  to: number;
}

function startOfDay(y: number, mo: number, d: number, zone: string): number {
  return instantOf({ y, mo, d, h: 0, mi: 0, s: 0, ms: 0 }, zone);
}

/**
 * The period on the calendar of `timeZone` at `now`: this week (Monday first), month, quarter or
 * year — the whole of it, the end exclusive; the last N days = today and the N − 1 days before;
 * two dates = the first day's start to the day after the last; all time = null.
 */
export function reportRange(
  period: ReportSpec["period"],
  now: number,
  timeZone: string,
): ReportRange | null {
  const zone = pmZone(timeZone);
  const w = wallOf(now, zone);
  const at = (y: number, mo: number, d: number) => startOfDay(y, mo, d, zone);
  switch (period.kind) {
    case "week": {
      const weekday = new Date(Date.UTC(w.y, w.mo - 1, w.d)).getUTCDay();
      const monday = w.d - ((weekday + 6) % 7);
      return { from: at(w.y, w.mo, monday), to: at(w.y, w.mo, monday + 7) };
    }
    case "month":
      return { from: at(w.y, w.mo, 1), to: at(w.y, w.mo + 1, 1) };
    case "quarter": {
      const first = Math.floor((w.mo - 1) / 3) * 3 + 1;
      return { from: at(w.y, first, 1), to: at(w.y, first + 3, 1) };
    }
    case "year":
      return { from: at(w.y, 1, 1), to: at(w.y + 1, 1, 1) };
    case "last7":
    case "last30":
    case "last90":
    case "last365": {
      const days = Number(period.kind.slice(4));
      return { from: at(w.y, w.mo, w.d - days + 1), to: at(w.y, w.mo, w.d + 1) };
    }
    case "custom": {
      const f = DATE.exec(period.from ?? "");
      const t = DATE.exec(period.to ?? "");
      if (!f || !t) return null;
      return {
        from: at(Number(f[1]), Number(f[2]), Number(f[3])),
        to: at(Number(t[1]), Number(t[2]), Number(t[3]) + 1),
      };
    }
    default:
      return null;
  }
}

/**
 * The period just before a report's (contracts §135.8), as two dates on the same calendar: the
 * week, month, quarter or year before; the N days before the last N days; as many days before a
 * custom period as it has. Null for all time (nothing to compare with) or a period without a range.
 */
export function previousReportPeriod(
  period: ReportSpec["period"],
  now: number,
  timeZone: string,
): ReportSpec["period"] | null {
  const zone = pmZone(timeZone);
  if (period.kind === "custom") {
    const f = DATE.exec(period.from ?? "");
    const t = DATE.exec(period.to ?? "");
    if (!f || !t) return null;
    const from = Date.UTC(Number(f[1]), Number(f[2]) - 1, Number(f[3]));
    const to = Date.UTC(Number(t[1]), Number(t[2]) - 1, Number(t[3]));
    if (to < from) return null;
    const days = Math.round((to - from) / 86_400_000) + 1;
    const day = (ms: number) => {
      const d = new Date(ms);
      return dayText({ y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate() });
    };
    return { kind: "custom", from: day(from - days * 86_400_000), to: day(from - 86_400_000) };
  }
  const range = reportRange(period, now, timeZone);
  if (!range) return null;
  // The same kind of period, read one moment before this one starts.
  const before = reportRange(period, range.from - 1, timeZone);
  if (!before) return null;
  return {
    kind: "custom",
    from: dayText(wallOf(before.from, zone)),
    to: dayText(wallOf(before.to - 1, zone)),
  };
}

/** Whether `at` falls into the range (any dated moment when the range is all time). */
export function inReportRange(at: number | null, range: ReportRange | null): boolean {
  if (range === null) return at !== null;
  return at !== null && at >= range.from && at < range.to;
}

// ----- facts, groups and measures -----

/**
 * One record as a report reads it: its site (whose calendar dates it), the moment the period and
 * the time groups read, its value for each non-time group (null = none: a work order without an
 * asset) and its numbers (null = unknown: a labour entry without a rate has no cost).
 */
export interface ReportFact {
  site_id: string;
  at: number | null;
  dims: Partial<Record<ReportGroup, string | null>>;
  values: Partial<Record<ReportField, number | null>>;
}

/** One group of a report: its keys in the spec's group order, and what was measured. */
export interface ReportRow {
  /** One key per group (`2026-09` for a month); null = the facts without one. */
  keys: Array<string | null>;
  /** Facts in the group. */
  count: number;
  /** Facts with the measured number (all of them for a count). */
  n: number;
  /** Σ of the measured number over those (the count for a count). */
  sum: number;
  /** What the report shows: the count, the sum, or the average (null without any number). */
  value: number | null;
}

export interface ReportResult {
  group: ReportGroup[];
  metric: ReportMetric;
  /** The groups, ordered: a time group by date, any other by value (largest first). */
  rows: ReportRow[];
  /**
   * The first group's own rows in the same order (with one group, `rows` itself): the bars of a
   * chart whose second group stacks inside them.
   */
  firsts: ReportRow[];
  /** Every fact in one row (`keys` empty). */
  total: ReportRow;
  /** Facts without the measured number: counted, left out of the sum and the average. */
  missing: number;
}

const pad = (n: number) => String(n).padStart(2, "0");

function dayText(w: Pick<WallTime, "y" | "mo" | "d">): string {
  return `${w.y}-${pad(w.mo)}-${pad(w.d)}`;
}

/**
 * The key of a moment in a time group on the zone's calendar: `2026-09` (month), the Monday that
 * starts its week `2026-09-21` (week), `2026-09-27` (day).
 */
export function timeKey(group: ReportTimeGroup, at: number, timeZone: string): string {
  const w = wallOf(at, pmZone(timeZone));
  if (group === "month") return `${w.y}-${pad(w.mo)}`;
  if (group === "day") return dayText(w);
  const weekday = new Date(Date.UTC(w.y, w.mo - 1, w.d)).getUTCDay();
  const monday = new Date(Date.UTC(w.y, w.mo - 1, w.d - ((weekday + 6) % 7)));
  return dayText({
    y: monday.getUTCFullYear(),
    mo: monday.getUTCMonth() + 1,
    d: monday.getUTCDate(),
  });
}

/** The longest run of time keys a chart fills. */
export const TIME_KEYS_MAX = 400;

/**
 * Every key of a time group from the key of `from` to the key of `last` inclusive (both
 * `timeKey`s of the same group), at most `TIME_KEYS_MAX`: the empty months of a line chart are
 * zero, not skipped. Pure calendar arithmetic on the keys, no zone needed.
 */
export function timeKeysBetween(group: ReportTimeGroup, first: string, last: string): string[] {
  const out: string[] = [];
  if (group === "month") {
    const [fy, fm] = first.split("-").map(Number) as [number, number];
    const [ly, lm] = last.split("-").map(Number) as [number, number];
    for (let i = fy * 12 + fm - 1; i <= ly * 12 + lm - 1 && out.length < TIME_KEYS_MAX; i++) {
      out.push(`${Math.floor(i / 12)}-${pad((i % 12) + 1)}`);
    }
    return out;
  }
  const step = group === "week" ? 7 : 1;
  const [y, m, d] = first.split("-").map(Number) as [number, number, number];
  for (let i = 0; out.length < TIME_KEYS_MAX; i += step) {
    const t = new Date(Date.UTC(y, m - 1, d + i));
    const key = dayText({ y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() });
    if (key > last) break;
    out.push(key);
  }
  return out;
}

const QUARTER_HOUR = 900_000;

/**
 * `timeKey` remembered per zone and quarter of an hour (every zone's offset is a whole number of
 * quarters today): a bucket whose first and last moment share a key keeps it; one that does not —
 * a historical offset of odd minutes — is never remembered. Reading a wall clock costs an
 * `Intl.DateTimeFormat` call; 10 000 facts in a year fall into far fewer buckets.
 */
function timeKeyCached(
  group: ReportTimeGroup,
  at: number,
  zone: string,
  cache: Map<string, string | false>,
): string {
  const bucket = Math.floor(at / QUARTER_HOUR);
  const id = `${zone}\u0000${group}\u0000${bucket}`;
  const known = cache.get(id);
  if (typeof known === "string") return known;
  if (known === undefined) {
    const first = timeKey(group, bucket * QUARTER_HOUR, zone);
    const last = timeKey(group, (bucket + 1) * QUARTER_HOUR - 1, zone);
    cache.set(id, first === last ? first : false);
    if (first === last) return first;
  }
  return timeKey(group, at, zone);
}

/** The fact's key in one group (a time group from its date on its site's calendar). */
export function factKey(
  fact: ReportFact,
  group: ReportGroup,
  zoneOf: (siteId: string) => string,
  cache?: Map<string, string | false>,
): string | null {
  if (isTimeGroup(group)) {
    if (fact.at === null) return null;
    const zone = zoneOf(fact.site_id);
    return cache ? timeKeyCached(group, fact.at, zone, cache) : timeKey(group, fact.at, zone);
  }
  const v = fact.dims[group];
  return typeof v === "string" && v !== "" ? v : null;
}

/** The fact's measured number: 1 for a count; null when it has none. */
export function factValue(fact: ReportFact, metric: ReportMetric): number | null {
  if (metric.op === "count") return 1;
  const v = fact.values[metric.field];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function emptyRow(keys: Array<string | null>): ReportRow {
  return { keys, count: 0, n: 0, sum: 0, value: 0 };
}

function add(row: ReportRow, value: number | null): void {
  row.count += 1;
  if (value === null) return;
  row.n += 1;
  row.sum += value;
}

function finish(row: ReportRow, metric: ReportMetric): ReportRow {
  row.value =
    metric.op === "count"
      ? row.count
      : metric.op === "sum"
        ? row.sum
        : row.n > 0
          ? row.sum / row.n
          : null;
  return row;
}

/** Larger value first (no value last), then more facts, then the key (none last). */
function byValue(a: ReportRow, b: ReportRow, level: number): number {
  const av = a.value ?? Number.NEGATIVE_INFINITY;
  const bv = b.value ?? Number.NEGATIVE_INFINITY;
  if (av !== bv) return bv - av;
  if (a.count !== b.count) return b.count - a.count;
  return byKey(a.keys[level] ?? null, b.keys[level] ?? null);
}

/** Keys in text order, the facts without one last. */
function byKey(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

/**
 * Groups the facts and measures each group (contracts §91.1). With two groups the rows come
 * first-key by first-key (the first key's order: by date for a time group, else by the first
 * key's total value), each first key's rows in the second key's order the same way. `zoneOf`
 * dates a fact on its site's calendar for a time group.
 */
export function runReport(
  facts: readonly ReportFact[],
  group: readonly ReportGroup[],
  metric: ReportMetric,
  zoneOf: (siteId: string) => string,
): ReportResult {
  const total = emptyRow([]);
  let missing = 0;
  const level1 = new Map<string | null, { row: ReportRow; inner: Map<string | null, ReportRow> }>();
  const g1 = group[0];
  const g2 = group[1];
  const keys = new Map<string, string | false>();
  for (const fact of facts) {
    const value = factValue(fact, metric);
    if (value === null) missing += 1;
    add(total, value);
    if (g1 === undefined) continue;
    const k1 = factKey(fact, g1, zoneOf, keys);
    let entry = level1.get(k1);
    if (!entry) {
      entry = { row: emptyRow([k1]), inner: new Map() };
      level1.set(k1, entry);
    }
    add(entry.row, value);
    if (g2 === undefined) continue;
    const k2 = factKey(fact, g2, zoneOf, keys);
    let inner = entry.inner.get(k2);
    if (!inner) {
      inner = emptyRow([k1, k2]);
      entry.inner.set(k2, inner);
    }
    add(inner, value);
  }
  finish(total, metric);
  const order = (g: ReportGroup, level: number) => (a: ReportRow, b: ReportRow) =>
    isTimeGroup(g) ? byKey(a.keys[level] ?? null, b.keys[level] ?? null) : byValue(a, b, level);
  const firsts = [...level1.values()].map((e) => ({ ...e, row: finish(e.row, metric) }));
  if (g1 !== undefined) firsts.sort((a, b) => order(g1, 0)(a.row, b.row));
  const rows: ReportRow[] = [];
  for (const e of firsts) {
    if (g2 === undefined) {
      rows.push(e.row);
      continue;
    }
    const inner = [...e.inner.values()].map((r) => finish(r, metric));
    inner.sort(order(g2, 1));
    rows.push(...inner);
  }
  return { group: [...group], metric, rows, firsts: firsts.map((e) => e.row), total, missing };
}
