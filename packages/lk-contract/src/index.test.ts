import { describe, expect, it } from "vitest";
import {
  LK_CABINET_ROLES,
  LK_CONTRACT,
  LK_COUNTER_TOTAL_MAX,
  LK_COUNTERS,
  LK_DEVICE_SECRET_RE,
  LK_DRAWING_BY,
  LK_DRAWING_DOCUMENTS_MAX,
  LK_DRAWING_FOR_MAX,
  LK_DRAWING_PARTS_MAX,
  LK_DRAWING_SHEETS_MAX,
  LK_EVENT_KINDS,
  LK_EVENTS_MAX,
  LK_FILE_BODY_OVERHEAD,
  LK_FILE_NAME_MAX,
  LK_FILE_SLOTS,
  LK_FINDING_CANDIDATES_MAX,
  LK_FINDING_KEY_RE,
  LK_FINDING_SEVERITIES,
  LK_GRAPH_SUMMARY_MAX,
  LK_HELP_CANDIDATES_MAX,
  LK_HELP_RECENT_MAX,
  LK_HELP_TEXT_MAX,
  LK_IGNORE_REASONS,
  LK_L5X_HEAD_BYTES,
  LK_MACHINE_DONE_MAX,
  LK_MACHINE_OPEN_MAX,
  LK_MACHINE_PARTS_MAX,
  LK_MACHINE_PM_MAX,
  LK_MACHINE_REPLACED_MAX,
  LK_MACHINE_SWAPS_MAX,
  LK_MACHINE_WINDOW_DAYS,
  LK_MAP_FINDING_CODE_MAX,
  LK_MAP_GROUP_MAX,
  LK_MAP_GROUPS_MAX,
  LK_MAP_STATES,
  LK_READINESS_DETAIL_MAX,
  LK_READINESS_KEY_RE,
  LK_READINESS_MODULES_MAX,
  LK_READINESS_ROWS_MAX,
  LK_READINESS_STATUSES,
  LK_READS,
  LK_REQUEST_STATES,
  LK_STOP_CONTEXT_GRACE_MS,
  LK_ULID_RE,
  LkCounterEventSchema,
  LkDrawingPartsEventSchema,
  LkEventsEnvelopeSchema,
  LkFileMetaSchema,
  LkFindingClosedEventSchema,
  LkFindingOpenedEventSchema,
  LkHelloSchema,
  LkHelpRequestEventSchema,
  LkMachineAnswerSchema,
  LkMapStatusEventSchema,
  LkReadinessEventSchema,
  LkRunStateEventSchema,
  LkStopCauseEventSchema,
  lkJsonSchemas,
  lkMetaOf,
} from "./index.ts";

const ULID = "01K00000000000000000000000";

describe("lkMetaOf (contracts §146.6)", () => {
  it("reads {link: <ULID>} and nothing else", () => {
    expect(lkMetaOf({ _lk: { link: ULID } })).toEqual({ link: ULID });
    expect(lkMetaOf({ _lk: { link: ULID, name: "x" } })).toBeNull();
    expect(lkMetaOf({ _lk: { link: "not-a-ulid" } })).toBeNull();
    expect(lkMetaOf({ _lk: { link: 5 } })).toBeNull();
    expect(lkMetaOf({ _lk: [ULID] })).toBeNull();
    expect(lkMetaOf({ _lk: null })).toBeNull();
    expect(lkMetaOf({ _rule: { id: ULID } })).toBeNull();
    expect(lkMetaOf(null)).toBeNull();
    expect(lkMetaOf("x")).toBeNull();
  });
});

