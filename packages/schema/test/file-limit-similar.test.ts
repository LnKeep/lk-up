// Contracts §74: the organization's file limit (`maxFileMb` / `maxFileBytes`) and the estimate
// from similar work orders (`similarSamples` / `similarEstimate`): one unit test per tier and the
// properties — the average lies between the min and the max of the chosen samples, and the tiers
// are tried in order.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FILE_MB_BYTES,
  MAX_FILE_BYTES_CAP,
  MAX_FILE_MB_CAP,
  MAX_FILE_MB_DEFAULT,
  maxFileBytes,
  maxFileMb,
} from "../src/tables/core.ts";
import {
  SIMILAR_MAX_SAMPLES,
  SIMILAR_MIN_SAMPLES,
  SIMILAR_TIERS,
  type SimilarCandidate,
  type SimilarTarget,
  similarBy,
  similarEstimate,
  similarSamples,
} from "../src/timer.ts";

describe("maxFileMb / maxFileBytes (contracts §74.1)", () => {
  it("is 25 MB without a setting", () => {
    expect(maxFileMb(null)).toBe(MAX_FILE_MB_DEFAULT);
    expect(maxFileMb(undefined)).toBe(25);
    expect(maxFileMb({})).toBe(25);
    expect(maxFileMb({ logo_sha: "a".repeat(64) })).toBe(25);
    expect(maxFileBytes({})).toBe(25 * 1024 * 1024);
  });

  it("reads the setting, clamped to 1…200; anything but an integer is the default", () => {
    expect(maxFileMb({ max_file_mb: 1 })).toBe(1);
    expect(maxFileMb({ max_file_mb: 100 })).toBe(100);
    expect(maxFileMb({ max_file_mb: 200 })).toBe(200);
    expect(maxFileMb({ max_file_mb: 500 })).toBe(MAX_FILE_MB_CAP);
    expect(maxFileMb({ max_file_mb: 0 })).toBe(1);
    expect(maxFileMb({ max_file_mb: -3 })).toBe(1);
    expect(maxFileMb({ max_file_mb: 2.5 })).toBe(25);
    expect(maxFileMb({ max_file_mb: "50" })).toBe(25);
    expect(maxFileMb({ max_file_mb: Number.NaN })).toBe(25);
    expect(maxFileBytes({ max_file_mb: 1 })).toBe(FILE_MB_BYTES);
    expect(maxFileBytes({ max_file_mb: 9999 })).toBe(MAX_FILE_BYTES_CAP);
  });

  it("never leaves 1 MB…200 MB (property)", () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        const bytes = maxFileBytes({ max_file_mb: value });
        return bytes >= FILE_MB_BYTES && bytes <= MAX_FILE_BYTES_CAP;
      }),
    );
  });
});

// ----- the estimate from similar work orders (contracts §74.3) -----

const TARGET: SimilarTarget = {
  id: "wo-target",
  source_pm_id: "pm-1",
  procedure_id: "proc-1",
  asset_id: "asset-1",
  asset_category_id: "cat-1",
  type: "corrective",
};

let seq = 0;
function done(minutes: number, over: Partial<SimilarCandidate> = {}): SimilarCandidate {
  seq += 1;
  return {
    id: `wo-${String(seq).padStart(4, "0")}`,
    closed_at: seq * 1000,
    minutes,
    source_pm_id: null,
    procedure_id: null,
    asset_id: null,
    asset_category_id: null,
    type: null,
    ...over,
  };
}

/** Three (or `n`) done work orders sharing `over`. */
function some(over: Partial<SimilarCandidate>, minutes: number[] = [60, 90, 120]) {
  return minutes.map((m) => done(m, over));
}

