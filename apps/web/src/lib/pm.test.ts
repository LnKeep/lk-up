// The PM form and checklist helpers (contracts §24): payloads and patches, the checks, the
// editor's moves, the preview, and the newest answer per checklist item.

import { occurrenceAt } from "@lkup/schema";
import type { AppendRow } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  checklistOf,
  checkPmForm,
  cleanItem,
  createPmPayload,
  emptyPmForm,
  fixShowIf,
  formatLimits,
  formFromSchedule,
  hasErrors,
  isOutOfLimits,
  latestAnswers,
  missingRequired,
  moveItem,
  needsCorrective,
  newItem,
  type PmFormValues,
  parseReading,
  pmPatchFor,
  pmSchemaProblem,
  previewDates,
  removeItem,
  showIfTargets,
  unansweredItems,
  updateItem,
  visibleItems,
} from "./pm.ts";
import { endOfDayMs } from "./wo-form.ts";

const ZONE = "America/Los_Angeles";
const SITE = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const ASSET = "01JBBBBBBBBBBBBBBBBBBBBBBB";
const PERSON = "01JCCCCCCCCCCCCCCCCCCCCCCC";
const WO = "01JDDDDDDDDDDDDDDDDDDDDDDD";

function filled(extra: Partial<PmFormValues> = {}): PmFormValues {
  return {
    ...emptyPmForm(SITE),
    title: "  Weekly lubrication ",
    description: "Grease points",
    asset_id: ASSET,
    interval_count: "2",
    interval_unit: "week",
    start_date: "2027-03-05",
    items: [
      { id: "a", label: " Grease the bearings ", kind: "pass_fail" },
      { id: "b", label: "Oil level", kind: "text" },
    ],
    ...extra,
  };
}

function row(
  id: string,
  fields: Record<string, unknown>,
  hlc: string,
  retracted_by: string | null = null,
): AppendRow {
  return {
    cls: "row",
    entity: "checklist_result",
    entity_id: id,
    op_id: id,
    hlc,
    actor_id: PERSON,
    fields,
    retracted_by,
  };
}