describe("the request schemas", () => {
  const hello = {
    contract: LK_CONTRACT,
    device_id: "6f1c2d3e-0000-4000-8000-000000000001",
    device_name: "Press 4",
    software: "1.37.0",
    sent_at: 1_700_000_000_000,
  };

  it("hello: the contract, an id of 8–64 [A-Za-z0-9-], a name of 1–80, software of 1–40", () => {
    expect(LkHelloSchema.safeParse(hello).success).toBe(true);
    expect(LkHelloSchema.safeParse({ ...hello, contract: "lk-contract/2" }).success).toBe(false);
    expect(LkHelloSchema.safeParse({ ...hello, device_id: "short" }).success).toBe(false);
    expect(LkHelloSchema.safeParse({ ...hello, device_id: "has space in it" }).success).toBe(false);
    expect(LkHelloSchema.safeParse({ ...hello, device_name: "" }).success).toBe(false);
    expect(LkHelloSchema.safeParse({ ...hello, device_name: "x".repeat(81) }).success).toBe(false);
    expect(LkHelloSchema.safeParse({ ...hello, software: "x".repeat(41) }).success).toBe(false);
    expect(LkHelloSchema.safeParse({ ...hello, sent_at: 1.5 }).success).toBe(false);
  });

  it("events: 1 to 100 events of any shape; each is judged on its own", () => {
    const env = { contract: LK_CONTRACT, device_id: hello.device_id, sent_at: 1, events: [1] };
    expect(LkEventsEnvelopeSchema.safeParse(env).success).toBe(true);
    expect(LkEventsEnvelopeSchema.safeParse({ ...env, events: [] }).success).toBe(false);
    const many = Array.from({ length: LK_EVENTS_MAX }, () => ({}));
    expect(LkEventsEnvelopeSchema.safeParse({ ...env, events: many }).success).toBe(true);
    expect(LkEventsEnvelopeSchema.safeParse({ ...env, events: [...many, {}] }).success).toBe(false);
  });

  it("run_state: a state of stopped | running and an id of 1–64 [A-Za-z0-9._:-]", () => {
    const ev = { event_id: "01K0:a.b_c-d", kind: "run_state", at: 5, state: "stopped" };
    expect(LkRunStateEventSchema.safeParse(ev).success).toBe(true);
    expect(LkRunStateEventSchema.safeParse({ ...ev, state: "idle" }).success).toBe(false);
    expect(LkRunStateEventSchema.safeParse({ ...ev, event_id: "" }).success).toBe(false);
    expect(LkRunStateEventSchema.safeParse({ ...ev, event_id: "a".repeat(65) }).success).toBe(
      false,
    );
    expect(LkRunStateEventSchema.safeParse({ ...ev, event_id: "a b" }).success).toBe(false);
  });

  it("run_state: a stopped may carry the device's most severe finding and a graph summary of 1–500; null is not an absent property; running takes them too and ignores them (contracts §181.3)", () => {
    const finding = {
      code: "expected_transition_missing",
      message: "The clamp never closed after the cycle start.",
      upstream: "Cycle start",
      downstream: "Clamp closed",
      candidates: ["Limit switch", "Cable"],
      check_first: "The limit switch",
    };
    const ev = { event_id: "01K0:stop", kind: "run_state", at: 5, state: "stopped" };
    const ok = (over: Record<string, unknown>) =>
      LkRunStateEventSchema.safeParse({ ...ev, ...over }).success;
    expect(LK_GRAPH_SUMMARY_MAX).toBe(500);
    expect(LK_STOP_CONTEXT_GRACE_MS).toBe(600_000);
    expect(ok({ finding, graph_summary: "between A → B" })).toBe(true);
    expect(ok({ finding })).toBe(true);
    expect(ok({ graph_summary: "between A → B" })).toBe(true);
    expect(ok({ state: "running", finding, graph_summary: "x" })).toBe(true);
    const parsed = LkRunStateEventSchema.parse({ ...ev, finding, graph_summary: "A → B" });
    expect(parsed.finding?.candidates).toEqual(["Limit switch", "Cable"]);
    expect(parsed.graph_summary).toBe("A → B");
    // the summary: 1–500
    expect(ok({ graph_summary: "x".repeat(LK_GRAPH_SUMMARY_MAX) })).toBe(true);
    expect(ok({ graph_summary: "x".repeat(LK_GRAPH_SUMMARY_MAX + 1) })).toBe(false);
    expect(ok({ graph_summary: "" })).toBe(false);
    // the finding is §149.1's object with its limits
    expect(ok({ finding: { ...finding, code: "" } })).toBe(false);
    expect(ok({ finding: { ...finding, message: "x".repeat(501) } })).toBe(false);
    expect(ok({ finding: { ...finding, upstream: "x".repeat(121) } })).toBe(false);
    expect(ok({ finding: { ...finding, check_first: "x".repeat(201) } })).toBe(false);
    expect(ok({ finding: { ...finding, candidates: ["a", "b", "c", "d", "e"] } })).toBe(true);
    expect(ok({ finding: { ...finding, candidates: ["a", "b", "c", "d", "e", "f"] } })).toBe(false);
    expect(ok({ finding: { ...finding, candidates: undefined } })).toBe(false);
    // null is never an absent property
    expect(ok({ finding: null })).toBe(false);
    expect(ok({ graph_summary: null })).toBe(false);
    for (const key of ["upstream", "downstream", "check_first"]) {
      expect(ok({ finding: { ...finding, [key]: null } }), key).toBe(false);
    }
  });

  it("stop_cause: a code of 1–64 and a text of 0–200 characters, an id and a time, nothing else needed (contracts §148)", () => {
    const ev = { event_id: "01K0:cause", kind: "stop_cause", at: 5, code: "F12", text: "Overtemp" };
    expect(LkStopCauseEventSchema.safeParse(ev).success).toBe(true);
    expect(LkStopCauseEventSchema.safeParse({ ...ev, text: "" }).success).toBe(true);
    expect(LkStopCauseEventSchema.safeParse({ ...ev, code: "x".repeat(64) }).success).toBe(true);
    expect(LkStopCauseEventSchema.safeParse({ ...ev, text: "x".repeat(200) }).success).toBe(true);
    expect(LkStopCauseEventSchema.safeParse({ ...ev, code: "" }).success).toBe(false);
    expect(LkStopCauseEventSchema.safeParse({ ...ev, code: "x".repeat(65) }).success).toBe(false);
    expect(LkStopCauseEventSchema.safeParse({ ...ev, text: "x".repeat(201) }).success).toBe(false);
    expect(LkStopCauseEventSchema.safeParse({ ...ev, code: 12 }).success).toBe(false);
    expect(LkStopCauseEventSchema.safeParse({ ...ev, text: undefined }).success).toBe(false);
    expect(LkStopCauseEventSchema.safeParse({ ...ev, kind: "run_state" }).success).toBe(false);
    expect(LkStopCauseEventSchema.safeParse({ ...ev, event_id: "a b" }).success).toBe(false);
    expect(LkStopCauseEventSchema.safeParse({ ...ev, at: -1 }).success).toBe(false);
  });

  it("help_request: a text of 0–500, an optional person and finding, at most 12 recent lines and 5 candidates; null is not an absent property (contracts §149)", () => {
    const finding = {
      code: "DOOR_OPEN",
      message: "Guard door is open",
      upstream: "Door switch",
      downstream: "Safety relay",
      candidates: ["Door switch", "Cable"],
      check_first: "The door latch",
    };
    const ev = {
      event_id: "01K0:help",
      kind: "help_request",
      at: 5,
      text: "chain off",
      person: "Ann",
      finding,
      recent: [{ at: 4, line: "Stopped" }],
    };
    const ok = (over: Record<string, unknown>) =>
      LkHelpRequestEventSchema.safeParse({ ...ev, ...over }).success;
    expect(LkHelpRequestEventSchema.safeParse(ev).success).toBe(true);
    // the smallest call: no person, no finding, no lines, no text
    const { person: _p, finding: _f, ...bare } = ev;
    expect(LkHelpRequestEventSchema.safeParse({ ...bare, text: "", recent: [] }).success).toBe(
      true,
    );
    expect(LK_HELP_TEXT_MAX).toBe(500);
    expect(ok({ text: "x".repeat(LK_HELP_TEXT_MAX) })).toBe(true);
    expect(ok({ text: "x".repeat(LK_HELP_TEXT_MAX + 1) })).toBe(false);
    expect(ok({ text: undefined })).toBe(false);
    expect(ok({ person: "x".repeat(60) })).toBe(true);
    expect(ok({ person: "x".repeat(61) })).toBe(false);
    expect(ok({ person: "" })).toBe(false);
    // `null` is refused for every optional property, never taken for absent
    expect(ok({ person: null })).toBe(false);
    expect(ok({ finding: null })).toBe(false);
    // the graph summary (contracts §181.3): 1–500, null refused
    expect(ok({ graph_summary: "between A → B" })).toBe(true);
    expect(ok({ graph_summary: "x".repeat(LK_GRAPH_SUMMARY_MAX) })).toBe(true);
    expect(ok({ graph_summary: "x".repeat(LK_GRAPH_SUMMARY_MAX + 1) })).toBe(false);
    expect(ok({ graph_summary: "" })).toBe(false);
    expect(ok({ graph_summary: null })).toBe(false);
    for (const key of ["upstream", "downstream", "check_first"]) {
      expect(ok({ finding: { ...finding, [key]: null } }), key).toBe(false);
      expect(ok({ finding: { ...finding, [key]: "" } }), key).toBe(false);
      const { [key]: _left, ...without } = finding as Record<string, unknown>;
      expect(ok({ finding: without }), key).toBe(true);
    }
    // the finding's limits
    expect(ok({ finding: { ...finding, code: "" } })).toBe(false);
    expect(ok({ finding: { ...finding, code: "x".repeat(65) } })).toBe(false);
    expect(ok({ finding: { ...finding, message: "" } })).toBe(false);
    expect(ok({ finding: { ...finding, message: "x".repeat(501) } })).toBe(false);
    expect(ok({ finding: { ...finding, upstream: "x".repeat(121) } })).toBe(false);
    expect(ok({ finding: { ...finding, check_first: "x".repeat(201) } })).toBe(false);
    expect(ok({ finding: { ...finding, check_first: "x".repeat(200) } })).toBe(true);
    const many = (n: number) => Array.from({ length: n }, (_, i) => `Area ${i}`);
    expect(ok({ finding: { ...finding, candidates: many(LK_HELP_CANDIDATES_MAX) } })).toBe(true);
    expect(ok({ finding: { ...finding, candidates: many(LK_HELP_CANDIDATES_MAX + 1) } })).toBe(
      false,
    );
    expect(ok({ finding: { ...finding, candidates: [""] } })).toBe(false);
    expect(ok({ finding: { ...finding, candidates: ["x".repeat(121)] } })).toBe(false);
    expect(ok({ finding: { ...finding, candidates: undefined } })).toBe(false);
    // the last events: 12 at most, each with a time and a line of 1–200
    const lines = (n: number) => Array.from({ length: n }, (_, i) => ({ at: i, line: `L${i}` }));
    expect(ok({ recent: lines(LK_HELP_RECENT_MAX) })).toBe(true);
    expect(ok({ recent: lines(LK_HELP_RECENT_MAX + 1) })).toBe(false);
    expect(ok({ recent: [{ at: 1, line: "" }] })).toBe(false);
    expect(ok({ recent: [{ at: 1, line: "x".repeat(201) }] })).toBe(false);
    expect(ok({ recent: [{ at: -1, line: "x" }] })).toBe(false);
    expect(ok({ recent: [{ line: "x" }] })).toBe(false);
    expect(ok({ recent: undefined })).toBe(false);
    // the envelope
    expect(ok({ kind: "stop_cause" })).toBe(false);
    expect(ok({ event_id: "a b" })).toBe(false);
    expect(ok({ at: 1.5 })).toBe(false);
  });

  it("counter: run_seconds or cycles with an integer total of 0 to 10^12, nothing else needed; a fraction, a negative, null or another counter is refused (contracts §150)", () => {
    const ev = {
      event_id: "01K0:counter",
      kind: "counter",
      at: 5,
      counter: "run_seconds",
      total: 7200,
    };
    const ok = (over: Record<string, unknown>) =>
      LkCounterEventSchema.safeParse({ ...ev, ...over }).success;
    expect([...LK_COUNTERS]).toEqual(["run_seconds", "cycles"]);
    expect(LK_COUNTER_TOTAL_MAX).toBe(10 ** 12);
    expect(LkCounterEventSchema.safeParse(ev).success).toBe(true);
    expect(ok({ counter: "cycles" })).toBe(true);
    expect(ok({ total: 0 })).toBe(true);
    expect(ok({ total: LK_COUNTER_TOTAL_MAX })).toBe(true);
    expect(ok({ total: LK_COUNTER_TOTAL_MAX + 1 })).toBe(false);
    expect(ok({ total: -1 })).toBe(false);
    expect(ok({ total: 1.5 })).toBe(false);
    expect(ok({ total: Number.NaN })).toBe(false);
    expect(ok({ total: Number.POSITIVE_INFINITY })).toBe(false);
    expect(ok({ total: "7200" })).toBe(false);
    expect(ok({ total: null })).toBe(false);
    expect(ok({ total: undefined })).toBe(false);
    expect(ok({ counter: "hours" })).toBe(false);
    expect(ok({ counter: undefined })).toBe(false);
    expect(ok({ kind: "stop_cause" })).toBe(false);
    expect(ok({ event_id: "a b" })).toBe(false);
    expect(ok({ at: 1.5 })).toBe(false);
    expect(ok({ at: -1 })).toBe(false);
  });

  it("finding_opened: a key, a code, a severity, a message and candidates are required; subject, upstream, downstream and check_first are optional; null is not an absent property (contracts §151)", () => {
    const ev = {
      event_id: "01K0:finding",
      kind: "finding_opened",
      at: 5,
      key: "f1:0123456789abcdef0123",
      code: "expected_transition_missing",
      severity: "warning",
      message: "The clamp never closed after the cycle start.",
      candidates: [],
    };
    const ok = (over: Record<string, unknown>) =>
      LkFindingOpenedEventSchema.safeParse({ ...ev, ...over }).success;
    expect([...LK_FINDING_SEVERITIES]).toEqual(["warning", "critical"]);
    expect(LK_FINDING_CANDIDATES_MAX).toBe(5);
    expect(LkFindingOpenedEventSchema.safeParse(ev).success).toBe(true);
    expect(
      ok({
        severity: "critical",
        subject: "Clamp closed LS",
        upstream: "Cycle start",
        downstream: "Clamp closed",
        candidates: ["a", "b", "c", "d", "e"],
        check_first: "The limit switch on the clamp.",
      }),
    ).toBe(true);
    // the key: 1-64 of A-Za-z0-9._:-
    expect(LK_FINDING_KEY_RE.test("f1:0123456789abcdef0123")).toBe(true);
    expect(ok({ key: "k".repeat(64) })).toBe(true);
    expect(ok({ key: "k".repeat(65) })).toBe(false);
    expect(ok({ key: "" })).toBe(false);
    expect(ok({ key: "has space" })).toBe(false);
    expect(ok({ key: "a/b" })).toBe(false);
    expect(ok({ key: undefined })).toBe(false);
    // limits
    expect(ok({ code: "c".repeat(64) })).toBe(true);
    expect(ok({ code: "c".repeat(65) })).toBe(false);
    expect(ok({ code: "" })).toBe(false);
    expect(ok({ message: "m".repeat(500) })).toBe(true);
    expect(ok({ message: "m".repeat(501) })).toBe(false);
    expect(ok({ message: "" })).toBe(false);
    expect(ok({ subject: "s".repeat(120) })).toBe(true);
    expect(ok({ subject: "s".repeat(121) })).toBe(false);
    expect(ok({ subject: "" })).toBe(false);
    expect(ok({ upstream: "u".repeat(121) })).toBe(false);
    expect(ok({ downstream: "" })).toBe(false);
    expect(ok({ check_first: "c".repeat(200) })).toBe(true);
    expect(ok({ check_first: "c".repeat(201) })).toBe(false);
    // the graph summary (contracts §181.3): optional, 1–500
    expect(ok({ graph_summary: "g".repeat(500) })).toBe(true);
    expect(ok({ graph_summary: "g".repeat(501) })).toBe(false);
    expect(ok({ graph_summary: "" })).toBe(false);
    expect(ok({ candidates: ["a", "b", "c", "d", "e", "f"] })).toBe(false);
    expect(ok({ candidates: [""] })).toBe(false);
    expect(ok({ candidates: ["c".repeat(121)] })).toBe(false);
    expect(ok({ candidates: undefined })).toBe(false);
    // severity: warning | critical only (the others never travel)
    expect(ok({ severity: "info" })).toBe(false);
    expect(ok({ severity: undefined })).toBe(false);
    // null is never an absent property
    for (const name of ["subject", "upstream", "downstream", "check_first", "graph_summary"]) {
      expect(ok({ [name]: null }), name).toBe(false);
    }
    expect(ok({ candidates: null })).toBe(false);
    expect(ok({ kind: "finding_closed" })).toBe(false);
    expect(ok({ event_id: "a b" })).toBe(false);
    expect(ok({ at: 1.5 })).toBe(false);
    expect(ok({ at: -1 })).toBe(false);
  });

  it("finding_closed: an id, a time and a key, nothing else needed (contracts §151)", () => {
    const ev = { event_id: "01K0:closed", kind: "finding_closed", at: 9, key: "f1:abc" };
    const ok = (over: Record<string, unknown>) =>
      LkFindingClosedEventSchema.safeParse({ ...ev, ...over }).success;
    expect(LkFindingClosedEventSchema.safeParse(ev).success).toBe(true);
    expect(ok({ key: "" })).toBe(false);
    expect(ok({ key: "a b" })).toBe(false);
    expect(ok({ key: "k".repeat(65) })).toBe(false);
    expect(ok({ key: undefined })).toBe(false);
    expect(ok({ key: null })).toBe(false);
    expect(ok({ kind: "finding_opened" })).toBe(false);
    expect(ok({ event_id: "a b" })).toBe(false);
    expect(ok({ at: 1.5 })).toBe(false);
    expect(ok({ at: undefined })).toBe(false);
  });

  it("file_meta: a slot, a name, a sha256, a size and two times; the contract, a slot and a lower-case sha256 are exact (contracts §152.1)", () => {
    const meta = {
      contract: LK_CONTRACT,
      device_id: "6f1c2d3e-5a4b-4c3d-8e9f-0a1b2c3d4e5f",
      sent_at: 1_760_000_000_000,
      slot: "program",
      file_name: "program.L5X",
      sha256: "a".repeat(64),
      size: 1234,
      taken_at: 1_759_999_000_000,
    };
    const ok = (over: Record<string, unknown>) =>
      LkFileMetaSchema.safeParse({ ...meta, ...over }).success;
    expect(LkFileMetaSchema.safeParse(meta).success).toBe(true);
    expect(ok({ slot: "hmi" })).toBe(true);
    expect(ok({ slot: "drive" })).toBe(false);
    expect(ok({ slot: "Program" })).toBe(false);
    expect(ok({ slot: undefined })).toBe(false);
    expect(ok({ contract: "lk-contract/2" })).toBe(false);
    expect(ok({ file_name: "n".repeat(LK_FILE_NAME_MAX) })).toBe(true);
    expect(ok({ file_name: "n".repeat(LK_FILE_NAME_MAX + 1) })).toBe(false);
    expect(ok({ file_name: "" })).toBe(false);
    expect(ok({ file_name: "a/b.L5X" })).toBe(false);
    expect(ok({ file_name: "a\\b.L5X" })).toBe(false);
    expect(ok({ file_name: "with space.L5X" })).toBe(true);
    expect(ok({ sha256: "A".repeat(64) })).toBe(false);
    expect(ok({ sha256: "a".repeat(63) })).toBe(false);
    expect(ok({ sha256: "g".repeat(64) })).toBe(false);
    expect(ok({ size: 0 })).toBe(false);
    expect(ok({ size: 1.5 })).toBe(false);
    expect(ok({ size: "12" })).toBe(false);
    expect(ok({ size: null })).toBe(false);
    expect(ok({ taken_at: -1 })).toBe(false);
    expect(ok({ taken_at: 1.5 })).toBe(false);
    expect(ok({ taken_at: undefined })).toBe(false);
    expect(ok({ sent_at: undefined })).toBe(false);
    expect(ok({ device_id: "short" })).toBe(false);
    expect([...LK_FILE_SLOTS]).toEqual(["program", "hmi"]);
    expect(LK_L5X_HEAD_BYTES).toBe(4096);
    expect(LK_FILE_BODY_OVERHEAD).toBe(64 * 1024);
  });

  it("readiness: 1–12 rows with unique keys, a status of four, a detail of 0–200, an optional cabinet of at most 40 modules; null is not an absent property; a device-screen property is stripped (contracts §181.1)", () => {
    const row = (key: string, over: Record<string, unknown> = {}) => ({
      key,
      label: "PLC program",
      status: "saved",
      at: 1_760_000_000_000,
      detail: "program.L5X, 1.2 MB",
      ...over,
    });
    const module = (name: string, over: Record<string, unknown> = {}) => ({
      name,
      catalog: "1734-IB8",
      revision: "3.1",
      slot: "slot 2",
      role: "io",
      ...over,
    });
    const cabinet = {
      counts: { controller: 1, io: 2, drive: 0, comm: 1, other: 0 },
      modules: [module("L1", { catalog: "1769-L33ER", role: "controller" }), module("In_0")],
      more: 0,
    };
    const ev = {
      event_id: "01K0:ready",
      kind: "readiness",
      at: 9,
      rows: [row("program"), row("hmi", { status: "stale" })],
      cabinet,
    };
    const ok = (over: Record<string, unknown>) =>
      LkReadinessEventSchema.safeParse({ ...ev, ...over }).success;
    expect(LkReadinessEventSchema.safeParse(ev).success).toBe(true);
    // no cabinet is a snapshot too (no program kept, or not a PLC machine); a row needs no date
    expect(ok({ cabinet: undefined })).toBe(true);
    expect(ok({ rows: [row("drive", { at: undefined, status: "unknown", detail: "" })] })).toBe(
      true,
    );
    expect(LK_READINESS_ROWS_MAX).toBe(12);
    expect(LK_READINESS_MODULES_MAX).toBe(40);
    expect(LK_READINESS_DETAIL_MAX).toBe(200);
    expect([...LK_READINESS_STATUSES]).toEqual(["saved", "stale", "missing", "unknown"]);
    expect([...LK_CABINET_ROLES]).toEqual(["controller", "io", "drive", "comm", "other"]);
    // the rows: 1 to 12, keys unique, each in its alphabet
    expect(ok({ rows: [] })).toBe(false);
    const twelve = Array.from({ length: 12 }, (_, i) => row(`k${i}`));
    expect(ok({ rows: twelve })).toBe(true);
    expect(ok({ rows: [...twelve, row("k12")] })).toBe(false);
    expect(ok({ rows: [row("program"), row("program", { status: "missing" })] })).toBe(false);
    for (const key of ["", "Program", "a-b", "a b", "k".repeat(33)]) {
      expect(ok({ rows: [row(key)] })).toBe(false);
    }
    expect(LK_READINESS_KEY_RE.test("recording_2")).toBe(true);
    expect(ok({ rows: [row("k".repeat(32))] })).toBe(true);
    // a row: label 1–60, a status of the four, a detail of at most 200, an integer date, no null
    expect(ok({ rows: [row("p", { label: "" })] })).toBe(false);
    expect(ok({ rows: [row("p", { label: "L".repeat(61) })] })).toBe(false);
    expect(ok({ rows: [row("p", { label: "L".repeat(60) })] })).toBe(true);
    expect(ok({ rows: [row("p", { status: "ok" })] })).toBe(false);
    expect(ok({ rows: [row("p", { status: "Saved" })] })).toBe(false);
    expect(ok({ rows: [row("p", { status: null })] })).toBe(false);
    expect(ok({ rows: [row("p", { detail: "d".repeat(201) })] })).toBe(false);
    expect(ok({ rows: [row("p", { detail: "d".repeat(200) })] })).toBe(true);
    expect(ok({ rows: [row("p", { detail: undefined })] })).toBe(false);
    expect(ok({ rows: [row("p", { at: null })] })).toBe(false);
    expect(ok({ rows: [row("p", { at: 1.5 })] })).toBe(false);
    expect(ok({ rows: [row("p", { at: -1 })] })).toBe(false);
    // the cabinet: counts of 0–9999 (all five), at most 40 modules, a role of the five, null refused
    expect(ok({ cabinet: null })).toBe(false);
    expect(ok({ cabinet: { ...cabinet, more: 9999 } })).toBe(true);
    expect(ok({ cabinet: { ...cabinet, more: 10000 } })).toBe(false);
    expect(ok({ cabinet: { ...cabinet, more: -1 } })).toBe(false);
    expect(ok({ cabinet: { ...cabinet, more: 1.5 } })).toBe(false);
    expect(ok({ cabinet: { ...cabinet, more: undefined } })).toBe(false);
    expect(ok({ cabinet: { ...cabinet, counts: { ...cabinet.counts, io: 10000 } } })).toBe(false);
    expect(ok({ cabinet: { ...cabinet, counts: { controller: 1, io: 2 } } })).toBe(false);
    const forty = Array.from({ length: 40 }, (_, i) => module(`M${i}`));
    expect(ok({ cabinet: { ...cabinet, modules: forty } })).toBe(true);
    expect(ok({ cabinet: { ...cabinet, modules: [...forty, module("M40")] } })).toBe(false);
    expect(ok({ cabinet: { ...cabinet, modules: [] } })).toBe(true);
    for (const bad of [
      { name: "" },
      { name: "n".repeat(81) },
      { catalog: "c".repeat(65) },
      { revision: "" },
      { revision: "r".repeat(17) },
      { slot: "" },
      { slot: "s".repeat(61) },
      { role: "motor" },
      { role: null },
      { catalog: null },
    ]) {
      expect(ok({ cabinet: { ...cabinet, modules: [module("M", bad)] } })).toBe(false);
    }
    // an empty catalog is allowed, revision and slot may be absent
    expect(
      ok({
        cabinet: {
          ...cabinet,
          modules: [module("M", { catalog: "", revision: undefined, slot: undefined })],
        },
      }),
    ).toBe(true);
    expect(ok({ cabinet: { ...cabinet, modules: [module("n".repeat(80))] } })).toBe(true);
    // the envelope of every event
    expect(ok({ kind: "map_status" })).toBe(false);
    expect(ok({ event_id: "a b" })).toBe(false);
    expect(ok({ at: 1.5 })).toBe(false);
    expect(ok({ at: undefined })).toBe(false);
    // the device's screens do not travel: a `todo` on a row is dropped, not kept
    const parsed = LkReadinessEventSchema.parse({
      ...ev,
      rows: [{ ...row("program"), todo: "Load the program on the Program tab." }],
    });
    expect(parsed.rows[0]).toEqual(row("program"));
  });

  it("map_status: 0–30 groups with unique names, a state of three, 0–9999 signals, an optional finding code, a count of the rest; null is not an absent property (contracts §181.2)", () => {
    const group = (name: string, over: Record<string, unknown> = {}) => ({
      group: name,
      state: "ok",
      signals: 4,
      ...over,
    });
    const ev = {
      event_id: "01K0:map",
      kind: "map_status",
      at: 9,
      groups: [
        group("Gate 2", { state: "finding", signals: 7, finding_code: "no_motion" }),
        group("Infeed", { state: "drift" }),
        group("Capper"),
      ],
      more: 0,
    };
    const ok = (over: Record<string, unknown>) =>
      LkMapStatusEventSchema.safeParse({ ...ev, ...over }).success;
    expect(LkMapStatusEventSchema.safeParse(ev).success).toBe(true);
    expect(LK_MAP_GROUPS_MAX).toBe(30);
    expect(LK_MAP_GROUP_MAX).toBe(80);
    expect(LK_MAP_FINDING_CODE_MAX).toBe(64);
    expect([...LK_MAP_STATES]).toEqual(["ok", "drift", "finding"]);
    // no mechanism named is a snapshot too
    expect(ok({ groups: [] })).toBe(true);
    // 30 groups, not 31; names unique, and different only by case is another name (the id is the name)
    const thirty = Array.from({ length: 30 }, (_, i) => group(`G${i}`));
    expect(ok({ groups: thirty })).toBe(true);
    expect(ok({ groups: [...thirty, group("G30")] })).toBe(false);
    expect(ok({ groups: [group("Gate 2"), group("Gate 2", { state: "drift" })] })).toBe(false);
    expect(ok({ groups: [group("Gate 2"), group("gate 2")] })).toBe(true);
    // a group: a name of 1–80, a state of the three, signals of 0–9999, a code of 1–64
    expect(ok({ groups: [group("")] })).toBe(false);
    expect(ok({ groups: [group("g".repeat(80))] })).toBe(true);
    expect(ok({ groups: [group("g".repeat(81))] })).toBe(false);
    for (const state of ["fault", "Ok", "", null]) {
      expect(ok({ groups: [group("G", { state })] })).toBe(false);
    }
    expect(ok({ groups: [group("G", { signals: 0 })] })).toBe(true);
    expect(ok({ groups: [group("G", { signals: 9999 })] })).toBe(true);
    for (const signals of [10000, -1, 1.5, null, undefined]) {
      expect(ok({ groups: [group("G", { signals })] })).toBe(false);
    }
    expect(ok({ groups: [group("G", { state: "finding", finding_code: "c".repeat(64) })] })).toBe(
      true,
    );
    expect(ok({ groups: [group("G", { finding_code: "c".repeat(65) })] })).toBe(false);
    expect(ok({ groups: [group("G", { finding_code: "" })] })).toBe(false);
    expect(ok({ groups: [group("G", { finding_code: null })] })).toBe(false);
    // the rest: required, an integer of 0–9999
    expect(ok({ more: 9999 })).toBe(true);
    for (const more of [10000, -1, 1.5, null, undefined]) expect(ok({ more })).toBe(false);
    expect(ok({ groups: null })).toBe(false);
    expect(ok({ groups: undefined })).toBe(false);
    // the envelope of every event, and the kind is its own
    expect(ok({ kind: "readiness" })).toBe(false);
    expect(ok({ event_id: "a b" })).toBe(false);
    expect(ok({ at: 1.5 })).toBe(false);
    expect(ok({ at: undefined })).toBe(false);
    // what the model holds does not travel: an edge or a signal list on a group is dropped
    const parsed = LkMapStatusEventSchema.parse({
      ...ev,
      groups: [{ ...group("Gate 2"), signals_list: ["PE_1"], edges: [["A", "B"]] }],
    });
    expect(parsed.groups[0]).toEqual(group("Gate 2"));
  });

  it("drawing_parts: documents 1–8, parts 0–100 with a number, 1–12 refs, 1–8 sheets, a count of the rest; a repeated number by codeKey, an unknown or missing doc, parts with no drawing and null are refused (contracts §189.1)", () => {
    const doc = (key: string, over: Record<string, unknown> = {}) => ({
      key,
      title: `Drawing ${key}`,
      ...over,
    });
    const part = (catalog: string, over: Record<string, unknown> = {}) => ({
      catalog,
      for: [{ ref: "TS1" }],
      more_for: 0,
      sheets: [{ sheet: 4 }],
      by: "text",
      checked: false,
      uncertain: false,
      ...over,
    });
    const ev = {
      event_id: "dp1:abc",
      kind: "drawing_parts",
      at: 9,
      drawing: { documents: [doc("main", { revision: "C", date: "2026-10-30" })] },
      parts: [
        part("E5CC-QX3A5M-000", {
          maker: "Omron",
          words: "temperature controller",
          for: [{ ref: "TS1", kind: "temperature controller" }, { ref: "TS2" }],
          more_for: 6,
          sheets: [{ sheet: 4 }, { sheet: 5 }],
          by: "person",
          checked: true,
        }),
        part("FNQ-R-3", { uncertain: true, by: "ai" }),
      ],
      more: 0,
      without_number: 2,
    };
    const ok = (over: Record<string, unknown>) =>
      LkDrawingPartsEventSchema.safeParse({ ...ev, ...over }).success;
    const okPart = (over: Record<string, unknown>) => ok({ parts: [part("X1", over)] });
    expect(LkDrawingPartsEventSchema.safeParse(ev).success).toBe(true);
    expect(LK_DRAWING_DOCUMENTS_MAX).toBe(8);
    expect(LK_DRAWING_PARTS_MAX).toBe(100);
    expect(LK_DRAWING_FOR_MAX).toBe(12);
    expect(LK_DRAWING_SHEETS_MAX).toBe(8);
    expect([...LK_DRAWING_BY]).toEqual(["person", "text", "ai"]);
    // the drawing removed: no `drawing`, no parts, both counts 0
    const gone = {
      event_id: "dp1:x",
      kind: "drawing_parts",
      at: 9,
      parts: [],
      more: 0,
      without_number: 0,
    };
    expect(LkDrawingPartsEventSchema.safeParse(gone).success).toBe(true);
    expect(LkDrawingPartsEventSchema.safeParse({ ...gone, parts: [part("A")] }).success).toBe(
      false,
    );
    expect(LkDrawingPartsEventSchema.safeParse({ ...gone, more: 1 }).success).toBe(false);
    expect(LkDrawingPartsEventSchema.safeParse({ ...gone, without_number: 1 }).success).toBe(false);
    expect(LkDrawingPartsEventSchema.safeParse({ ...gone, drawing: null }).success).toBe(false);
    // a drawing with no item is a snapshot too
    expect(ok({ parts: [] })).toBe(true);
    // documents: 1–8, keys 1–64 and unique, title 1–120, revision and date 1–20 or left out
    const docs = (n: number) => Array.from({ length: n }, (_, i) => doc(`d${i}`));
    expect(ok({ drawing: { documents: [] } })).toBe(false);
    expect(ok({ drawing: { documents: docs(8) }, parts: [] })).toBe(true);
    expect(ok({ drawing: { documents: docs(9) }, parts: [] })).toBe(false);
    expect(ok({ drawing: { documents: [doc("a"), doc("a")] }, parts: [] })).toBe(false);
    expect(ok({ drawing: { documents: [doc("k".repeat(64))] }, parts: [] })).toBe(true);
    for (const bad of [
      doc(""),
      doc("k".repeat(65)),
      doc("a", { title: "" }),
      doc("a", { title: "t".repeat(121) }),
      doc("a", { revision: "" }),
      doc("a", { revision: "r".repeat(21) }),
      doc("a", { date: "" }),
      doc("a", { date: "d".repeat(21) }),
      doc("a", { revision: null }),
    ]) {
      expect(ok({ drawing: { documents: [bad] }, parts: [] })).toBe(false);
    }
    expect(
      ok({
        drawing: {
          documents: [
            doc("a", { title: "t".repeat(120), revision: "r".repeat(20), date: "d".repeat(20) }),
          ],
        },
        parts: [],
      }),
    ).toBe(true);
    // parts: 0–100
    const hundred = Array.from({ length: 100 }, (_, i) => part(`N${i}`));
    expect(ok({ parts: hundred })).toBe(true);
    expect(ok({ parts: [...hundred, part("N100")] })).toBe(false);
    expect(ok({ parts: null })).toBe(false);
    // catalog 1–64, maker 1–60, words 1–200, optional ones never null
    expect(okPart({ catalog: "" })).toBe(false);
    expect(ok({ parts: [part("c".repeat(64))] })).toBe(true);
    expect(ok({ parts: [part("c".repeat(65))] })).toBe(false);
    expect(okPart({ maker: "m".repeat(60) })).toBe(true);
    for (const maker of ["", "m".repeat(61), null]) expect(okPart({ maker })).toBe(false);
    expect(okPart({ words: "w".repeat(200) })).toBe(true);
    for (const words of ["", "w".repeat(201), null]) expect(okPart({ words })).toBe(false);
    // for: 1–12 refs of 1–32, a kind of 1–40; more_for 0–9999
    const refs = (n: number) => Array.from({ length: n }, (_, i) => ({ ref: `R${i}` }));
    expect(okPart({ for: refs(12) })).toBe(true);
    expect(okPart({ for: refs(13) })).toBe(false);
    expect(okPart({ for: [] })).toBe(false);
    expect(okPart({ for: [{ ref: "r".repeat(32), kind: "k".repeat(40) }] })).toBe(true);
    for (const bad of [
      { ref: "" },
      { ref: "r".repeat(33) },
      { ref: "A", kind: "" },
      { ref: "A", kind: "k".repeat(41) },
      { ref: "A", kind: null },
    ]) {
      expect(okPart({ for: [bad] })).toBe(false);
    }
    expect(okPart({ more_for: 9999 })).toBe(true);
    for (const more_for of [10000, -1, 1.5, null, undefined])
      expect(okPart({ more_for })).toBe(false);
    // sheets: 1–8 of 1–9999
    const sheets = (n: number) => Array.from({ length: n }, (_, i) => ({ sheet: i + 1 }));
    expect(okPart({ sheets: sheets(8) })).toBe(true);
    expect(okPart({ sheets: sheets(9) })).toBe(false);
    expect(okPart({ sheets: [] })).toBe(false);
    expect(okPart({ sheets: [{ sheet: 9999 }] })).toBe(true);
    for (const sheet of [0, 10000, 1.5, null, undefined])
      expect(okPart({ sheets: [{ sheet }] })).toBe(false);
    // by: three words; checked and uncertain are booleans
    for (const by of ["person", "text", "ai"]) expect(okPart({ by })).toBe(true);
    for (const by of ["Person", "", "machine", null, undefined]) expect(okPart({ by })).toBe(false);
    for (const flag of ["checked", "uncertain"]) {
      expect(okPart({ [flag]: null })).toBe(false);
      expect(okPart({ [flag]: undefined })).toBe(false);
      expect(okPart({ [flag]: "true" })).toBe(false);
    }
    // the counts: required integers of 0–9999
    for (const key of ["more", "without_number"]) {
      expect(ok({ [key]: 9999 })).toBe(true);
      for (const v of [10000, -1, 1.5, null, undefined]) expect(ok({ [key]: v })).toBe(false);
    }
    // one item per number: equal by codeKey (trimmed, any case) is refused; a different number is not
    expect(ok({ parts: [part("e5cc-1"), part("  E5CC-1 ")] })).toBe(false);
    expect(ok({ parts: [part("E5CC-1"), part("E5CC-2")] })).toBe(true);
    // doc: a key of the documents; with two or more documents every sheet names one
    expect(okPart({ sheets: [{ doc: "main", sheet: 1 }] })).toBe(true);
    expect(ok({ parts: [part("X1", { sheets: [{ doc: "main", sheet: 1 }] })] })).toBe(true);
    expect(ok({ parts: [part("X1", { sheets: [{ doc: "other", sheet: 1 }] })] })).toBe(false);
    const two = { documents: [doc("main"), doc("aux")] };
    expect(ok({ drawing: two, parts: [part("X1")] })).toBe(false);
    expect(
      ok({
        drawing: two,
        parts: [part("X1", { sheets: [{ doc: "aux", sheet: 2 }, { sheet: 3 }] })],
      }),
    ).toBe(false);
    expect(
      ok({
        drawing: two,
        parts: [
          part("X1", {
            sheets: [
              { doc: "aux", sheet: 2 },
              { doc: "main", sheet: 3 },
            ],
          }),
        ],
      }),
    ).toBe(true);
    // the envelope of every event, and the kind is its own
    expect(ok({ kind: "map_status" })).toBe(false);
    expect(ok({ event_id: "a b" })).toBe(false);
    expect(ok({ at: 1.5 })).toBe(false);
    // what the device keeps does not travel: a zone or a row key on a part is dropped
    const parsed = LkDrawingPartsEventSchema.parse({
      ...ev,
      parts: [{ ...part("X1"), zone: "B3", key: "row1" }],
    });
    expect(parsed.parts[0]).toEqual(part("X1"));
    // accepted since wiring-parts-2: the kind is in LK_EVENT_KINDS
    expect((LK_EVENT_KINDS as readonly string[]).includes("drawing_parts")).toBe(true);
  });

  it("the kinds are run_state, stop_cause, help_request, counter, finding_opened, finding_closed, readiness, map_status and drawing_parts; no_stop, meter_gone, no_finding and stale_snapshot are ignore reasons; the request states are those of §149.4", () => {
    expect([...LK_EVENT_KINDS]).toEqual([
      "run_state",
      "stop_cause",
      "help_request",
      "counter",
      "finding_opened",
      "finding_closed",
      "readiness",
      "map_status",
      "drawing_parts",
    ]);
    expect(LK_IGNORE_REASONS).toContain("no_stop");
    expect(LK_IGNORE_REASONS).toContain("meter_gone");
    expect(LK_IGNORE_REASONS).toContain("no_finding");
    expect(LK_IGNORE_REASONS).toContain("stale_snapshot");
    expect([...LK_REQUEST_STATES]).toEqual([
      "new",
      "accepted",
      "in_progress",
      "done",
      "rejected",
      "gone",
    ]);
    expect(LK_ULID_RE.test("01K00000000000000000000000")).toBe(true);
    expect(LK_ULID_RE.test("01k00000000000000000000000")).toBe(false);
    expect(LK_ULID_RE.test("not-a-ulid")).toBe(false);
  });

  it("the device secret is lkdev_ + 43 url-safe characters", () => {
    expect(LK_DEVICE_SECRET_RE.test(`lkdev_${"a".repeat(43)}`)).toBe(true);
    expect(LK_DEVICE_SECRET_RE.test(`lkdev_${"a".repeat(42)}`)).toBe(false);
    expect(LK_DEVICE_SECRET_RE.test(`lkup_${"a".repeat(43)}`)).toBe(false);
  });
});

