// The device's check against the server's figures (contracts §55): equal within a minute of
// downtime; otherwise the reasons the device knows — its changes not sent yet, an open stop the
// server counted that this device has ended, stops whose times differ — and the asset card's
// stable period.

import type { ReliabilityFigures } from "@lkup/schema";
import { describe, expect, it } from "vitest";
import type { DowntimeEvent } from "./downtime.ts";
import {
  assetWindow,
  checkAgainst,
  deviceReliability,
  type ServerReliability,
  stopsOf,
} from "./reliability.ts";

const H = 3_600_000;
const FIGURES: ReliabilityFigures = {
  failures: 2,
  ended: 1,
  downtime_ms: 3 * H,
  mttr_ms: H,
  mtbf_ms: 100 * H,
  availability: 0.97,
};

function server(fields: Partial<ServerReliability> = {}): ServerReliability {
  return {
    computed_at: 1_000,
    figures: FIGURES,
    assets: [],
    asset_count: 1,
    top_problem_codes: [],
    unspecified: { stops: 0, downtime_ms: 0 },
    time_conflicts: [],
    open_stops: [],
    ...fields,
  };
}

function event(id: string, ended_at: number | null): DowntimeEvent {
  return {
    id,
    site_id: "S",
    asset_id: "A",
    started_at: 0,
    ended_at,
    reason: "breakdown",
    reason_def_id: null,
    note: null,
    request_id: null,
    work_order_id: null,
    reported_by: null,
    source: null,
    deleted: false,
  };
}

describe("checkAgainst (contracts §55)", () => {
  it("is equal with the same failures and ended failures and downtime within a minute", () => {
    expect(checkAgainst(FIGURES, server(), 3, [])).toEqual({ kind: "equal", at: 1_000 });
    const near = server({ figures: { ...FIGURES, downtime_ms: 3 * H - 60_000 } });
    expect(checkAgainst(FIGURES, near, 0, []).kind).toBe("equal");
  });

  it("a stop without a reason is no failure and does not make the figures differ (contracts §144)", () => {
    // the device and the server both name them in `unspecified`, which `sameFigures` ignores
    const body = server({ unspecified: { stops: 3, downtime_ms: 9 * H } });
    expect(checkAgainst(FIGURES, body, 0, [])).toEqual({ kind: "equal", at: 1_000 });
  });

  it("lists the reasons it knows when they differ", () => {
    const body = server({
      figures: { ...FIGURES, ended: 0, downtime_ms: 5 * H },
      open_stops: [
        { event_id: "e1", asset_id: "A", started_at: 0 },
        { event_id: "e2", asset_id: "A", started_at: 0 },
      ],
      time_conflicts: [
        { event_id: "e1", asset_id: "A", field: "started_at", device_at: 0, server_at: 1 },
        { event_id: "e1", asset_id: "A", field: "ended_at", device_at: 0, server_at: 1 },
        { event_id: "e3", asset_id: "A", field: "started_at", device_at: 0, server_at: 1 },
      ],
    });
    expect(checkAgainst(FIGURES, body, 2, [event("e1", 500), event("e2", null)])).toEqual({
      kind: "different",
      at: 1_000,
      reasons: { pending: 2, open_to: 1_000, conflicts: 2 },
    });
    // The server's open stops are open here too: not a reason.
    expect(checkAgainst(FIGURES, body, 0, [event("e1", null)])).toMatchObject({
      reasons: { pending: 0, open_to: null },
    });
  });

  it("asks for the last 90 days from midnight to tomorrow's midnight, stable through the day", () => {
    const morning = new Date(2026, 8, 29, 8, 30).getTime();
    const evening = new Date(2026, 8, 29, 22, 10).getTime();
    expect(assetWindow(morning)).toEqual(assetWindow(evening));
    const w = assetWindow(morning);
    expect(new Date(w.to).getDate()).toBe(30);
    expect(Math.round((w.to - w.from) / (24 * H))).toBe(91);
  });
});

describe("the device's report names the stops without a reason (contracts §144)", () => {
  it("counts them in `unspecified` only, whatever else is in the replica", () => {
    const stop = (id: string, reason: DowntimeEvent["reason"], ended: number | null) => ({
      ...event(id, ended),
      reason,
      started_at: 1 * H,
    });
    const events = [
      stop("b", "breakdown", 2 * H),
      stop("u1", "unspecified", 4 * H),
      stop("u2", "unspecified", null),
      stop("p", "planned", 3 * H),
      { ...stop("d", "unspecified", 3 * H), deleted: true },
    ];
    const period = { from: 0, to: 10 * H };
    const report = deviceReliability(
      events,
      [],
      [],
      { siteId: null, assetId: null },
      period,
      6 * H,
    );
    expect(report.figures.failures).toBe(1);
    expect(report.figures.downtime_ms).toBe(H);
    // the open one runs to now (6 h) and covers the ended one of the same asset: counted once
    expect(report.unspecified).toEqual({ stops: 2, downtime_ms: 5 * H });
    expect(stopsOf(events).map((s) => s.reason)).toEqual([
      "breakdown",
      "unspecified",
      "unspecified",
      "planned",
      "unspecified",
    ]);
  });
});