describe("schedule form ↔ payload (contracts §24)", () => {
  it("a create carries the calendar, the checklist version 1 and nothing empty", () => {
    const payload = createPmPayload(filled(), ZONE);
    expect(payload).toEqual({
      site_id: SITE,
      title: "Weekly lubrication",
      description: "Grease points",
      asset_id: ASSET,
      priority: "medium",
      interval_count: 2,
      interval_unit: "week",
      mode: "fixed",
      start_at: endOfDayMs("2027-03-05", ZONE),
      lead_days: 3,
      active: true,
      checklist: {
        version: 1,
        items: [
          { id: "a", label: "Grease the bearings", kind: "pass_fail" },
          { id: "b", label: "Oil level", kind: "text" },
        ],
      },
    });
    expect(pmSchemaProblem("create", payload)).toBeNull();
    const bare = createPmPayload(filled({ description: " ", asset_id: "", items: [] }), ZONE);
    expect(bare).not.toHaveProperty("description");
    expect(bare).not.toHaveProperty("asset_id");
    expect(bare).not.toHaveProperty("checklist");
  });

  it("the form reads a schedule back, next due date included", () => {
    const start = endOfDayMs("2027-03-05", ZONE) ?? 0;
    const fields = {
      ...createPmPayload(filled(), ZONE),
      assignee_id: PERSON,
      next_due_at: null,
    };
    const form = formFromSchedule(fields, null, ZONE);
    expect(form).toMatchObject({
      title: "Weekly lubrication",
      interval_count: "2",
      start_date: "2027-03-05",
      next_due_date: "2027-03-05",
      assignee_id: PERSON,
      lead_days: "3",
    });
    // after a generation the fixed calendar goes on from the last due date
    const last = occurrenceAt(start, 1, 2, "week", ZONE);
    expect(formFromSchedule(fields, last, ZONE).next_due_date).toBe("2027-04-02");
  });

  it("an edit sends only what changed; a new checklist is the next version", () => {
    const before = filled();
    expect(pmPatchFor(before, { ...before, title: "Weekly lubrication  " }, ZONE, 1)).toEqual({});
    expect(pmPatchFor(before, { ...before, lead_days: "7" }, ZONE, 1)).toEqual({ lead_days: 7 });
    expect(pmPatchFor(before, { ...before, asset_id: "" }, ZONE, 1)).toEqual({ asset_id: null });
    const items = updateItem(before.items, "b", { label: "Oil level (sight glass)" });
    expect(pmPatchFor(before, { ...before, items }, ZONE, 4)).toEqual({
      checklist: {
        version: 5,
        items: [
          { id: "a", label: "Grease the bearings", kind: "pass_fail" },
          { id: "b", label: "Oil level (sight glass)", kind: "text" },
        ],
      },
    });
    expect(pmPatchFor(before, { ...before, items: [] }, ZONE, 4)).toEqual({ checklist: null });
    // a label edited back and forth is no change
    expect(pmPatchFor(before, { ...before, items: [...before.items] }, ZONE, 4)).toEqual({});
  });

  it("postpone moves next_due_at; a new start re-anchors the calendar", () => {
    const before = { ...filled(), next_due_date: "2027-03-19" };
    expect(pmPatchFor(before, { ...before, next_due_date: "2027-03-22" }, ZONE, 1)).toEqual({
      next_due_at: endOfDayMs("2027-03-22", ZONE),
    });
    expect(pmPatchFor(before, { ...before, start_date: "2027-03-08" }, ZONE, 1)).toEqual({
      start_at: endOfDayMs("2027-03-08", ZONE),
      next_due_at: null,
    });
    expect(
      pmPatchFor(
        before,
        { ...before, start_date: "2027-03-08", next_due_date: "2027-03-08" },
        ZONE,
        1,
      ),
    ).toEqual({
      start_at: endOfDayMs("2027-03-08", ZONE),
      next_due_at: endOfDayMs("2027-03-08", ZONE),
    });
    const patch = pmPatchFor(before, { ...before, next_due_date: "2027-03-22" }, ZONE, 1);
    expect(pmSchemaProblem("update", patch)).toBeNull();
  });

  it("checks what the schema would refuse, per field and per item", () => {
    expect(hasErrors(checkPmForm(filled()))).toBe(false);
    const errors = checkPmForm(
      filled({
        title: " ",
        interval_count: "0",
        lead_days: "61",
        start_date: "",
        items: [{ id: "x", label: "  ", kind: "text" }],
      }),
    );
    expect(errors.fields).toEqual({
      title: "title_required",
      interval_count: "interval_invalid",
      lead_days: "lead_invalid",
      start_date: "start_required",
    });
    expect(errors.items).toEqual({ x: "item_label_required" });
    expect(checkPmForm(filled({ interval_count: "1.5" })).fields.interval_count).toBe(
      "interval_invalid",
    );
    const many = Array.from({ length: 51 }, (_, i) => ({
      id: `i${i}`,
      label: `Item ${i}`,
      kind: "pass_fail" as const,
    }));
    expect(checkPmForm(filled({ items: many })).fields.items).toBe("too_many_items");
    expect(checkPmForm(filled({ next_due_date: "2027-02-30x" }), true).fields.next_due_date).toBe(
      "date_invalid",
    );
  });
});

describe("the schedule's estimate (contracts §64)", () => {
  it("a create carries it as minutes, the form reads it back as h:mm, an edit patches only a change", () => {
    const payload = createPmPayload({ ...filled(), estimate: "1:30" }, ZONE);
    expect(payload.estimate_min).toBe(90);
    expect(pmSchemaProblem("create", payload)).toBeNull();
    expect("estimate_min" in createPmPayload(filled(), ZONE)).toBe(false);
    const opened = formFromSchedule(payload, null, ZONE);
    expect(opened.estimate).toBe("1:30");
    expect(pmPatchFor(opened, { ...opened, estimate: "90" }, ZONE, 1)).toEqual({});
    expect(pmPatchFor(opened, { ...opened, estimate: "45" }, ZONE, 1)).toEqual({
      estimate_min: 45,
    });
    expect(pmPatchFor(opened, { ...opened, estimate: "" }, ZONE, 1)).toEqual({
      estimate_min: null,
    });
    expect(checkPmForm({ ...opened, estimate: "abc" }).fields.estimate).toBe("estimate_invalid");
    expect(checkPmForm({ ...opened, estimate: "10080" }).fields.estimate).toBeUndefined();
  });
});