describe("lkJsonSchemas", () => {
  it("is JSON Schema 2020-12 of the request bodies, with the contract as a constant", () => {
    const schemas = lkJsonSchemas();
    for (const schema of Object.values(schemas)) {
      expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      expect(schema.type).toBe("object");
    }
    const props = schemas.hello.properties as Record<string, Record<string, unknown>>;
    expect(props.contract?.const).toBe(LK_CONTRACT);
    const events = schemas.events.properties as Record<string, Record<string, unknown>>;
    expect(events.events?.maxItems).toBe(LK_EVENTS_MAX);
    expect(events.events?.minItems).toBe(1);
  });

  it("describes run_state exactly: four required properties, an optional finding (the help_request's object) and a graph summary of 1–500, nothing else allowed (contracts §181.3)", () => {
    const schema = lkJsonSchemas().run_state;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect([...(schema.required as string[])].sort()).toEqual(["at", "event_id", "kind", "state"]);
    expect(schema.additionalProperties).toBe(false);
    const props = schema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(props).sort()).toEqual([
      "at",
      "event_id",
      "finding",
      "graph_summary",
      "kind",
      "state",
    ]);
    expect(props.kind?.const).toBe("run_state");
    expect(props.state).toMatchObject({ type: "string", enum: ["stopped", "running"] });
    expect(props.graph_summary).toMatchObject({ type: "string", minLength: 1, maxLength: 500 });
    // the finding is the object of a help_request, to the letter
    const finding = props.finding as Record<string, unknown>;
    expect(finding).toEqual(
      (lkJsonSchemas().help_request.properties as Record<string, unknown>).finding,
    );
    expect(finding.additionalProperties).toBe(false);
    expect([...(finding.required as string[])].sort()).toEqual(["candidates", "code", "message"]);
    const fp = finding.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(fp).sort()).toEqual([
      "candidates",
      "check_first",
      "code",
      "downstream",
      "message",
      "upstream",
    ]);
    expect(fp.candidates).toMatchObject({ type: "array", maxItems: 5 });
  });

  it("describes stop_cause exactly: five required properties, a code of 1–64, a text of 0–200, the kind a constant (contracts §148)", () => {
    const schema = lkJsonSchemas().stop_cause;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect([...(schema.required as string[])].sort()).toEqual([
      "at",
      "code",
      "event_id",
      "kind",
      "text",
    ]);
    const props = schema.properties as Record<string, Record<string, unknown>>;
    expect(props.kind?.const).toBe("stop_cause");
    expect(props.code).toMatchObject({ type: "string", minLength: 1, maxLength: 64 });
    expect(props.text).toMatchObject({ type: "string", maxLength: 200 });
    expect(props.text?.minLength).toBeUndefined();
    expect(props.at?.type).toBe("integer");
    expect(schema.additionalProperties).toBe(false);
  });

  it("describes help_request exactly: required and optional properties, the limits, nothing else allowed (contracts §149)", () => {
    const schema = lkJsonSchemas().help_request;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect([...(schema.required as string[])].sort()).toEqual([
      "at",
      "event_id",
      "kind",
      "recent",
      "text",
    ]);
    expect(schema.additionalProperties).toBe(false);
    const props = schema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(props).sort()).toEqual([
      "at",
      "event_id",
      "finding",
      "graph_summary",
      "kind",
      "person",
      "recent",
      "text",
    ]);
    expect(props.graph_summary).toMatchObject({ type: "string", minLength: 1, maxLength: 500 });
    expect(props.kind?.const).toBe("help_request");
    expect(props.at?.type).toBe("integer");
    expect(props.text).toMatchObject({ type: "string", maxLength: 500 });
    expect(props.text?.minLength).toBeUndefined();
    expect(props.person).toMatchObject({ type: "string", minLength: 1, maxLength: 60 });
    const finding = props.finding as Record<string, unknown>;
    expect(finding.type).toBe("object");
    expect(finding.additionalProperties).toBe(false);
    expect([...(finding.required as string[])].sort()).toEqual(["candidates", "code", "message"]);
    const fp = finding.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(fp).sort()).toEqual([
      "candidates",
      "check_first",
      "code",
      "downstream",
      "message",
      "upstream",
    ]);
    expect(fp.code).toMatchObject({ type: "string", minLength: 1, maxLength: 64 });
    expect(fp.message).toMatchObject({ type: "string", minLength: 1, maxLength: 500 });
    expect(fp.upstream).toMatchObject({ type: "string", minLength: 1, maxLength: 120 });
    expect(fp.downstream).toMatchObject({ type: "string", minLength: 1, maxLength: 120 });
    expect(fp.check_first).toMatchObject({ type: "string", minLength: 1, maxLength: 200 });
    expect(fp.candidates).toMatchObject({
      type: "array",
      maxItems: 5,
      items: { type: "string", minLength: 1, maxLength: 120 },
    });
    const recent = props.recent as Record<string, unknown>;
    expect(recent).toMatchObject({ type: "array", maxItems: 12 });
    const item = recent.items as Record<string, unknown>;
    expect(item.additionalProperties).toBe(false);
    expect([...(item.required as string[])].sort()).toEqual(["at", "line"]);
    expect((item.properties as Record<string, unknown>).line).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 200,
    });
  });

  it("describes counter exactly: five required properties, the counter an enum, the total an integer of 0 to 10^12, nothing else allowed (contracts §150)", () => {
    const schema = lkJsonSchemas().counter;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect([...(schema.required as string[])].sort()).toEqual([
      "at",
      "counter",
      "event_id",
      "kind",
      "total",
    ]);
    expect(schema.additionalProperties).toBe(false);
    const props = schema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(props).sort()).toEqual(["at", "counter", "event_id", "kind", "total"]);
    expect(props.kind?.const).toBe("counter");
    expect(props.at?.type).toBe("integer");
    expect(props.counter).toMatchObject({ type: "string", enum: ["run_seconds", "cycles"] });
    expect(props.total).toMatchObject({ type: "integer", minimum: 0, maximum: 10 ** 12 });
  });

  it("describes finding_opened exactly: required and optional properties, the key's pattern, the limits, nothing else allowed (contracts §151)", () => {
    const schema = lkJsonSchemas().finding_opened;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect([...(schema.required as string[])].sort()).toEqual([
      "at",
      "candidates",
      "code",
      "event_id",
      "key",
      "kind",
      "message",
      "severity",
    ]);
    expect(schema.additionalProperties).toBe(false);
    const props = schema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(props).sort()).toEqual([
      "at",
      "candidates",
      "check_first",
      "code",
      "downstream",
      "event_id",
      "graph_summary",
      "key",
      "kind",
      "message",
      "severity",
      "subject",
      "upstream",
    ]);
    expect(props.graph_summary).toMatchObject({ type: "string", minLength: 1, maxLength: 500 });
    expect(schema.required as string[]).not.toContain("graph_summary");
    expect(props.kind?.const).toBe("finding_opened");
    expect(props.at?.type).toBe("integer");
    expect(props.key).toMatchObject({ type: "string", pattern: LK_FINDING_KEY_RE.source });
    expect(props.code).toMatchObject({ type: "string", minLength: 1, maxLength: 64 });
    expect(props.severity).toMatchObject({ type: "string", enum: ["warning", "critical"] });
    expect(props.message).toMatchObject({ type: "string", minLength: 1, maxLength: 500 });
    expect(props.subject).toMatchObject({ type: "string", minLength: 1, maxLength: 120 });
    expect(props.upstream).toMatchObject({ type: "string", minLength: 1, maxLength: 120 });
    expect(props.downstream).toMatchObject({ type: "string", minLength: 1, maxLength: 120 });
    expect(props.check_first).toMatchObject({ type: "string", minLength: 1, maxLength: 200 });
    expect(props.candidates).toMatchObject({
      type: "array",
      maxItems: 5,
      items: { type: "string", minLength: 1, maxLength: 120 },
    });
  });

  it("describes finding_closed exactly: four required properties and nothing else (contracts §151)", () => {
    const schema = lkJsonSchemas().finding_closed;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect([...(schema.required as string[])].sort()).toEqual(["at", "event_id", "key", "kind"]);
    expect(schema.additionalProperties).toBe(false);
    const props = schema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(props).sort()).toEqual(["at", "event_id", "key", "kind"]);
    expect(props.kind?.const).toBe("finding_closed");
    expect(props.at?.type).toBe("integer");
    expect(props.key).toMatchObject({ type: "string", pattern: LK_FINDING_KEY_RE.source });
  });
  it("describes readiness exactly: required properties, the rows' limits and status enum, the cabinet optional with its counts, modules and roles, nothing else allowed (contracts §181.1)", () => {
    const schema = lkJsonSchemas().readiness;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect([...(schema.required as string[])].sort()).toEqual(["at", "event_id", "kind", "rows"]);
    expect(schema.additionalProperties).toBe(false);
    const props = schema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(props).sort()).toEqual(["at", "cabinet", "event_id", "kind", "rows"]);
    expect(props.kind?.const).toBe("readiness");
    expect(props.at?.type).toBe("integer");
    expect(props.rows).toMatchObject({ type: "array", minItems: 1, maxItems: 12 });
    const row = (props.rows?.items ?? {}) as Record<string, unknown>;
    expect(row.additionalProperties).toBe(false);
    expect([...(row.required as string[])].sort()).toEqual(["detail", "key", "label", "status"]);
    const rowProps = row.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(rowProps).sort()).toEqual(["at", "detail", "key", "label", "status"]);
    expect(rowProps.key).toMatchObject({ type: "string", pattern: LK_READINESS_KEY_RE.source });
    expect(rowProps.label).toMatchObject({ type: "string", minLength: 1, maxLength: 60 });
    expect(rowProps.status).toMatchObject({
      type: "string",
      enum: ["saved", "stale", "missing", "unknown"],
    });
    expect(rowProps.at?.type).toBe("integer");
    expect(rowProps.detail).toMatchObject({ type: "string", maxLength: 200 });
    const cabinet = props.cabinet as Record<string, unknown>;
    expect(cabinet.additionalProperties).toBe(false);
    expect([...(cabinet.required as string[])].sort()).toEqual(["counts", "modules", "more"]);
    const cabinetProps = cabinet.properties as Record<string, Record<string, unknown>>;
    expect(cabinetProps.more).toMatchObject({ type: "integer", minimum: 0, maximum: 9999 });
    const counts = cabinetProps.counts as Record<string, unknown>;
    expect(counts.additionalProperties).toBe(false);
    expect([...(counts.required as string[])].sort()).toEqual([
      "comm",
      "controller",
      "drive",
      "io",
      "other",
    ]);
    for (const count of Object.values(counts.properties as Record<string, unknown>)) {
      expect(count).toMatchObject({ type: "integer", minimum: 0, maximum: 9999 });
    }
    expect(cabinetProps.modules).toMatchObject({ type: "array", maxItems: 40 });
    const module = (cabinetProps.modules?.items ?? {}) as Record<string, unknown>;
    expect(module.additionalProperties).toBe(false);
    expect([...(module.required as string[])].sort()).toEqual(["catalog", "name", "role"]);
    const moduleProps = module.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(moduleProps).sort()).toEqual([
      "catalog",
      "name",
      "revision",
      "role",
      "slot",
    ]);
    expect(moduleProps.name).toMatchObject({ type: "string", minLength: 1, maxLength: 80 });
    expect(moduleProps.catalog).toMatchObject({ type: "string", maxLength: 64 });
    expect(moduleProps.revision).toMatchObject({ type: "string", minLength: 1, maxLength: 16 });
    expect(moduleProps.slot).toMatchObject({ type: "string", minLength: 1, maxLength: 60 });
    expect(moduleProps.role).toMatchObject({
      type: "string",
      enum: ["controller", "io", "drive", "comm", "other"],
    });
  });

  it("describes map_status exactly: required properties, at most 30 groups with a name, a state enum, signals and an optional finding code, the rest counted, nothing else allowed (contracts §181.2)", () => {
    const schema = lkJsonSchemas().map_status;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect([...(schema.required as string[])].sort()).toEqual([
      "at",
      "event_id",
      "groups",
      "kind",
      "more",
    ]);
    expect(schema.additionalProperties).toBe(false);
    const props = schema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(props).sort()).toEqual(["at", "event_id", "groups", "kind", "more"]);
    expect(props.kind?.const).toBe("map_status");
    expect(props.at?.type).toBe("integer");
    expect(props.more).toMatchObject({ type: "integer", minimum: 0, maximum: 9999 });
    // no minimum: an empty list is «no mechanism named»; unique names are the server's refinement
    expect(props.groups).toMatchObject({ type: "array", maxItems: 30 });
    expect(props.groups).not.toHaveProperty("minItems");
    const group = (props.groups?.items ?? {}) as Record<string, unknown>;
    expect(group.additionalProperties).toBe(false);
    expect([...(group.required as string[])].sort()).toEqual(["group", "signals", "state"]);
    const groupProps = group.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(groupProps).sort()).toEqual(["finding_code", "group", "signals", "state"]);
    expect(groupProps.group).toMatchObject({ type: "string", minLength: 1, maxLength: 80 });
    expect(groupProps.state).toMatchObject({ type: "string", enum: ["ok", "drift", "finding"] });
    expect(groupProps.signals).toMatchObject({ type: "integer", minimum: 0, maximum: 9999 });
    expect(groupProps.finding_code).toMatchObject({ type: "string", minLength: 1, maxLength: 64 });
  });

  it("describes drawing_parts exactly: required properties, an optional drawing of 1–8 documents, at most 100 parts with refs, sheets and an enum, nothing else allowed (contracts §189.1)", () => {
    const schema = lkJsonSchemas().drawing_parts;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect([...(schema.required as string[])].sort()).toEqual([
      "at",
      "event_id",
      "kind",
      "more",
      "parts",
      "without_number",
    ]);
    expect(schema.additionalProperties).toBe(false);
    const props = schema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(props).sort()).toEqual([
      "at",
      "drawing",
      "event_id",
      "kind",
      "more",
      "parts",
      "without_number",
    ]);
    expect(props.kind?.const).toBe("drawing_parts");
    expect(props.at?.type).toBe("integer");
    expect(props.more).toMatchObject({ type: "integer", minimum: 0, maximum: 9999 });
    expect(props.without_number).toMatchObject({ type: "integer", minimum: 0, maximum: 9999 });
    // the drawing: documents 1–8; unique keys and the cross-checks are the schema's refinements
    const drawing = props.drawing as Record<string, unknown>;
    expect(drawing.additionalProperties).toBe(false);
    expect(drawing.required).toEqual(["documents"]);
    const documents = (drawing.properties as Record<string, Record<string, unknown>>).documents;
    expect(documents).toMatchObject({ type: "array", minItems: 1, maxItems: 8 });
    const docItem = (documents?.items ?? {}) as Record<string, unknown>;
    expect(docItem.additionalProperties).toBe(false);
    expect([...(docItem.required as string[])].sort()).toEqual(["key", "title"]);
    const docProps = docItem.properties as Record<string, Record<string, unknown>>;
    expect(docProps.key).toMatchObject({ type: "string", minLength: 1, maxLength: 64 });
    expect(docProps.title).toMatchObject({ type: "string", minLength: 1, maxLength: 120 });
    expect(docProps.revision).toMatchObject({ type: "string", minLength: 1, maxLength: 20 });
    expect(docProps.date).toMatchObject({ type: "string", minLength: 1, maxLength: 20 });
    // the parts: 0–100
    expect(props.parts).toMatchObject({ type: "array", maxItems: 100 });
    expect(props.parts).not.toHaveProperty("minItems");
    const part = (props.parts?.items ?? {}) as Record<string, unknown>;
    expect(part.additionalProperties).toBe(false);
    expect([...(part.required as string[])].sort()).toEqual([
      "by",
      "catalog",
      "checked",
      "for",
      "more_for",
      "sheets",
      "uncertain",
    ]);
    const partProps = part.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(partProps).sort()).toEqual([
      "by",
      "catalog",
      "checked",
      "for",
      "maker",
      "more_for",
      "sheets",
      "uncertain",
      "words",
    ]);
    expect(partProps.catalog).toMatchObject({ type: "string", minLength: 1, maxLength: 64 });
    expect(partProps.maker).toMatchObject({ type: "string", minLength: 1, maxLength: 60 });
    expect(partProps.words).toMatchObject({ type: "string", minLength: 1, maxLength: 200 });
    expect(partProps.more_for).toMatchObject({ type: "integer", minimum: 0, maximum: 9999 });
    expect(partProps.by).toMatchObject({ type: "string", enum: ["person", "text", "ai"] });
    expect(partProps.checked?.type).toBe("boolean");
    expect(partProps.uncertain?.type).toBe("boolean");
    expect(partProps.for).toMatchObject({ type: "array", minItems: 1, maxItems: 12 });
    const ref = (partProps.for?.items ?? {}) as Record<string, unknown>;
    expect(ref.additionalProperties).toBe(false);
    expect(ref.required).toEqual(["ref"]);
    const refProps = ref.properties as Record<string, Record<string, unknown>>;
    expect(refProps.ref).toMatchObject({ type: "string", minLength: 1, maxLength: 32 });
    expect(refProps.kind).toMatchObject({ type: "string", minLength: 1, maxLength: 40 });
    expect(partProps.sheets).toMatchObject({ type: "array", minItems: 1, maxItems: 8 });
    const sheet = (partProps.sheets?.items ?? {}) as Record<string, unknown>;
    expect(sheet.additionalProperties).toBe(false);
    expect(sheet.required).toEqual(["sheet"]);
    const sheetProps = sheet.properties as Record<string, Record<string, unknown>>;
    expect(sheetProps.doc).toMatchObject({ type: "string", minLength: 1, maxLength: 64 });
    expect(sheetProps.sheet).toMatchObject({ type: "integer", minimum: 1, maximum: 9999 });
  });

  it("describes file_meta exactly: eight required properties, the slot an enum, the name without a slash, the sha256 a hex pattern, nothing else allowed (contracts §152.1)", () => {
    const schema = lkJsonSchemas().file_meta;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    const names = [
      "contract",
      "device_id",
      "file_name",
      "sent_at",
      "sha256",
      "size",
      "slot",
      "taken_at",
    ];
    expect([...(schema.required as string[])].sort()).toEqual(names);
    expect(schema.additionalProperties).toBe(false);
    const props = schema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(props).sort()).toEqual(names);
    expect(props.contract?.const).toBe(LK_CONTRACT);
    expect(props.slot).toMatchObject({ type: "string", enum: ["program", "hmi"] });
    expect(props.file_name).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 200,
      pattern: "^[^/\\\\]+$",
    });
    expect(props.sha256).toMatchObject({ type: "string", pattern: "^[0-9a-f]{64}$" });
    expect(props.size).toMatchObject({ type: "integer", minimum: 1 });
    expect(props.sent_at?.type).toBe("integer");
    expect(props.taken_at?.type).toBe("integer");
  });
});

