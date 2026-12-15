// The «Changes» column in words (contracts §135.3): labels from the PDF words or the field's
// name, ids as numbers and names, times in the site's zone, statuses in words, before → after
// from the change log, the value alone for a create; the raw JSON of the CSV untouched.

import type { EntityState, ReadableStore } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import { changesText, fieldLabel, parseDiff, valueText } from "./audit-changes.ts";
import { Formats } from "./wo-pdf.ts";

const PERSON = "01M3E09VVCXJC5D00FXSCG4220";
const ASSET = "01M3JM1SXZ2RRT9X9R7151Y5Y0";
const WO = "01M3JM7TD8V0DN9B162SZYS98J";
const CATEGORY = "01M3JKY76278N36DDG1YFBZHJ9";
const UNKNOWN = "01M3JKY76278N36DDG1YFBZHJ8";

function editable(entity: string, id: string, fields: Record<string, unknown>): EntityState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} } as unknown as EntityState;
}

/** A store of four records; everything else is unknown. */
const records = new Map<string, EntityState>([
  [`person:${PERSON}`, editable("person", PERSON, { name: "Ann Admin" })],
  [`asset:${ASSET}`, editable("asset", ASSET, { code: "A-0134", name: "Fire pump" })],
  [`work_order:${WO}`, editable("work_order", WO, { number: "WO-5", title: "Adjust" })],
  [`category:${CATEGORY}`, editable("category", CATEGORY, { name: "Mechanical" })],
]);
const store = {
  get: (entity: string, id: string) => records.get(`${entity}:${id}`),
} as unknown as ReadableStore;

const ctx = {
  lang: "en" as const,
  formats: new Formats("en", "en-US", "America/Los_Angeles", "USD"),
  store,
};

describe("the audit trail's Changes in words (contracts §135.3)", () => {
  it("labels: a PDF word where the sheet has one, else the field's name in words", () => {
    expect(fieldLabel("en", "status")).toBe("Status");
    expect(fieldLabel("en", "assignee_id")).toBe("Assigned to");
    expect(fieldLabel("es", "priority")).toBe("Prioridad");
    expect(fieldLabel("en", "checklist_snapshot")).toBe("Checklist snapshot");
    expect(fieldLabel("en", "work_order_id")).toBe("Work order");
    expect(fieldLabel("en", "helper_ids")).toBe("Helpers");
  });

  it("values: ids become numbers and names, times are written in the zone, enums in words", () => {
    expect(valueText(ctx, "assignee_id", PERSON)).toBe("Ann Admin");
    expect(valueText(ctx, "asset_id", ASSET)).toBe("A-0134 Fire pump");
    expect(valueText(ctx, "work_order_id", WO)).toBe("WO-5");
    // no hint in the name: the candidates are searched
    expect(valueText(ctx, "parent", CATEGORY)).toBe("Mechanical");
    expect(valueText(ctx, "parent", UNKNOWN)).toBe(UNKNOWN);
    expect(valueText(ctx, "status", "in_progress")).toBe("In progress");
    expect(valueText(ctx, "to_status", "on_hold")).toBe("On hold");
    expect(valueText(ctx, "priority", "high")).toBe("High");
    expect(valueText(ctx, "type", "corrective")).toBe("Corrective");
    expect(valueText(ctx, "status", "submitted")).toBe("Submitted");
    expect(valueText(ctx, "due_at", Date.UTC(2026, 8, 27, 12))).toBe("Sep 27, 2026");
    expect(valueText(ctx, "started_at", Date.UTC(2026, 8, 27, 23, 47))).toMatch(
      /^Sep 27, 2026.*4:47\sPM$/,
    );
    expect(valueText(ctx, "estimate_min", 90)).toBe("1:30");
    expect(valueText(ctx, "safety_permit", true)).toBe("Yes");
    expect(valueText(ctx, "note", null)).toBe("—");
    expect(valueText(ctx, "helper_ids", [PERSON, UNKNOWN])).toBe(`Ann Admin, ${UNKNOWN}`);
    expect(valueText(ctx, "checklist_snapshot", { version: 2, items: [{}, {}, {}] })).toBe(
      "3 items",
    );
    expect(valueText(ctx, "description", "a".repeat(300))).toHaveLength(160);
  });

  it("an update from the change log: Label: before → after; a create: Label: value", () => {
    const diff = parseDiff(
      JSON.stringify({ status: ["open", "in_progress"], assignee_id: [null, PERSON] }),
    );
    expect(changesText(ctx, diff, null)).toBe("Status: Open → In progress\nAssigned to: Ann Admin");
    const created = parseDiff(
      JSON.stringify({
        title: [null, "Adjust the sealing pressure"],
        asset_id: [null, ASSET],
        priority: [null, "high"],
        _base: [null, { x: 1 }],
      }),
    );
    expect(changesText(ctx, created, null)).toBe(
      "Title: Adjust the sealing pressure\nAsset: A-0134 Fire pump\nPriority: High",
    );
  });

  it("without a change log line (a refused op, an event): the fields written, in the same words", () => {
    const written = {
      work_order_id: WO,
      from_status: "open",
      to_status: "in_progress",
      reason: null,
      _reason: "hidden",
    };
    expect(changesText(ctx, null, written)).toBe(
      "Work order: WO-5\nStatus: Open\nStatus: In progress\nReason: —",
    );
    expect(changesText(ctx, null, { dataset: "audit_trail_record", format: "pdf" })).toBe(
      "Dataset: audit_trail_record\nFormat: pdf",
    );
    expect(changesText(ctx, null, null)).toBe("");
    expect(changesText(ctx, null, {})).toBe("");
  });

  it("parseDiff refuses anything but { field: [before, after] }", () => {
    expect(parseDiff(null)).toBeNull();
    expect(parseDiff("[1]")).toBeNull();
    expect(parseDiff("{bad")).toBeNull();
    expect(parseDiff(JSON.stringify({ a: [1, 2], b: "x", c: [1] }))).toEqual({ a: [1, 2] });
  });
});
