// The words of a past hold, read from its transition row (contracts §112.4): the plant's own
// reason through `reason_def_id` — still after the work order has left the hold — and the built-in
// reason's words for everything else.

import type { HoldReason } from "@lkup/schema";
import { describe, expect, it } from "vitest";
import { type HoldReasonDefRow, holdReasonDefsOf, transitionHoldText } from "./hold-reasons.ts";

const BUILT_IN: Record<HoldReason, string> = {
  waiting_parts: "Waiting for parts",
  waiting_vendor: "Waiting for a vendor",
  waiting_approval: "Waiting for approval",
  waiting_access: "Waiting for access",
  other: "Other",
};
const removed = (label: string) => `${label} (removed)`;

function defs(rows: ReadonlyArray<Partial<HoldReasonDefRow> & { id: string; label: string }>) {
  return holdReasonDefsOf(
    rows.map((r) => ({
      cls: "editable" as const,
      entity: "hold_reason_def",
      entity_id: r.id,
      fields: { label: r.label, site_id: r.site_id ?? null, deleted_at: r.deleted ? 5 : null },
      _clocks: {},
    })),
  );
}

const hold = (extra: Record<string, unknown>) => ({
  work_order_id: "WO1",
  from_status: "in_progress",
  to_status: "on_hold",
  reason: "other",
  ...extra,
});

describe("transitionHoldText (contracts §112.4)", () => {
  const known = defs([
    { id: "D1", label: "Crane" },
    { id: "D2", label: "Old way", deleted: true },
    { id: "D3", label: "" },
  ]);

  it("names the plant's own reason through the row", () => {
    expect(transitionHoldText(hold({ reason_def_id: "D1" }), known, BUILT_IN, removed)).toBe(
      "Crane",
    );
  });

  it("marks a reason that was removed since, keeping its name", () => {
    expect(transitionHoldText(hold({ reason_def_id: "D2" }), known, BUILT_IN, removed)).toBe(
      "Old way (removed)",
    );
  });

  it("says Other for a row of before the migration, a def this device does not hold, or one without a label", () => {
    expect(transitionHoldText(hold({}), known, BUILT_IN, removed)).toBe("Other");
    expect(transitionHoldText(hold({ reason_def_id: null }), known, BUILT_IN, removed)).toBe(
      "Other",
    );
    expect(transitionHoldText(hold({ reason_def_id: "D9" }), known, BUILT_IN, removed)).toBe(
      "Other",
    );
    expect(transitionHoldText(hold({ reason_def_id: "D3" }), known, BUILT_IN, removed)).toBe(
      "Other",
    );
  });

  it("a built-in reason keeps its words, even when a def rides along by mistake", () => {
    expect(
      transitionHoldText(
        hold({ reason: "waiting_parts", reason_def_id: "D1" }),
        known,
        BUILT_IN,
        removed,
      ),
    ).toBe("Waiting for parts");
  });

  it("no hold reason, no words: a start, the server's return, a reopen's typed words", () => {
    const row = (extra: Record<string, unknown>) => ({
      work_order_id: "WO1",
      from_status: "on_hold",
      to_status: "in_progress",
      ...extra,
    });
    expect(transitionHoldText(row({ reason: null }), known, BUILT_IN, removed)).toBeNull();
    expect(transitionHoldText(row({}), known, BUILT_IN, removed)).toBeNull();
    expect(transitionHoldText(row({ reason: "approved" }), known, BUILT_IN, removed)).toBeNull();
    expect(
      transitionHoldText(row({ reason: "Wrong machine" }), known, BUILT_IN, removed),
    ).toBeNull();
    // a def only counts on a move into the hold
    expect(
      transitionHoldText(row({ reason: "other", reason_def_id: "D1" }), known, BUILT_IN, removed),
    ).toBe("Other");
  });
});