describe("the checklist editor", () => {
  const items = [newItem("pass_fail"), newItem("text"), newItem("pass_fail")];

  it("adds items with fresh ids, moves them up and down, removes them", () => {
    expect(new Set(items.map((i) => i.id)).size).toBe(3);
    expect(items.map((i) => i.kind)).toEqual(["pass_fail", "text", "pass_fail"]);
    const [a, b, c] = items;
    expect(moveItem(items, 1, -1)).toEqual([b, a, c]);
    expect(moveItem(items, 1, 1)).toEqual([a, c, b]);
    expect(moveItem(items, 0, -1)).toEqual(items);
    expect(moveItem(items, 2, 1)).toEqual(items);
    expect(removeItem(items, b?.id ?? "")).toEqual([a, c]);
    expect(updateItem(items, a?.id ?? "", { kind: "text" })[0]?.kind).toBe("text");
  });

  it("reads a snapshot defensively", () => {
    expect(checklistOf(null)).toBeNull();
    expect(checklistOf({ done: true })).toBeNull();
    expect(
      checklistOf({
        version: 2,
        items: [
          { id: "a", label: "A", kind: "date" },
          { id: 3 },
          { id: "b", label: "B" },
          { id: "c", label: "C", kind: "number", unit: "°C", min: 150, max: 180, required: true },
          { id: "d", label: "D", kind: "photo", required: "yes", min: "7" },
        ],
      }),
    ).toEqual({
      version: 2,
      items: [
        { id: "a", label: "A", kind: "pass_fail" },
        { id: "b", label: "B", kind: "pass_fail" },
        { id: "c", label: "C", kind: "number", unit: "°C", min: 150, max: 180, required: true },
        { id: "d", label: "D", kind: "photo" },
      ],
    });
  });

  it("typed items (contracts §38): a photo is required by default, limits travel only on numbers, an emptied bound is dropped", () => {
    const photo = newItem("photo");
    expect(photo.required).toBe(true);
    expect(newItem("number").required).toBeUndefined();
    let items = [newItem("number")];
    const id = items[0]?.id ?? "";
    items = updateItem(items, id, { label: " Heater ", unit: "°C", min: 150, max: 180 });
    expect(cleanItem(items[0] as never)).toEqual({
      id,
      label: "Heater",
      kind: "number",
      unit: "°C",
      min: 150,
      max: 180,
    });
    items = updateItem(items, id, { max: undefined, required: true });
    expect(items[0]).toMatchObject({ min: 150, required: true });
    expect(items[0]).not.toHaveProperty("max");
    // another kind drops the unit and the limits
    items = updateItem(items, id, { kind: "text" });
    expect(cleanItem(items[0] as never)).toEqual({
      id,
      label: "Heater",
      kind: "text",
      required: true,
    });
    // contracts §48: the work-order-on-fail flag travels only on pass/fail items, only when set
    items = updateItem(items, id, { kind: "pass_fail", fail_creates_wo: true });
    expect(cleanItem(items[0] as never)).toEqual({
      id,
      label: "Heater",
      kind: "pass_fail",
      required: true,
      fail_creates_wo: true,
    });
    items = updateItem(items, id, { fail_creates_wo: undefined });
    expect(items[0]).not.toHaveProperty("fail_creates_wo");
    items = updateItem(items, id, { fail_creates_wo: true });
    items = updateItem(items, id, { kind: "number" });
    expect(items[0]).not.toHaveProperty("fail_creates_wo");
    expect(
      cleanItem({ id, label: "x", kind: "text", fail_creates_wo: true } as never),
    ).not.toHaveProperty("fail_creates_wo");
    expect(
      checklistOf({
        version: 1,
        items: [{ id, label: "x", kind: "pass_fail", fail_creates_wo: true }],
      })?.items[0],
    ).toEqual({ id, label: "x", kind: "pass_fail", fail_creates_wo: true });
    expect(
      checklistOf({
        version: 1,
        items: [{ id, label: "x", kind: "pass_fail", fail_creates_wo: "y" }],
      })?.items[0],
    ).toEqual({ id, label: "x", kind: "pass_fail" });
    // the form's checks: reversed limits and a long unit
    const values = filled({
      items: [
        { id: "x", label: "Temp", kind: "number", min: 180, max: 150 },
        { id: "y", label: "Air", kind: "number", unit: "u".repeat(21) },
        { id: "z", label: "Plate", kind: "photo", required: true },
      ],
    });
    expect(checkPmForm(values).items).toEqual({
      x: "item_limits_invalid",
      y: "item_unit_too_long",
    });
    // the create payload carries the typed fields
    const payload = createPmPayload(
      filled({
        items: [{ id: "x", label: "Temp", kind: "number", unit: "°C", min: 150, max: 180 }],
      }),
      ZONE,
    );
    expect(payload.checklist).toEqual({
      version: 1,
      items: [{ id: "x", label: "Temp", kind: "number", unit: "°C", min: 150, max: 180 }],
    });
    expect(pmSchemaProblem("create", payload)).toBeNull();
  });

  it("limits read as people write them; a reading outside them is out", () => {
    expect(formatLimits({ unit: "°C", min: 150, max: 180 })).toBe("150–180 °C");
    expect(formatLimits({ min: 5.5, max: 7, unit: "bar" })).toBe("5.5–7 bar");
    expect(formatLimits({ min: 150 })).toBe("≥ 150");
    expect(formatLimits({ max: 7, unit: "bar" })).toBe("≤ 7 bar");
    expect(formatLimits({})).toBe("");
    expect(isOutOfLimits({ min: 150, max: 180 }, 172)).toBe(false);
    expect(isOutOfLimits({ min: 150, max: 180 }, 150)).toBe(false);
    expect(isOutOfLimits({ min: 150, max: 180 }, 180.5)).toBe(true);
    expect(isOutOfLimits({ min: 150 }, 149)).toBe(true);
    expect(isOutOfLimits({}, 1e9)).toBe(false);
    expect(parseReading(" 172,5 ")).toBe(172.5);
    expect(parseReading("")).toBeNull();
    expect(parseReading("abc")).toBeNull();
  });

  it("previews five dates of what will be saved", () => {
    const payload = createPmPayload(
      filled({ interval_unit: "month", start_date: "2027-01-31" }),
      ZONE,
    );
    const dates = previewDates(payload, null, ZONE)?.map((d) =>
      new Intl.DateTimeFormat("en-CA", { timeZone: ZONE }).format(d),
    );
    expect(dates).toEqual(["2027-01-31", "2027-03-31", "2027-05-31", "2027-07-31", "2027-09-30"]);
    expect(previewDates({ ...payload, interval_count: 0 }, null, ZONE)).toBeNull();
  });
});

