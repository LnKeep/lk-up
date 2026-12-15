// Reliability figures (contracts §55, decision 6; plan 6.1 П1; parity A4 "MTBF/MTTR"): pure
// functions over stops and work orders, the same on the device (its replica, whose figures have
// priority) and on the server (the authority's projection, open stops cut at the server's now).
// A failure is a `breakdown` stop; operating time is calendar time (shifts are П2). A stop nobody
// gave a reason (`unspecified`, contracts §144) counts in none of the figures, but the report names
// how many there were and for how long (`ReliabilityReport.unspecified`).
//
// For an asset and a period `[from, to)` cut at now:
// - failures = the asset's breakdown stops that start in the period;
// - downtime = the breakdown stops' overlap with the period, an open one running to
//   `min(now, to)` — overlapping stops of one asset (two phones) count once;
// - MTTR = the mean duration of the failures that have ended; none ended → null;
// - MTBF = (period − downtime) / failures; no failure → null;
// - availability = (period − downtime) / period; an empty period → null.
// Several assets (a site): sums over the assets — MTBF = Σ uptime / Σ failures, MTTR = Σ repair
// time / Σ ended failures, availability = Σ uptime / Σ period.
// Totals are by machine (the owner, 2026-09-29): `byMachine` moves a stop or a work order of a
// sub-assembly or a position to its machine before the sums, so a site's totals and its top ten
// read machines only, and a machine's card counts the stops of its parts.

/** A stop as the figures read it (a `downtime_event`). */
export interface ReliabilityStop {
  id: string;
  asset_id: string;
  started_at: number;
  /** Null while the machine is still down. */
  ended_at: number | null;
  reason: string;
  deleted: boolean;
}

/** A work order as the top problem codes read it. */
export interface ReliabilityWorkOrder {
  id: string;
  asset_id: string | null;
  type: string;
  status: string;
  /** Done's time (`closed_at`, written with `status: done`). */
  closed_at: number | null;
  problem_code_id: string | null;
  deleted: boolean;
}

/** `[from, to)` in unix ms. */
export interface ReliabilityPeriod {
  from: number;
  to: number;
}

/** The figures of one asset or of several, as `GET /api/reliability` answers them. */
export interface ReliabilityFigures {
  failures: number;
  /** Failures that have ended. */
  ended: number;
  downtime_ms: number;
  mttr_ms: number | null;
  mtbf_ms: number | null;
  /** 0…1; null when the period is empty. */
  availability: number | null;
}

/** The sums the figures come from, kept so that several assets add up. */
export interface ReliabilitySums {
  failures: number;
  ended: number;
  downtime_ms: number;
  /** Σ durations of the ended failures (whole, not cut by the period). */
  repair_ms: number;
  /** Σ lengths of the period, one per asset. */
  period_ms: number;
}

export interface AssetReliability extends ReliabilityFigures {
  asset_id: string;
}

export interface ProblemCodeCount {
  /** Null = "No code". */
  code_id: string | null;
  count: number;
}

export interface ReliabilityReport {
  figures: ReliabilityFigures;
  /** Assets with breakdown time or failures in the period, the most breakdown time first. */
  assets: AssetReliability[];
  /** Assets the totals sum over. */
  asset_count: number;
  top_problem_codes: ProblemCodeCount[];
  /**
   * The stops without a reason (contracts §144) that start in the period cut at now, and the time
   * they cover (an open one runs to `min(now, to)`). They are in no other figure.
   */
  unspecified: UnspecifiedStops;
}

/** What the figures leave out for lack of a reason (contracts §144). */
export interface UnspecifiedStops {
  stops: number;
  downtime_ms: number;
}

export const BREAKDOWN = "breakdown";
export const PLANNED = "planned";
export const UNSPECIFIED = "unspecified";

/**
 * The reason a stop counts under in the figures (contracts §86.2 — the one place): a stop that
 * names a configurable downtime reason marked `planned` reads as the built-in `planned`, anything
 * else as its own `reason` (a def without `planned` stays `other`). Every `ReliabilityStop` is built
 * through it (the web's `stopsOf`, the server's `stopOf`), so whatever §55 does with `planned`
 * applies to such a def. Today only `breakdown` is a failure, so neither moves a figure.
 */
