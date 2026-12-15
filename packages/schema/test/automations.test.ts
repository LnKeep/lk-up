import { describe, expect, it } from "vitest";
import {
  AUTOMATION_ACTION_TYPES,
  AUTOMATION_ACTIONS_MAX,
  AUTOMATION_DUE_MAX,
  AUTOMATION_DUE_MIN,
  AUTOMATION_EVENT_KINDS,
  AUTOMATION_IDS_MAX,
  AUTOMATION_LINES,
  AUTOMATION_NAME_MAX,
  AUTOMATION_NOTE_FILLED_MAX,
  AUTOMATION_NOTE_MAX,
  AUTOMATION_NOTE_PLACEHOLDERS,
  AUTOMATION_RECIPIENTS_MAX,
  AUTOMATION_TRIGGERS,
  AUTOMATION_WAIT_KINDS,
  AUTOMATION_WAIT_MAX,
  AUTOMATION_WAIT_MIN,
  type AutomationConditionKey,
  automationRuleInput,
  automationTriggerSpec,
  fillNote,
  noteProblem,
  parseStoredRule,
  ruleMetaOf,
  triggerName,
  WEBHOOK_EVENT_KINDS,
} from "../src/index.ts";

/** 119.2's table, written out independently of the data under test (kind:name → conditions | actions). */
const TABLE: Record<string, { conditions: string[]; actions: string[] }> = {
  "event:request.created": {
    conditions: ["asset_ids", "category_ids", "priorities"],
    actions: ["raise_priority", "set_category", "notify", "post_webhook"],
  },
  "event:work_order.created": {
    conditions: ["asset_ids", "category_ids", "priorities", "wo_types"],
    actions: [
      "assign",
      "set_team",
      "raise_priority",
      "set_category",
      "set_due",
      "notify",
      "post_webhook",
    ],
  },
  "event:work_order.status_changed": {
    conditions: ["asset_ids", "category_ids", "priorities", "wo_types", "statuses"],
    actions: ["notify", "post_webhook"],
  },
  "event:work_order.done": {
    conditions: ["asset_ids", "category_ids", "priorities", "wo_types"],
    actions: ["create_work_order", "notify", "post_webhook"],
  },
  "event:downtime.started": {
    conditions: ["asset_ids", "downtime_reasons"],
    actions: ["create_work_order", "notify", "post_webhook"],
  },
  "event:downtime.ended": {
    conditions: ["asset_ids", "downtime_reasons"],
    actions: ["notify", "post_webhook"],
  },
  "event:part.below_min": { conditions: ["category_ids"], actions: ["notify", "post_webhook"] },
  "wait:request.new": {
    conditions: ["asset_ids", "category_ids", "priorities"],
    actions: ["raise_priority", "set_category", "notify", "post_webhook"],
  },
  "wait:work_order.unassigned": {
    conditions: ["asset_ids", "category_ids", "priorities", "wo_types"],
    actions: ["assign", "set_team", "raise_priority", "notify", "post_webhook"],
  },
  "wait:work_order.not_started": {
    conditions: ["asset_ids", "category_ids", "priorities", "wo_types"],
    actions: ["assign", "set_team", "raise_priority", "notify", "post_webhook"],
  },
  "wait:work_order.overdue": {
    conditions: ["asset_ids", "category_ids", "priorities", "wo_types"],
    actions: ["assign", "set_team", "raise_priority", "notify", "post_webhook"],
  },
  "wait:work_order.on_hold": {
    conditions: ["asset_ids", "category_ids", "priorities", "wo_types"],
    actions: ["raise_priority", "notify", "post_webhook"],
  },
  "wait:downtime.running": {
    conditions: ["asset_ids", "downtime_reasons"],
    actions: ["notify", "post_webhook"],
  },
  "wait:purchase_order.submitted": { conditions: [], actions: ["notify", "post_webhook"] },
};

const valid = {
  name: "Route requests",
  site_id: null,
  active: true,
  trigger: { kind: "event", event: "request.created" },
  conditions: { asset_ids: ["A1"] },
  actions: [{ type: "set_category", category_id: "C1" }],
};