describe("answers on a work order", () => {
  it("the newest answer per item wins; a retracted row does not count", () => {
    const rows = [
      row("r1", { work_order_id: WO, item_id: "a", pass: true, by: PERSON, at: 10 }, "h1"),
      row("r2", { work_order_id: WO, item_id: "a", pass: false, by: PERSON, at: 20 }, "h2"),
      row("r3", { work_order_id: WO, item_id: "b", text: "Low", by: PERSON, at: 30 }, "h3", "r4"),
      row(
        "r4",
        { work_order_id: WO, item_id: "b", text: "At the mark", at: 40, retracts: "r3" },
        "h4",
      ),
      row("r5", { work_order_id: "other", item_id: "a", pass: true, at: 50 }, "h5"),
      row("r6", { work_order_id: WO, item_id: "c", pass: true, at: 20 }, "h6"),
      row("r7", { work_order_id: WO, item_id: "c", pass: false, at: 20 }, "h7"),
    ];
    const answers = latestAnswers(rows, WO);
    expect(answers.get("a")).toMatchObject({ pass: false, row_id: "r2", op_id: "r2" });
    expect(answers.get("b")).toMatchObject({ pass: null, text: "At the mark", row_id: "r4" });
    // same time: the later clock
    expect(answers.get("c")).toMatchObject({ pass: false, row_id: "r7" });
    const items = [
      { id: "a", label: "A", kind: "pass_fail" as const },
      { id: "b", label: "B", kind: "text" as const },
      { id: "d", label: "D", kind: "text" as const },
    ];
    expect(unansweredItems(items, answers).map((i) => i.id)).toEqual(["d"]);
  });

  it("a number answers a number item, a photo a photo item; required ones block Done (contracts §38)", () => {
    const rows = [
      row("r1", { work_order_id: WO, item_id: "t", value: 187, at: 10 }, "h1"),
      row("r2", { work_order_id: WO, item_id: "p", blob_sha: "a".repeat(64), at: 20 }, "h2"),
      row("r3", { work_order_id: WO, item_id: "q", pass: true, at: 30 }, "h3"),
      // the wrong kind for the item does not answer it
      row("r4", { work_order_id: WO, item_id: "n", pass: true, at: 40 }, "h4"),
    ];
    const answers = latestAnswers(rows, WO);
    expect(answers.get("t")).toMatchObject({ value: 187, blob_sha: null, pass: null });
    expect(answers.get("p")).toMatchObject({ blob_sha: "a".repeat(64), value: null });
    const items = [
      { id: "t", label: "Temp", kind: "number" as const, min: 150, max: 180 },
      { id: "p", label: "Plate", kind: "photo" as const, required: true },
      { id: "q", label: "Guard", kind: "pass_fail" as const, required: true },
      { id: "n", label: "Pressure", kind: "number" as const, required: true },
      { id: "x", label: "Remarks", kind: "text" as const },
    ];
    expect(unansweredItems(items, answers).map((i) => i.id)).toEqual(["n", "x"]);
    expect(missingRequired(items, answers).map((i) => i.id)).toEqual(["n"]);
  });

  it("the server acts on a reading out of limits and on a Fail with the flag (contracts §38, §48)", () => {
    const rows = [
      row("r1", { work_order_id: WO, item_id: "t", value: 187, at: 10 }, "h1"),
      row("r2", { work_order_id: WO, item_id: "u", value: 172, at: 10 }, "h2"),
      row("r3", { work_order_id: WO, item_id: "g", pass: false, at: 20 }, "h3"),
      row("r4", { work_order_id: WO, item_id: "c", pass: false, at: 20 }, "h4"),
      row("r5", { work_order_id: WO, item_id: "k", pass: true, at: 30 }, "h5"),
    ];
    const answers = latestAnswers(rows, WO);
    const number = { id: "t", label: "Temp", kind: "number" as const, min: 150, max: 180 };
    expect(needsCorrective(number, answers.get("t"))).toBe(true);
    expect(needsCorrective({ ...number, id: "u" }, answers.get("u"))).toBe(false);
    const flagged = { id: "g", label: "Guards", kind: "pass_fail" as const, fail_creates_wo: true };
    expect(needsCorrective(flagged, answers.get("g"))).toBe(true);
    expect(
      needsCorrective({ ...flagged, id: "c", fail_creates_wo: undefined }, answers.get("c")),
    ).toBe(false);
    expect(needsCorrective({ ...flagged, id: "k" }, answers.get("k"))).toBe(false);
    expect(needsCorrective(flagged, undefined)).toBe(false);
    // a Fail on a flagged item written as text answers nothing and asks for nothing
    expect(needsCorrective({ ...flagged, kind: "text" }, answers.get("g"))).toBe(false);
  });
});