describe("similarSamples: one tier at a time (contracts §74.3)", () => {
  it("(1) the same PM schedule", () => {
    const found = similarEstimate(TARGET, some({ source_pm_id: "pm-1" }));
    expect(found).toEqual({ minutes: 90, runs: 3, tier: "schedule" });
  });

  it("(2) the same procedure and the same asset", () => {
    const rows = [
      ...some({ procedure_id: "proc-1", asset_id: "asset-1" }),
      done(10, { source_pm_id: "pm-1" }), // two of the schedule: not enough for tier 1
      done(10, { source_pm_id: "pm-1" }),
    ];
    expect(similarEstimate(TARGET, rows)?.tier).toBe("procedure_asset");
    // The two schedule runs also share neither the procedure nor the asset: not in tier 2.
    expect(similarEstimate(TARGET, rows)).toMatchObject({ minutes: 90, runs: 3 });
  });

  it("(3) the same procedure (another asset)", () => {
    const rows = some({ procedure_id: "proc-1", asset_id: "asset-9" }, [30, 40, 50, 60]);
    expect(similarEstimate(TARGET, rows)).toEqual({ minutes: 45, runs: 4, tier: "procedure" });
  });

  it("(4) the same asset and the same type", () => {
    const rows = [
      ...some({ asset_id: "asset-1", type: "corrective" }),
      ...some({ asset_id: "asset-1", type: "preventive" }, [999, 999, 999]),
    ];
    expect(similarEstimate(TARGET, rows)).toEqual({ minutes: 90, runs: 3, tier: "asset_type" });
  });

  it("(5) the same asset category and the same type", () => {
    const rows = [
      ...some({ asset_id: "asset-2", asset_category_id: "cat-1", type: "corrective" }),
      ...some({ asset_id: "asset-3", asset_category_id: "cat-2", type: "corrective" }, [5, 5, 5]),
    ];
    expect(similarEstimate(TARGET, rows)).toEqual({ minutes: 90, runs: 3, tier: "category_type" });
  });

  it("nothing below three in every tier; unknown fields never match", () => {
    expect(similarEstimate(TARGET, [])).toBeNull();
    expect(similarEstimate(TARGET, some({ source_pm_id: "pm-1" }, [60, 90]))).toBeNull();
    const blank: SimilarTarget = {
      source_pm_id: null,
      procedure_id: null,
      asset_id: null,
      asset_category_id: null,
      type: "corrective",
    };
    expect(similarEstimate(blank, some({ type: "corrective" }))).toBeNull();
    expect(similarEstimate(blank, some({}))).toBeNull();
  });

  it("leaves out the work order itself and those without labour", () => {
    const rows = [
      done(60, { source_pm_id: "pm-1" }),
      done(90, { source_pm_id: "pm-1" }),
      done(0, { source_pm_id: "pm-1" }),
      done(500, { source_pm_id: "pm-1", id: "wo-target" }),
    ];
    expect(similarEstimate(TARGET, rows)).toBeNull();
    expect(similarEstimate({ ...TARGET, id: null }, rows)).toMatchObject({ runs: 3 });
  });

  it("takes at most ten, newest first", () => {
    const rows = [
      ...some({ source_pm_id: "pm-1" }, [1000, 1000]), // the two oldest: left out
      ...some(
        { source_pm_id: "pm-1" },
        Array.from({ length: 10 }, () => 60),
      ),
    ];
    const found = similarSamples(TARGET, rows);
    expect(found?.samples).toHaveLength(SIMILAR_MAX_SAMPLES);
    expect(found?.samples.every((s) => s.minutes === 60)).toBe(true);
    expect(similarEstimate(TARGET, rows)).toEqual({ minutes: 60, runs: 10, tier: "schedule" });
  });
});

// ----- properties -----

const pick = <T>(values: readonly T[]) => fc.constantFrom(...values);
const field = (prefix: string) => fc.option(pick([`${prefix}-1`, `${prefix}-2`]), { nil: null });

const candidateArb = fc.record({
  id: fc.uuid(),
  closed_at: fc.integer({ min: 0, max: 1_000_000 }),
  minutes: fc.integer({ min: -5, max: 2000 }),
  source_pm_id: field("pm"),
  procedure_id: field("proc"),
  asset_id: field("asset"),
  asset_category_id: field("cat"),
  type: fc.option(pick(["corrective", "preventive"]), { nil: null }),
});
const rowsArb = fc.uniqueArray(candidateArb, { maxLength: 40, selector: (c) => c.id });
const targetArb = fc.record({
  id: fc.option(fc.uuid(), { nil: null }),
  source_pm_id: field("pm"),
  procedure_id: field("proc"),
  asset_id: field("asset"),
  asset_category_id: field("cat"),
  type: fc.option(pick(["corrective", "preventive"]), { nil: null }),
});

describe("similarEstimate properties (contracts §74.3)", () => {
  it("the average lies between the min and the max of the chosen samples", () => {
    fc.assert(
      fc.property(targetArb, rowsArb, (target, rows) => {
        const found = similarSamples(target, rows);
        const est = similarEstimate(target, rows);
        if (!found) return est === null;
        const minutes = found.samples.map((s) => s.minutes);
        return (
          est !== null &&
          est.tier === found.tier &&
          est.runs === found.samples.length &&
          est.minutes >= Math.min(...minutes) &&
          est.minutes <= Math.max(...minutes)
        );
      }),
    );
  });

  it("the tiers are tried in order: every earlier tier has fewer than three", () => {
    fc.assert(
      fc.property(targetArb, rowsArb, (target, rows) => {
        const found = similarSamples(target, rows);
        const usable = rows.filter(
          (c) => c.minutes > 0 && (target.id == null || c.id !== target.id),
        );
        const counts = SIMILAR_TIERS.map(
          (tier) => usable.filter((c) => similarBy(tier, target, c)).length,
        );
        const first = counts.findIndex((n) => n >= SIMILAR_MIN_SAMPLES);
        if (first === -1) return found === null;
        return (
          found !== null &&
          found.tier === SIMILAR_TIERS[first] &&
          found.samples.length === Math.min(counts[first] ?? 0, SIMILAR_MAX_SAMPLES) &&
          found.samples.every((s) => similarBy(found.tier, target, s) && s.minutes > 0)
        );
      }),
    );
  });

  it("the chosen samples are the newest of their tier", () => {
    fc.assert(
      fc.property(targetArb, rowsArb, (target, rows) => {
        const found = similarSamples(target, rows);
        if (!found) return true;
        const oldestTaken = Math.min(...found.samples.map((s) => s.closed_at));
        const taken = new Set(found.samples.map((s) => s.id));
        const left = rows.filter(
          (c) =>
            c.minutes > 0 &&
            (target.id == null || c.id !== target.id) &&
            similarBy(found.tier, target, c) &&
            !taken.has(c.id),
        );
        return left.every((c) => c.closed_at <= oldestTaken);
      }),
    );
  });
});