describe("the trigger catalog (contracts §119.2)", () => {
  it("is the section's table, row by row, with shift_id on every trigger", () => {
    expect(AUTOMATION_TRIGGERS.map((s) => `${s.kind}:${s.name}`).sort()).toEqual(
      Object.keys(TABLE).sort(),
    );
    for (const s of AUTOMATION_TRIGGERS) {
      const row = TABLE[`${s.kind}:${s.name}`];
      expect(row, `${s.kind}:${s.name}`).toBeDefined();
      const withoutShift = s.conditions.filter((c) => c !== "shift_id");
      expect([...withoutShift].sort(), `${s.name} conditions`).toEqual(
        [...(row?.conditions ?? [])].sort(),
      );
      expect(s.conditions, `${s.name} offers shift_id`).toContain("shift_id");
      expect(s.actions, `${s.name} actions`).toEqual(row?.actions);
    }
  });

  it("event triggers are kinds of the webhook catalog; waits are the rule's own", () => {
    for (const k of AUTOMATION_EVENT_KINDS) expect(WEBHOOK_EVENT_KINDS).toContain(k);
    // Not offered (119.2): the triage itself, money after the submission, set-up, machine volume.
    for (const k of [
      "request.accepted",
      "request.rejected",
      "purchase_order.approved",
      "purchase_order.sent",
      "purchase_order.received",
      "asset.created",
      "meter.reading",
    ]) {
      expect(AUTOMATION_EVENT_KINDS as readonly string[]).not.toContain(k);
    }
    expect(AUTOMATION_WAIT_KINDS).toHaveLength(7);
    expect(AUTOMATION_EVENT_KINDS).toHaveLength(7);
  });

  it("a line is the trigger with the dot replaced; every line is a trigger, once", () => {
    const lines = AUTOMATION_TRIGGERS.map((s) => s.line);
    expect(new Set(lines).size).toBe(lines.length);
    expect([...lines].sort()).toEqual([...AUTOMATION_LINES].sort());
    for (const s of AUTOMATION_TRIGGERS) expect(s.line).toBe(s.name.replace(".", "_"));
  });

  it("looks a trigger up by kind and name", () => {
    expect(automationTriggerSpec("wait", "request.new")?.entity).toBe("request");
    expect(automationTriggerSpec("event", "request.new")).toBeUndefined();
    expect(automationTriggerSpec("event", "asset.created")).toBeUndefined();
    expect(triggerName({ kind: "event", event: "downtime.ended" })).toBe("downtime.ended");
    expect(
      triggerName({
        kind: "wait",
        wait: "downtime.running",
        after_min: 5,
        repeat_min: null,
        repeat_max: 0,
      }),
    ).toBe("downtime.running");
  });

  it("offers no action that changes a status, closes, deletes, approves or touches roles, money or stock (119.5)", () => {
    expect([...AUTOMATION_ACTION_TYPES].sort()).toEqual(
      [
        "assign",
        "set_team",
        "raise_priority",
        "set_category",
        "set_due",
        "create_work_order",
        "notify",
        "post_webhook",
      ].sort(),
    );
    const everyOffered = new Set(AUTOMATION_TRIGGERS.flatMap((s) => [...s.actions]));
    for (const a of everyOffered) expect(AUTOMATION_ACTION_TYPES as readonly string[]).toContain(a);
    // Conditions are filters, never writes: the keys name no field a rule could set.
    const keys = new Set<AutomationConditionKey>(
      AUTOMATION_TRIGGERS.flatMap((s) => [...s.conditions]),
    );
    expect([...keys].sort()).toEqual(
      [
        "asset_ids",
        "category_ids",
        "priorities",
        "wo_types",
        "statuses",
        "downtime_reasons",
        "shift_id",
      ].sort(),
    );
  });
});

describe("the note (contracts §119.6)", () => {
  it("accepts plain text and the six placeholders", () => {
    expect(noteProblem("")).toBeNull();
    expect(
      noteProblem("Please look at {number} {title} on {asset} ({site}) — {rule}, {minutes} min"),
    ).toBeNull();
    expect(AUTOMATION_NOTE_PLACEHOLDERS).toHaveLength(6);
  });

  it("refuses a note over 200 characters and any other {…}", () => {
    expect(noteProblem("x".repeat(AUTOMATION_NOTE_MAX))).toBeNull();
    expect(noteProblem("x".repeat(AUTOMATION_NOTE_MAX + 1))).toBe("note_too_long");
    expect(noteProblem("{who}")).toBe("note_placeholder");
    expect(noteProblem("{}")).toBe("note_placeholder");
    expect(noteProblem("{ number }")).toBe("note_placeholder");
    expect(noteProblem("{number} and {nope}")).toBe("note_placeholder");
    // Long wins over a bad placeholder: the length is checked first.
    expect(noteProblem(`{who}${"x".repeat(AUTOMATION_NOTE_MAX)}`)).toBe("note_too_long");
    // A lone brace is text.
    expect(noteProblem("1 { 2")).toBeNull();
  });

  it("fills placeholders with plain values, an empty string for none, and cuts at 300 with an ellipsis", () => {
    expect(
      fillNote("{rule}: {number} {title} / {asset} / {site} / {minutes}", {
        rule: "R",
        number: "WO-1",
        title: "Pump",
        asset: null,
        site: "Main",
        minutes: 15,
      }),
    ).toBe("R: WO-1 Pump /  / Main / 15");
    expect(fillNote("{number}", {})).toBe("");
    // Markup in a value stays text — nothing is interpreted.
    expect(fillNote("{title}", { title: "<b>[x](http://e)</b>" })).toBe("<b>[x](http://e)</b>");
    // Values are not expanded again.
    expect(fillNote("{title}", { title: "{number}", number: "N" })).toBe("{number}");
    const long = fillNote("{title}", { title: "y".repeat(500) });
    expect(long).toHaveLength(AUTOMATION_NOTE_FILLED_MAX);
    expect(long.endsWith("…")).toBe(true);
    expect(fillNote("{title}", { title: "z".repeat(AUTOMATION_NOTE_FILLED_MAX) })).toHaveLength(
      AUTOMATION_NOTE_FILLED_MAX,
    );
  });
});