export function reliabilityReason(
  reason: string,
  def: { planned?: unknown } | null | undefined,
): string {
  return reason === "other" && def?.planned === true ? PLANNED : reason;
}
/** How many assets the per-asset list keeps (the ten with the most breakdown time). */
export const RELIABILITY_TOP_ASSETS = 10;
/** Downtime within this much counts as the same when the device checks against the server. */
export const SAME_DOWNTIME_MS = 60_000;
/** A stop's time differs from what the server saw when they are further apart than this. */
export const TIME_CONFLICT_MS = 15 * 60_000;

/** The period cut at now: `[from, min(to, now))`, never reversed. */
export function cutPeriod(period: ReliabilityPeriod, now: number): ReliabilityPeriod {
  const to = Math.min(period.to, now);
  return { from: period.from, to: Math.max(period.from, to) };
}

/**
 * Whether a stop counts in the period cut at now: it starts in it or overlaps it (open ones run to
 * the end of the period). The one rule of the server's open-stop list and of the Case PDF (contracts §155.2).
 */
export function stopCounts(stop: ReliabilityStop, period: ReliabilityPeriod, now: number): boolean {
  const p = cutPeriod(period, now);
  if (stop.started_at >= p.from && stop.started_at < p.to) return true;
  const end = stop.ended_at ?? p.to;
  return end > p.from && stop.started_at < p.to;
}

/** A live breakdown stop with a start (what counts as a failure). */
export function isFailure(stop: ReliabilityStop): boolean {
  return !stop.deleted && stop.reason === BREAKDOWN && Number.isFinite(stop.started_at);
}

/** A live stop nobody gave a reason, with a start (named, not counted, in the figures; contracts §144). */
export function isUnspecified(stop: ReliabilityStop): boolean {
  return !stop.deleted && stop.reason === UNSPECIFIED && Number.isFinite(stop.started_at);
}

/**
 * The part of the time `[from, to)` covered by at least one of the stops, an open one running to
 * `to` (the caller has cut `to` at now). Overlapping stops count once.
 */
export function coveredMs(stops: readonly ReliabilityStop[], from: number, to: number): number {
  if (to <= from) return 0;
  const spans: Array<[number, number]> = [];
  for (const s of stops) {
    const start = Math.max(s.started_at, from);
    const end = Math.min(s.ended_at ?? to, to);
    if (end > start) spans.push([start, end]);
  }
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let curStart = Number.NaN;
  let curEnd = Number.NaN;
  for (const [start, end] of spans) {
    if (Number.isNaN(curStart) || start > curEnd) {
      if (!Number.isNaN(curStart)) total += curEnd - curStart;
      curStart = start;
      curEnd = end;
    } else if (end > curEnd) curEnd = end;
  }
  if (!Number.isNaN(curStart)) total += curEnd - curStart;
  return total;
}

/** The sums of one asset's stops over the period cut at now (the stops of other assets are ignored). */
export function assetSums(
  stops: readonly ReliabilityStop[],
  assetId: string,
  period: ReliabilityPeriod,
  now: number,
): ReliabilitySums {
  const p = cutPeriod(period, now);
  const mine = stops.filter((s) => s.asset_id === assetId && isFailure(s));
  let failures = 0;
  let ended = 0;
  let repair = 0;
  for (const s of mine) {
    if (s.started_at < p.from || s.started_at >= p.to) continue;
    failures += 1;
    if (s.ended_at !== null && s.ended_at <= now) {
      ended += 1;
      repair += Math.max(0, s.ended_at - s.started_at);
    }
  }
  return {
    failures,
    ended,
    downtime_ms: coveredMs(mine, p.from, p.to),
    repair_ms: repair,
    period_ms: p.to - p.from,
  };
}

export function addSums(list: readonly ReliabilitySums[]): ReliabilitySums {
  const out: ReliabilitySums = {
    failures: 0,
    ended: 0,
    downtime_ms: 0,
    repair_ms: 0,
    period_ms: 0,
  };
  for (const s of list) {
    out.failures += s.failures;
    out.ended += s.ended;
    out.downtime_ms += s.downtime_ms;
    out.repair_ms += s.repair_ms;
    out.period_ms += s.period_ms;
  }
  return out;
}

/** MTBF, MTTR and availability from the sums. */
export function figuresOf(s: ReliabilitySums): ReliabilityFigures {
  const uptime = Math.max(0, s.period_ms - s.downtime_ms);
  return {
    failures: s.failures,
    ended: s.ended,
    downtime_ms: s.downtime_ms,
    mttr_ms: s.ended > 0 ? s.repair_ms / s.ended : null,
    mtbf_ms: s.failures > 0 ? uptime / s.failures : null,
    availability: s.period_ms > 0 ? uptime / s.period_ms : null,
  };
}

