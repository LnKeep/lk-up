// Contracts §89: what `require_scan` asks for, how a moment stands and the export's one word.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  assetConfirmed,
  momentMark,
  requireScanOf,
  type ScanFact,
  scanCsv,
  scanFactOf,
  scanNeeds,
  scanVerdict,
} from "../src/scan.ts";
import { REQUIRE_SCAN, WO_STATUSES } from "../src/tables/work.ts";

const WO = "01J000000000000000000000WO";
const A = "01J0000000000000000000000A";
const B = "01J0000000000000000000000B";

const fact = (over: Partial<ScanFact> = {}): ScanFact => ({
  work_order_id: WO,
  asset_id: A,
  moment: "start",
  manual: false,
  live: true,
  ...over,
});

describe("scan confirmation verdict (contracts §89)", () => {
  it("require_scan: start, close, both, none; anything else is none", () => {
    expect(scanNeeds("start")).toEqual({ start: true, close: false });
    expect(scanNeeds("close")).toEqual({ start: false, close: true });
    expect(scanNeeds("both")).toEqual({ start: true, close: true });
    expect(scanNeeds("none")).toEqual({ start: false, close: false });
    expect(scanNeeds(undefined)).toEqual({ start: false, close: false });
    expect(requireScanOf("always")).toBe("none");
  });

  it("a scan beats a confirmation by hand; retracted rows and other moments do not count", () => {
    expect(momentMark([], "start")).toBe("missing");
    expect(momentMark([fact({ manual: true })], "start")).toBe("manual");
    expect(momentMark([fact({ manual: true }), fact()], "start")).toBe("scan");
    expect(momentMark([fact({ live: false })], "start")).toBe("missing");
    expect(momentMark([fact({ moment: "close" })], "start")).toBe("missing");
    expect(assetConfirmed([fact({ asset_id: B, moment: "item" })], B)).toBe(true);
    expect(assetConfirmed([fact({ asset_id: B, live: false })], B)).toBe(false);
  });

  it("a moment counts once reached: start after open, close when done or closed; no asset, nothing", () => {
    const wo = { require_scan: "both", asset_id: A };
    expect(scanVerdict({ ...wo, status: "open" }, [])).toEqual({ start: null, close: null });
    expect(scanVerdict({ ...wo, status: "in_progress" }, [])).toEqual({
      start: "missing",
      close: null,
    });
    expect(scanVerdict({ ...wo, status: "done" }, [fact()])).toEqual({
      start: "scan",
      close: "missing",
    });
    expect(scanVerdict({ ...wo, status: "done", asset_id: null }, [])).toEqual({
      start: null,
      close: null,
    });
    expect(
      scanCsv(scanVerdict({ ...wo, status: "closed" }, [fact(), fact({ moment: "close" })])),
    ).toBe("yes");
    expect(
      scanCsv(
        scanVerdict({ ...wo, status: "closed" }, [fact(), fact({ moment: "close", manual: true })]),
      ),
    ).toBe("manual");
    expect(scanCsv(scanVerdict({ ...wo, status: "closed" }, [fact()]))).toBe("no");
    expect(scanCsv(scanVerdict({ ...wo, status: "open" }, []))).toBe("");
    expect(scanCsv(scanVerdict({ ...wo, require_scan: "none", status: "done" }, []))).toBe("");
  });

  it("property: the export word against a slow oracle over random facts and statuses", () => {
    const arbFact = fc.record({
      work_order_id: fc.constant(WO),
      asset_id: fc.constantFrom(A, B),
      moment: fc.constantFrom("start" as const, "close" as const, "item" as const),
      manual: fc.boolean(),
      live: fc.boolean(),
    });
    fc.assert(
      fc.property(
        fc.constantFrom(...REQUIRE_SCAN),
        fc.constantFrom(...WO_STATUSES),
        fc.option(fc.constant(A), { nil: null }),
        fc.array(arbFact, { maxLength: 6 }),
        (require_scan, status, asset_id, facts) => {
          const word = scanCsv(scanVerdict({ require_scan, status, asset_id }, facts));
          // the oracle: list the moments due, then look each one up the long way
          const due: Array<"start" | "close"> = [];
          if (asset_id !== null) {
            if ((require_scan === "start" || require_scan === "both") && status !== "open")
              due.push("start");
            if (
              (require_scan === "close" || require_scan === "both") &&
              (status === "done" || status === "closed")
            )
              due.push("close");
          }
          if (due.length === 0) return word === "";
          const marks = due.map((m) => {
            const live = facts.filter((f) => f.live && f.moment === m);
            if (live.some((f) => !f.manual)) return "scan";
            return live.length > 0 ? "manual" : "missing";
          });
          if (marks.includes("missing")) return word === "no";
          return word === (marks.includes("manual") ? "manual" : "yes");
        },
      ),
      { numRuns: 500 },
    );
  });

  it("a row of the projection (manual as 0/1) or the replica reads as a fact", () => {
    expect(
      scanFactOf({ work_order_id: WO, asset_id: A, moment: "close", manual: 1 }, true),
    ).toEqual(fact({ moment: "close", manual: true }));
    expect(scanFactOf({ work_order_id: WO, asset_id: A, moment: "later" }, true)).toBeNull();
  });
});