describe("the rule's shape (contracts §119.1)", () => {
  it("accepts a rule and trims its name", () => {
    const parsed = automationRuleInput.safeParse({ ...valid, name: "  Route requests  " });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.name).toBe("Route requests");
  });

  it("bounds the name, the actions and the lists", () => {
    const bad = (patch: Record<string, unknown>) =>
      automationRuleInput.safeParse({ ...valid, ...patch }).success;
    expect(bad({ name: "" })).toBe(false);
    expect(bad({ name: "   " })).toBe(false);
    expect(bad({ name: "x".repeat(AUTOMATION_NAME_MAX + 1) })).toBe(false);
    expect(bad({ name: "x".repeat(AUTOMATION_NAME_MAX) })).toBe(true);
    expect(bad({ actions: [] })).toBe(false);
    const one = { type: "raise_priority", priority: "high" };
    expect(bad({ actions: Array.from({ length: AUTOMATION_ACTIONS_MAX }, () => one) })).toBe(true);
    expect(bad({ actions: Array.from({ length: AUTOMATION_ACTIONS_MAX + 1 }, () => one) })).toBe(
      false,
    );
    expect(
      bad({
        conditions: { asset_ids: Array.from({ length: AUTOMATION_IDS_MAX }, (_, i) => `A${i}`) },
      }),
    ).toBe(true);
    expect(
      bad({
        conditions: {
          asset_ids: Array.from({ length: AUTOMATION_IDS_MAX + 1 }, (_, i) => `A${i}`),
        },
      }),
    ).toBe(false);
    expect(bad({ conditions: { priorities: ["urgent"] } })).toBe(false);
    expect(bad({ conditions: { surprise: [] } })).toBe(false);
    expect(bad({ surprise: 1 })).toBe(false);
  });

  it("bounds a wait: 5–43 200 minutes, repeats 1–10 with a repeat interval, 0 without", () => {
    const wait = (extra: Record<string, unknown>) =>
      automationRuleInput.safeParse({
        ...valid,
        trigger: {
          kind: "wait",
          wait: "request.new",
          after_min: 30,
          repeat_min: null,
          repeat_max: 0,
          ...extra,
        },
      }).success;
    expect(wait({})).toBe(true);
    expect(wait({ after_min: AUTOMATION_WAIT_MIN })).toBe(true);
    expect(wait({ after_min: AUTOMATION_WAIT_MIN - 1 })).toBe(false);
    expect(wait({ after_min: AUTOMATION_WAIT_MAX })).toBe(true);
    expect(wait({ after_min: AUTOMATION_WAIT_MAX + 1 })).toBe(false);
    expect(wait({ after_min: 7.5 })).toBe(false);
    expect(wait({ repeat_min: 30, repeat_max: 2 })).toBe(true);
    expect(wait({ repeat_min: 30, repeat_max: 10 })).toBe(true);
    expect(wait({ repeat_min: 30, repeat_max: 11 })).toBe(false);
    expect(wait({ repeat_min: 30, repeat_max: 0 })).toBe(false);
    expect(wait({ repeat_min: null, repeat_max: 1 })).toBe(false);
    expect(wait({ repeat_min: 4, repeat_max: 1 })).toBe(false);
    expect(wait({ wait: "request.created" })).toBe(false);
  });

  it("knows the eight actions and no other", () => {
    const withAction = (a: unknown) =>
      automationRuleInput.safeParse({ ...valid, actions: [a] }).success;
    expect(withAction({ type: "assign", to: { person_id: "P1" } })).toBe(true);
    expect(withAction({ type: "assign", to: { category_responsible: true } })).toBe(true);
    expect(withAction({ type: "assign", to: { role: "site_managers" } })).toBe(false);
    expect(withAction({ type: "set_team", team_id: "T1" })).toBe(true);
    expect(withAction({ type: "raise_priority", priority: "critical" })).toBe(true);
    expect(withAction({ type: "set_category", category_id: "C1" })).toBe(true);
    expect(withAction({ type: "set_due", minutes: AUTOMATION_DUE_MIN })).toBe(true);
    expect(withAction({ type: "set_due", minutes: AUTOMATION_DUE_MIN - 1 })).toBe(false);
    expect(withAction({ type: "set_due", minutes: AUTOMATION_DUE_MAX + 1 })).toBe(false);
    expect(withAction({ type: "create_work_order", template_id: "T", assign_to: null })).toBe(true);
    expect(
      withAction({ type: "create_work_order", template_id: "T", assign_to: { person_id: "P" } }),
    ).toBe(true);
    expect(withAction({ type: "post_webhook", webhook_id: "W1" })).toBe(true);
    // What a rule may never do cannot even be written.
    for (const type of [
      "set_status",
      "close",
      "delete",
      "approve",
      "set_role",
      "adjust_stock",
      "set_cost",
      "set_assignee",
    ]) {
      expect(withAction({ type })).toBe(false);
    }
    expect(withAction({ type: "raise_priority", priority: "high", status: "done" })).toBe(false);
  });

  it("bounds the recipients: 1–10 entries of the five kinds", () => {
    const notify = (to: unknown) =>
      automationRuleInput.safeParse({ ...valid, actions: [{ type: "notify", to, note: null }] })
        .success;
    expect(
      notify([
        { person_id: "P" },
        { team_id: "T" },
        { role: "site_managers" },
        { assignee: true },
        { category_responsible: true },
      ]),
    ).toBe(true);
    expect(notify([])).toBe(false);
    expect(
      notify(Array.from({ length: AUTOMATION_RECIPIENTS_MAX }, (_, i) => ({ person_id: `P${i}` }))),
    ).toBe(true);
    expect(
      notify(
        Array.from({ length: AUTOMATION_RECIPIENTS_MAX + 1 }, (_, i) => ({ person_id: `P${i}` })),
      ),
    ).toBe(false);
    expect(notify([{ role: "admins" }])).toBe(false);
    expect(notify([{ assignee: false }])).toBe(false);
  });

  it("parses the stored columns with the same shape, null when they do not parse", () => {
    expect(
      parseStoredRule({
        conditions: { asset_ids: ["A"] },
        actions: [{ type: "set_team", team_id: "T" }],
      }),
    ).toEqual({ conditions: { asset_ids: ["A"] }, actions: [{ type: "set_team", team_id: "T" }] });
    expect(parseStoredRule({ conditions: {}, actions: [] })).toBeNull();
    expect(
      parseStoredRule({ conditions: { nope: 1 }, actions: [{ type: "set_team", team_id: "T" }] }),
    ).toBeNull();
    expect(
      parseStoredRule({ conditions: {}, actions: [{ type: "set_status", status: "done" }] }),
    ).toBeNull();
    expect(parseStoredRule({ conditions: null, actions: null })).toBeNull();
  });
});

describe("the marker of a rule's op (contracts §119.8, §119.16)", () => {
  const id = "01K00000000000000000000RK1";
  it("is { id: <ULID> } and nothing else — the rule's name never travels in an op", () => {
    expect(ruleMetaOf({ _rule: { id }, status: "x" })).toEqual({ id });
    expect(ruleMetaOf({})).toBeNull();
    expect(ruleMetaOf(null)).toBeNull();
    expect(ruleMetaOf("x")).toBeNull();
    expect(ruleMetaOf({ _rule: null })).toBeNull();
    expect(ruleMetaOf({ _rule: [id, "x"] })).toBeNull();
    expect(ruleMetaOf({ _rule: { id: "not-a-ulid" } })).toBeNull();
    expect(ruleMetaOf({ _rule: { id: 5 } })).toBeNull();
    expect(ruleMetaOf({ _rule: {} })).toBeNull();
    // a name (or anything else) beside the id is not the marker: it is not carried
    expect(ruleMetaOf({ _rule: { id, name: "Route requests" } })).toBeNull();
    expect(ruleMetaOf({ _rule: { id, extra: true } })).toBeNull();
    expect(ruleMetaOf({ _rule: id })).toBeNull();
  });
});
