// Contracts §89: the label a scan accepts, the appends, and when Start, Done or a round asset's
// answers wait for a scan. Property: the label of another asset never confirms.

import { ulid } from "@lkup/schema";
import type { EntityState } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { formatAssetQr } from "./asset-qr.ts";
import {
  answerGate,
  closeNeedsScan,
  doneWithoutScan,
  labelConfirms,
  scanFactsOf,
  scanMoments,
  scanPayload,
  startNeedsScan,
} from "./scan-confirm.ts";

const INSTANCE = "inst-1";
const MAIN = ulid(1_700_000_000_000);
const LISTED = ulid(1_700_000_000_001);
const OTHER = ulid(1_700_000_000_002);
const WO = ulid(1_700_000_000_003);

function row(fields: Record<string, unknown>, retracted_by: string | null = null): EntityState {
  return {
    cls: "row",
    entity: "scan_confirmation",
    entity_id: ulid(),
    op_id: ulid(),
    hlc: "0",
    actor_id: "p",
    fields: { work_order_id: WO, asset_id: MAIN, moment: "start", ...fields },
    retracted_by,
  };
}

const arbUlid = fc.integer({ min: 1_600_000_000_000, max: 1_900_000_000_000 }).map((t) => ulid(t));

describe("which label confirms (contracts §89.1)", () => {
  it("the asset's own QR, with or without this server's id; never a typed code, another server's label or another asset", () => {
    expect(labelConfirms(formatAssetQr(MAIN, INSTANCE), [MAIN], INSTANCE)).toEqual({
      ok: true,
      assetId: MAIN,
    });
    expect(labelConfirms(`https://qr.linekeeper.net/a/${MAIN}`, [MAIN], INSTANCE).ok).toBe(true);
    expect(labelConfirms(MAIN, [MAIN], INSTANCE).ok).toBe(true);
    expect(labelConfirms("A-0042", [MAIN], INSTANCE)).toEqual({ ok: false, why: "not_label" });
    expect(labelConfirms("lkup://connect?x=1", [MAIN], INSTANCE)).toEqual({
      ok: false,
      why: "not_label",
    });
    expect(labelConfirms(formatAssetQr(MAIN, "inst-2"), [MAIN], INSTANCE)).toEqual({
      ok: false,
      why: "other_instance",
    });
    expect(labelConfirms(formatAssetQr(OTHER, INSTANCE), [MAIN, LISTED], INSTANCE)).toEqual({
      ok: false,
      why: "other_asset",
    });
    // a round's close accepts any of its assets
    expect(labelConfirms(formatAssetQr(LISTED, INSTANCE), [MAIN, LISTED], INSTANCE).ok).toBe(true);
  });

  it("property: the label of an asset outside the accepted list never confirms, whatever its form", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(arbUlid, { minLength: 1, maxLength: 4 }),
        arbUlid,
        fc.constantFrom("url", "bare", "lower", "no-instance", "http"),
        fc.option(fc.constantFrom(INSTANCE, "inst-2"), { nil: null }),
        (accepted, other, form, instance) => {
          fc.pre(!accepted.includes(other));
          const text =
            form === "url"
              ? formatAssetQr(other, INSTANCE)
              : form === "bare"
                ? other
                : form === "lower"
                  ? formatAssetQr(other, INSTANCE).toLowerCase()
                  : form === "http"
                    ? `http://QR.linekeeper.net/a/${other}?s=${INSTANCE}`
                    : `https://qr.linekeeper.net/a/${other}`;
          const check = labelConfirms(text, accepted, instance);
          const own = labelConfirms(
            formatAssetQr(accepted[0] as string, INSTANCE),
            accepted,
            INSTANCE,
          );
          return !check.ok && own.ok;
        },
      ),
      { numRuns: 500 },
    );
  });

  it("property: any text confirms only an accepted asset", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (text) => {
        const check = labelConfirms(text, [MAIN], null);
        return !check.ok || check.assetId === MAIN;
      }),
      { numRuns: 500 },
    );
  });
});