describe("sections, signatures and conditional items (contracts §53)", () => {
  const items = [
    { id: "s", label: "Safety", kind: "section" as const },
    { id: "g", label: "Guard intact?", kind: "pass_fail" as const },
    {
      id: "p",
      label: "Photo",
      kind: "photo" as const,
      required: true,
      show_if: { item: "g", answer: "fail" as const },
    },
    {
      id: "n",
      label: "Why",
      kind: "text" as const,
      required: true,
      show_if: { item: "g", answer: "pass" as const },
    },
    { id: "sig", label: "Technician", kind: "signature" as const, required: true },
  ];

  it("reads sections plain and conditions whole; cleans a section down to its label", () => {
    const read = checklistOf({
      version: 2,
      procedure_id: "P1",
      procedure_title: "Guard check",
      items: [
        { id: "s", label: "Safety", kind: "section", required: true, show_if: { item: "x" } },
        ...items.slice(1),
        { id: "bad", label: "Bad", kind: "text", show_if: { item: "g", answer: "maybe" } },
      ],
    });
    expect(read?.procedure_id).toBe("P1");
    expect(read?.procedure_title).toBe("Guard check");
    expect(read?.items[0]).toEqual({ id: "s", label: "Safety", kind: "section" });
    expect(read?.items[2]?.show_if).toEqual({ item: "g", answer: "fail" });
    expect(read?.items.at(-1)?.show_if).toBeUndefined();
    expect(cleanItem({ id: "s", label: " Safety ", kind: "section", required: true })).toEqual({
      id: "s",
      label: "Safety",
      kind: "section",
    });
    expect(newItem("signature").required).toBe(true);
    expect(newItem("section").required).toBeUndefined();
  });

  it("a condition names only an earlier pass/fail item; a move, a removal or a kind change drops it", () => {
    expect(showIfTargets(items, 2).map((i) => i.id)).toEqual(["g"]);
    expect(showIfTargets(items, 1)).toEqual([]);
    expect(fixShowIf(items)).toEqual(items);
    const moved = moveItem(items, 2, -1);
    expect(fixShowIf(moved).find((i) => i.id === "p")?.show_if).toBeUndefined();
    expect(fixShowIf(removeItem(items, "g")).some((i) => i.show_if)).toBe(false);
    const retyped = updateItem(items, "g", { kind: "text" });
    expect(retyped.some((i) => i.show_if)).toBe(false);
    const sectioned = updateItem(items, "p", { kind: "section" });
    expect(sectioned.find((i) => i.id === "p")).toEqual({
      id: "p",
      label: "Photo",
      kind: "section",
    });
  });

  it("visibility follows the newest verdict; hidden and section items never count; a signature needs its picture and a name", () => {
    const none = latestAnswers([], WO);
    expect([...visibleItems(items, none)]).toEqual(["s", "g", "sig"]);
    expect(missingRequired(items, none).map((i) => i.id)).toEqual(["sig"]);
    expect(unansweredItems(items, none).map((i) => i.id)).toEqual(["g", "sig"]);
    const failed = latestAnswers(
      [row("r1", { work_order_id: WO, item_id: "g", pass: false, at: 1 }, "h1")],
      WO,
    );
    expect(missingRequired(items, failed).map((i) => i.id)).toEqual(["p", "sig"]);
    const passed = latestAnswers(
      [
        row("r1", { work_order_id: WO, item_id: "g", pass: false, at: 1 }, "h1"),
        row("r2", { work_order_id: WO, item_id: "p", blob_sha: "a".repeat(64), at: 2 }, "h2"),
        row("r3", { work_order_id: WO, item_id: "g", pass: true, at: 3 }, "h3"),
        row("r4", { work_order_id: WO, item_id: "sig", blob_sha: "b".repeat(64), at: 4 }, "h4"),
      ],
      WO,
    );
    // the photo's answer is kept but does not count while hidden; the signature lacks its name
    expect(passed.get("p")?.blob_sha).toBe("a".repeat(64));
    expect(missingRequired(items, passed).map((i) => i.id)).toEqual(["n", "sig"]);
    const signed = latestAnswers(
      [
        row(
          "r5",
          { work_order_id: WO, item_id: "sig", blob_sha: "b".repeat(64), text: "Tom", at: 5 },
          "h5",
        ),
      ],
      WO,
    );
    expect(missingRequired(items, signed).map((i) => i.id)).toEqual([]);
  });

  it("a schedule names its procedure; clearing it writes null", () => {
    const values = filled({ procedure_id: "01JPPPPPPPPPPPPPPPPPPPPPPP" });
    expect(createPmPayload(values, ZONE).procedure_id).toBe("01JPPPPPPPPPPPPPPPPPPPPPPP");
    expect("procedure_id" in createPmPayload(filled(), ZONE)).toBe(false);
    expect(pmPatchFor(values, { ...values, procedure_id: "" }, ZONE, 1)).toEqual({
      procedure_id: null,
    });
  });
});