/**
 * Work orders done in the period (cut at now) by problem code, "No code" (null) among them: the
 * corrective ones and any other that carries a code; the most frequent first, then by code id,
 * "No code" last among equals.
 */
export function topProblemCodes(
  workOrders: readonly ReliabilityWorkOrder[],
  period: ReliabilityPeriod,
  now: number,
): ProblemCodeCount[] {
  const p = cutPeriod(period, now);
  const counts = new Map<string | null, number>();
  for (const w of workOrders) {
    if (w.deleted || (w.status !== "done" && w.status !== "closed")) continue;
    if (w.closed_at === null || w.closed_at < p.from || w.closed_at >= p.to) continue;
    if (w.type !== "corrective" && w.problem_code_id === null) continue;
    counts.set(w.problem_code_id, (counts.get(w.problem_code_id) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([code_id, count]) => ({ code_id, count }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      if (a.code_id === b.code_id) return 0;
      if (a.code_id === null) return 1;
      if (b.code_id === null) return -1;
      return a.code_id < b.code_id ? -1 : 1;
    });
}

/** An asset's place in the tree, for the totals by machine. */
export interface ReliabilityAsset {
  id: string;
  /** `machine`, `sub_assembly` or `position` (`ASSET_KINDS`); null reads as a machine. */
  kind: string | null;
  parent_id: string | null;
  deleted: boolean;
}

/**
 * The machine an asset belongs to: itself when it is a machine (or unknown), else the nearest
 * machine above it, else its topmost ancestor — a part whose machine is gone counts once, on the
 * root of what is left. A loop in the tree stops where it closes.
 */
export function machineOf(assetId: string, tree: ReadonlyMap<string, ReliabilityAsset>): string {
  let current = assetId;
  const seen = new Set<string>([current]);
  for (;;) {
    const asset = tree.get(current);
    if (!asset || (asset.kind !== "sub_assembly" && asset.kind !== "position")) return current;
    const parent = asset.parent_id;
    if (parent === null || seen.has(parent)) return current;
    seen.add(parent);
    current = parent;
  }
}

/** A scope's inputs by machine: what `reliabilityReport` sums over. */
export interface MachineScope {
  stops: ReliabilityStop[];
  workOrders: ReliabilityWorkOrder[];
  assetIds: string[];
}

/**
 * The totals by machine (the owner, 2026-09-29): every stop and work order moves to its machine
 * (`machineOf`). `assetId` null — a site: the sums run over the machines of the live assets given;
 * a machine's card: the machine with everything under it; a sub-assembly's or a position's card:
 * its own stops and work orders only. `assets` are the scope's assets, deleted ones included (a
 * stop on a part deleted since still finds its machine).
 */
export function byMachine(
  stops: readonly ReliabilityStop[],
  workOrders: readonly ReliabilityWorkOrder[],
  assets: readonly ReliabilityAsset[],
  assetId: string | null,
): MachineScope {
  const tree = new Map(assets.map((a) => [a.id, a]));
  if (assetId !== null && machineOf(assetId, tree) !== assetId) {
    return {
      stops: stops.filter((s) => s.asset_id === assetId),
      workOrders: workOrders.filter((w) => w.asset_id === assetId),
      assetIds: [assetId],
    };
  }
  const moved = stops.map((s) => ({ ...s, asset_id: machineOf(s.asset_id, tree) }));
  const movedWos = workOrders.map((w) =>
    w.asset_id === null ? w : { ...w, asset_id: machineOf(w.asset_id, tree) },
  );
  if (assetId !== null) {
    return {
      stops: moved.filter((s) => s.asset_id === assetId),
      workOrders: movedWos.filter((w) => w.asset_id === assetId),
      assetIds: [assetId],
    };
  }
  const machines = new Set<string>();
  for (const a of assets) if (!a.deleted) machines.add(machineOf(a.id, tree));
  return { stops: moved, workOrders: movedWos, assetIds: [...machines].sort() };
}

/**
 * The whole block for a scope: `assetIds` are the assets the totals sum over (one asset for the
 * asset card; a site's live assets for a report) — an asset of a counted stop that is not in the
 * list (deleted since) is added. Stops and work orders outside the assets are ignored.
 */
export function reliabilityReport(
  stops: readonly ReliabilityStop[],
  workOrders: readonly ReliabilityWorkOrder[],
  assetIds: readonly string[],
  period: ReliabilityPeriod,
  now: number,
): ReliabilityReport {
  const p = cutPeriod(period, now);
  const assets = new Set(assetIds);
  for (const s of stops) {
    if (!isFailure(s) || assets.has(s.asset_id)) continue;
    const end = s.ended_at ?? p.to;
    const counts =
      (s.started_at >= p.from && s.started_at < p.to) || (end > p.from && s.started_at < p.to);
    if (counts) assets.add(s.asset_id);
  }
  const byAsset = new Map<string, ReliabilityStop[]>();
  for (const s of stops) {
    if (!assets.has(s.asset_id)) continue;
    const list = byAsset.get(s.asset_id) ?? [];
    list.push(s);
    byAsset.set(s.asset_id, list);
  }
  const sums: ReliabilitySums[] = [];
  const perAsset: AssetReliability[] = [];
  const unspecified: UnspecifiedStops = { stops: 0, downtime_ms: 0 };
  for (const assetId of [...assets].sort()) {
    const s = assetSums(byAsset.get(assetId) ?? [], assetId, period, now);
    sums.push(s);
    const unnamed = (byAsset.get(assetId) ?? []).filter(
      (u) => isUnspecified(u) && u.started_at >= p.from && u.started_at < p.to,
    );
    unspecified.stops += unnamed.length;
    unspecified.downtime_ms += coveredMs(unnamed, p.from, p.to);
    if (s.failures > 0 || s.downtime_ms > 0) perAsset.push({ asset_id: assetId, ...figuresOf(s) });
  }
  perAsset.sort(
    (a, b) =>
      b.downtime_ms - a.downtime_ms ||
      b.failures - a.failures ||
      (a.asset_id < b.asset_id ? -1 : a.asset_id > b.asset_id ? 1 : 0),
  );
  return {
    figures: figuresOf(addSums(sums)),
    assets: perAsset.slice(0, RELIABILITY_TOP_ASSETS),
    asset_count: assets.size,
    top_problem_codes: topProblemCodes(
      workOrders.filter((w) => w.asset_id !== null && assets.has(w.asset_id)),
      period,
      now,
    ),
    unspecified,
  };
}

/**
 * Whether the device's figures and the server's say the same (contracts §55): the same failures
 * and ended failures, downtime within one minute.
 */
export function sameFigures(a: ReliabilityFigures, b: ReliabilityFigures): boolean {
  return (
    a.failures === b.failures &&
    a.ended === b.ended &&
    Math.abs(a.downtime_ms - b.downtime_ms) <= SAME_DOWNTIME_MS
  );
}

// ----- the server's seen times (contracts §55) -----

export type StopTimeField = "started_at" | "ended_at";

/** What the server saw of a stop, and the managers' choices (`downtime_seen`). */
export interface SeenTimes {
  started_seen_at: number | null;
  ended_seen_at: number | null;
  resolved: Partial<
    Record<StopTimeField, { use: "device" | "server"; value: number; by?: string; at?: number }>
  > | null;
}

export interface StopTimeConflict {
  field: StopTimeField;
  device_at: number;
  server_at: number;
}

/**
 * The fields of a stop whose time differs from what the server saw (contracts §55): the server
 * was counting the stop — always for the start; for the end, it saw the start before the device's
 * end — the two are more than 15 minutes apart, and no manager resolved that very time (a later
 * edit to another time is a difference again). The device's time stays in the record and in
 * every figure.
 */
export function stopTimeConflicts(
  stop: Pick<ReliabilityStop, "started_at" | "ended_at" | "deleted">,
  seen: SeenTimes | null,
): StopTimeConflict[] {
  if (!seen || stop.deleted) return [];
  const out: StopTimeConflict[] = [];
  const resolved = (field: StopTimeField, value: number): boolean =>
    seen.resolved?.[field]?.value === value;
  if (
    seen.started_seen_at !== null &&
    Math.abs(stop.started_at - seen.started_seen_at) > TIME_CONFLICT_MS &&
    !resolved("started_at", stop.started_at)
  ) {
    out.push({ field: "started_at", device_at: stop.started_at, server_at: seen.started_seen_at });
  }
  if (
    stop.ended_at !== null &&
    seen.ended_seen_at !== null &&
    seen.started_seen_at !== null &&
    seen.started_seen_at < stop.ended_at &&
    Math.abs(stop.ended_at - seen.ended_seen_at) > TIME_CONFLICT_MS &&
    !resolved("ended_at", stop.ended_at)
  ) {
    out.push({ field: "ended_at", device_at: stop.ended_at, server_at: seen.ended_seen_at });
  }
  return out;
}