describe("the gates (contracts §89.1)", () => {
  const wo = (require_scan: string, status = "open", asset_id: string | null = MAIN) => ({
    require_scan,
    status,
    asset_id,
  });

  it("Start waits for a start scan, Done for a close scan; a confirmation by hand opens either", () => {
    expect(startNeedsScan(wo("start"), [])).toBe(true);
    expect(startNeedsScan(wo("close"), [])).toBe(false);
    expect(startNeedsScan(wo("both"), scanFactsOf([row({})], WO))).toBe(false);
    expect(startNeedsScan(wo("both", "open", null), [])).toBe(false);
    expect(closeNeedsScan(wo("both", "in_progress"), scanFactsOf([row({})], WO))).toBe(true);
    const byHand = scanFactsOf([row({ moment: "close", manual: true, reason: "Torn" })], WO);
    expect(closeNeedsScan(wo("both", "in_progress"), byHand)).toBe(false);
    // a struck scan counts for nothing; the retract row itself is not a fact
    const struck = row({}, "R");
    expect(scanFactsOf([struck, row({ retracts: struck.entity_id })], WO)).toEqual([
      { work_order_id: WO, asset_id: MAIN, moment: "start", manual: false, live: false },
    ]);
    expect(startNeedsScan(wo("start"), scanFactsOf([struck], WO))).toBe(true);
  });

  it("answers: the start scan first on an open work order, then each listed asset's own", () => {
    expect(answerGate(wo("both"), [], null)).toEqual({ moment: "start", assetId: MAIN });
    expect(answerGate(wo("both"), [], LISTED)).toEqual({ moment: "start", assetId: MAIN });
    const started = scanFactsOf([row({})], WO);
    expect(answerGate(wo("both", "in_progress"), started, null)).toBeNull();
    expect(answerGate(wo("both", "in_progress"), started, LISTED)).toEqual({
      moment: "item",
      assetId: LISTED,
    });
    const item = scanFactsOf([row({}), row({ asset_id: LISTED, moment: "item" })], WO);
    expect(answerGate(wo("both", "in_progress"), item, LISTED)).toBeNull();
    // close only: answers are free, items too
    expect(answerGate(wo("close"), [], LISTED)).toBeNull();
    // started without a scan (an old phone): the main asset's answers are free, the fact shows
    expect(answerGate(wo("start", "in_progress"), [], null)).toBeNull();
  });

  it("the list's «Without scan» chip: done or closed while the close scan it asked for is missing (contracts §96.4)", () => {
    const close = scanFactsOf([row({ moment: "close" })], WO);
    const byHand = scanFactsOf([row({ moment: "close", manual: true, reason: "Torn" })], WO);
    expect(doneWithoutScan(wo("close", "done"), [])).toBe(true);
    expect(doneWithoutScan(wo("both", "closed"), scanFactsOf([row({})], WO))).toBe(true);
    expect(doneWithoutScan(wo("close", "done"), close)).toBe(false);
    expect(doneWithoutScan(wo("close", "done"), byHand)).toBe(false);
    // not done yet, nothing asked at close, or no asset: no chip
    expect(doneWithoutScan(wo("close", "in_progress"), [])).toBe(false);
    expect(doneWithoutScan(wo("start", "done"), [])).toBe(false);
    expect(doneWithoutScan(wo("none", "done"), [])).toBe(false);
    expect(doneWithoutScan(wo("both", "done", null), [])).toBe(false);
  });

  it("property: the chip shows exactly when the card says «Done without scan»", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("none", "start", "close", "both", "bogus"),
        fc.constantFrom("open", "in_progress", "on_hold", "done", "closed"),
        fc.boolean(),
        fc.array(
          fc.record({
            moment: fc.constantFrom("start", "close", "item"),
            manual: fc.boolean(),
            struck: fc.boolean(),
          }),
          { maxLength: 4 },
        ),
        (scan, status, hasAsset, made) => {
          const facts = scanFactsOf(
            made.map((m) =>
              row(
                { moment: m.moment, manual: m.manual, ...(m.manual ? { reason: "x" } : {}) },
                m.struck ? "R" : null,
              ),
            ),
            WO,
          );
          const subject = wo(scan, status, hasAsset ? MAIN : null);
          const card = scanMoments(subject, facts).some(
            (m) => m.moment === "close" && m.state === "missing",
          );
          return doneWithoutScan(subject, facts) === card;
        },
      ),
      { numRuns: 300 },
    );
  });

  it("the card's moments: waiting, then scanned, by hand or missing", () => {
    expect(scanMoments(wo("none"), [])).toEqual([]);
    expect(scanMoments(wo("both"), [])).toEqual([
      { moment: "start", state: "waiting" },
      { moment: "close", state: "waiting" },
    ]);
    const facts = scanFactsOf([row({}), row({ moment: "close", manual: true, reason: "x" })], WO);
    expect(scanMoments(wo("both", "done"), facts)).toEqual([
      { moment: "start", state: "scan" },
      { moment: "close", state: "manual" },
    ]);
    expect(scanMoments(wo("close", "done"), [])).toEqual([{ moment: "close", state: "missing" }]);
    expect(scanMoments(wo("start", "in_progress"), [])).toEqual([
      { moment: "start", state: "missing" },
    ]);
  });

  it("the appends: a scan carries no reason, a confirmation by hand its trimmed reason", () => {
    const subject = { id: WO, site_id: "S1" };
    expect(scanPayload(subject, MAIN, "start")).toEqual({
      site_id: "S1",
      work_order_id: WO,
      asset_id: MAIN,
      moment: "start",
    });
    expect(scanPayload(subject, MAIN, "close", "  Label torn off ")).toMatchObject({
      manual: true,
      reason: "Label torn off",
    });
  });
});