describe("the machine answer (contracts §193.1)", () => {
  const openWo = {
    id: ULID,
    number: "WO-12",
    title: "Heater zone 3 does not reach set point",
    type: "corrective",
    status: "in_progress",
    priority: "high",
    due_at: 1_763_500_000_000,
    on: "HZ3 Heater zone 3",
  };
  const doneWo = {
    id: ULID,
    number: "WO-11",
    title: "Replaced the temperature controller",
    type: "corrective",
    closed_at: 1_763_400_000_000,
    cause: "Controller output dead",
    action: "Replaced E5CC",
    quick_fix: false,
  };
  const part = {
    work_order_id: ULID,
    wo_number: "WO-11",
    at: 1_763_400_000_000,
    part: {
      code: "P-0042",
      name: "Temperature controller",
      number: "E5CC-QX3A5M-000",
      maker: "Omron",
    },
    qty: 1,
    unit: "pc",
  };
  const replaced = {
    number: "E5CC-QX3A5M-000",
    last_at: 1_763_400_000_000,
    last_wo_id: ULID,
    last_wo_number: "WO-11",
    times: 3,
    qty: 3,
    unit: "pc",
  };
  const swap = {
    at: 1_763_300_000_000,
    action: "installed",
    position: "Main motor",
    serial: "SN-1",
    name: "Motor 2.2 kW",
    number: "1LE1001",
    wo_number: "WO-10",
  };
  const pm = {
    id: ULID,
    title: "Grease the chain",
    rule: "Every 250 h of Run hours (LineKeeper)",
    next_due_at: 1_763_600_000_000,
    last_done_at: 1_763_000_000_000,
  };
  const answer = (over: Record<string, unknown> = {}) => ({
    server_time: 1_763_500_000_000,
    asset: { id: ULID, code: "PR-1", name: "Press" },
    link_url: "https://192.168.1.10:8420",
    window_days: LK_MACHINE_WINDOW_DAYS,
    open: [openWo],
    done: [doneWo],
    parts: [part],
    replaced: [replaced],
    swaps: [swap],
    pm: [pm],
    more: { open: 0, done: 0, parts: 0, swaps: 0, pm: 0 },
    ...over,
  });
  const fill = <T>(item: T, n: number): T[] => Array.from({ length: n }, () => item);

  it("takes a full answer and one with every optional left out", () => {
    expect(LkMachineAnswerSchema.safeParse(answer()).success).toBe(true);
    const bare = answer({
      asset: { id: ULID, name: "Press" },
      open: [{ id: ULID, title: "x", type: "other", status: "open", priority: "low" }],
      done: [{ id: ULID, title: "x", type: "preventive", closed_at: 1, quick_fix: true }],
      parts: [{ work_order_id: ULID, at: 1, part: { name: "Bolt" }, qty: 0.5, unit: "m" }],
      replaced: [{ number: "X", last_at: 1, last_wo_id: ULID, times: 1, qty: 1, unit: "pc" }],
      swaps: [{ at: 1, action: "removed", position: "P", serial: "S", name: "N" }],
      pm: [{ id: ULID, title: "t", rule: "Every week" }],
    });
    expect(LkMachineAnswerSchema.safeParse(bare).success).toBe(true);
    expect(
      LkMachineAnswerSchema.safeParse(
        answer({ open: [], done: [], parts: [], replaced: [], swaps: [], pm: [] }),
      ).success,
    ).toBe(true);
  });

  it("holds every list at its cap and refuses one more", () => {
    const lists: Array<[string, unknown, number]> = [
      ["open", openWo, LK_MACHINE_OPEN_MAX],
      ["done", doneWo, LK_MACHINE_DONE_MAX],
      ["parts", part, LK_MACHINE_PARTS_MAX],
      ["replaced", replaced, LK_MACHINE_REPLACED_MAX],
      ["swaps", swap, LK_MACHINE_SWAPS_MAX],
      ["pm", pm, LK_MACHINE_PM_MAX],
    ];
    expect(lists.map(([, , n]) => n)).toEqual([20, 30, 100, 200, 30, 20]);
    for (const [key, item, cap] of lists) {
      expect(LkMachineAnswerSchema.safeParse(answer({ [key]: fill(item, cap) })).success).toBe(
        true,
      );
      expect(LkMachineAnswerSchema.safeParse(answer({ [key]: fill(item, cap + 1) })).success).toBe(
        false,
      );
    }
  });

  it("refuses null for an optional, a closed status in open, a zero quantity, another window, a missing more", () => {
    expect(
      LkMachineAnswerSchema.safeParse(answer({ open: [{ ...openWo, number: null }] })).success,
    ).toBe(false);
    expect(
      LkMachineAnswerSchema.safeParse(answer({ done: [{ ...doneWo, cause: null }] })).success,
    ).toBe(false);
    expect(
      LkMachineAnswerSchema.safeParse(answer({ open: [{ ...openWo, status: "done" }] })).success,
    ).toBe(false);
    expect(LkMachineAnswerSchema.safeParse(answer({ parts: [{ ...part, qty: 0 }] })).success).toBe(
      false,
    );
    expect(
      LkMachineAnswerSchema.safeParse(answer({ replaced: [{ ...replaced, times: 0 }] })).success,
    ).toBe(false);
    expect(LkMachineAnswerSchema.safeParse(answer({ window_days: 365 })).success).toBe(false);
    expect(LkMachineAnswerSchema.safeParse(answer({ more: { open: 0 } })).success).toBe(false);
    expect(
      LkMachineAnswerSchema.safeParse(answer({ done: [{ ...doneWo, title: "x".repeat(121) }] }))
        .success,
    ).toBe(false);
    expect(
      LkMachineAnswerSchema.safeParse(answer({ done: [{ ...doneWo, action: "" }] })).success,
    ).toBe(false);
  });

  it("has no property for a person or for money", () => {
    const words = JSON.stringify(lkJsonSchemas().machine);
    for (const word of [
      "assignee",
      "closed_by",
      "reporter",
      "person",
      "cost",
      "price",
      "comment",
    ]) {
      expect(words).not.toContain(`"${word}`);
    }
  });

  it("is described exactly by lkJsonSchemas().machine, nothing else allowed", () => {
    const schema = lkJsonSchemas().machine;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.additionalProperties).toBe(false);
    expect([...(schema.required as string[])].sort()).toEqual([
      "asset",
      "done",
      "link_url",
      "more",
      "open",
      "parts",
      "pm",
      "replaced",
      "server_time",
      "swaps",
      "window_days",
    ]);
    const props = schema.properties as Record<string, Record<string, unknown>>;
    expect(props.window_days?.const).toBe(LK_MACHINE_WINDOW_DAYS);
    const items = (key: string) => props[key]?.items as Record<string, unknown>;
    expect(props.open).toMatchObject({ type: "array", maxItems: 20 });
    expect(items("open").additionalProperties).toBe(false);
    expect([...(items("open").required as string[])].sort()).toEqual([
      "id",
      "priority",
      "status",
      "title",
      "type",
    ]);
    expect([...(items("done").required as string[])].sort()).toEqual([
      "closed_at",
      "id",
      "quick_fix",
      "title",
      "type",
    ]);
    expect(Object.keys(items("done").properties as object).sort()).toEqual([
      "action",
      "cause",
      "closed_at",
      "id",
      "number",
      "on",
      "quick_fix",
      "title",
      "type",
    ]);
    expect([...(items("parts").required as string[])].sort()).toEqual([
      "at",
      "part",
      "qty",
      "unit",
      "work_order_id",
    ]);
    expect([...(items("replaced").required as string[])].sort()).toEqual([
      "last_at",
      "last_wo_id",
      "number",
      "qty",
      "times",
      "unit",
    ]);
    expect([...(items("swaps").required as string[])].sort()).toEqual([
      "action",
      "at",
      "name",
      "position",
      "serial",
    ]);
    expect([...(items("pm").required as string[])].sort()).toEqual(["id", "rule", "title"]);
    expect([...((props.more as Record<string, unknown>).required as string[])].sort()).toEqual([
      "done",
      "open",
      "parts",
      "pm",
      "swaps",
    ]);
  });

  it("lists what a device may read, in order", () => {
    expect(LK_READS).toEqual(["requests", "machine"]);
  });
});
