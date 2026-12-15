import type { AppendRow, EditableState, EntityState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import { buildAssetHistory, type HistoryInput, historyAssetIds } from "./asset-history.ts";
import {
  FEED_KINDS,
  type FeedCheck,
  type FeedFix,
  type FeedKind,
  type FeedRemark,
  type FeedRow,
  type FeedStop,
  type FeedWashdown,
  firstLine,
  machineFeed,
  OPERATOR_FEED_KINDS,
} from "./machine-feed.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 9, 22, 8, 0);
const NOW = T0 + 6 * 60 * MIN;

function rec(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} };
}

function row(
  entity: string,
  id: string,
  fields: Record<string, unknown>,
  retracted_by: string | null = null,
): AppendRow {
  return {
    cls: "row",
    entity,
    entity_id: id,
    op_id: id,
    hlc: "h",
    actor_id: "P",
    fields,
    retracted_by,
  };
}

const assets = [
  { id: "M", parent_id: null },
  { id: "P1", parent_id: "M" },
  { id: "X", parent_id: null },
];

/** A remark on M by a person this replica knows (Olga) or only by name (Omar). */
function remark(id: string, at: number, fields: Record<string, unknown> = {}): EditableState {
  return rec("request", id, {
    kind: "remark",
    floor_only: false,
    number: `REQ-${id}`,
    title: `Words of ${id}`,
    asset_id: "M",
    status: "new",
    reporter_id: "OLG",
    reporter_name: "Olga",
    created_at: at,
    ...fields,
  });
}

function comment(
  id: string,
  requestId: string,
  kind: "seen" | "fixed",
  by: string,
  byName: string,
  at: number,
  body = kind === "seen" ? "Seen" : "Fixed",
): AppendRow {
  return row("comment", id, {
    entity: "request",
    entity_id: requestId,
    kind,
    body,
    by,
    by_name: byName,
    at,
  });
}

const STATES: EntityState[] = [
  rec("person", "TOM", { name: "Tom" }),
  rec("person", "OLG", { name: "Olga" }),
  // ----- remarks on M -----
  remark("RN", T0 + 10 * MIN), // new, untouched
  remark("RS", T0 + 20 * MIN, { reporter_id: "OMA", reporter_name: "Omar" }), // seen by Tom and Rosa
  comment("S1", "RS", "seen", "TOM", "Tom", T0 + 25 * MIN),
  comment("S2", "RS", "seen", "ROS", "Rosa", T0 + 26 * MIN),
  comment("S3", "RS", "seen", "TOM", "Tom", T0 + 27 * MIN), // Tom pressed twice: one
  remark("RF", T0 + 30 * MIN, {
    status: "accepted",
    triaged_at: T0 + 60 * MIN,
    triaged_by: "TOM",
    work_order_id: "Q1",
  }), // fixed by Tom
  comment("F1", "RF", "fixed", "TOM", "Tom", T0 + 60 * MIN, "wiped and sealed"),
  remark("RA", T0 + 40 * MIN, {
    status: "accepted",
    triaged_at: T0 + 50 * MIN,
    work_order_id: "WA",
  }), // made into a work order the replica holds
  remark("RB", T0 + 41 * MIN, {
    status: "accepted",
    triaged_at: T0 + 51 * MIN,
    work_order_id: "WHIDDEN",
  }), // ... one it does not hold
  remark("RM", T0 + 42 * MIN, { status: "merged", triaged_at: T0 + 52 * MIN }),
  remark("RJ", T0 + 43 * MIN, { status: "rejected", triaged_at: T0 + 53 * MIN }),
  remark("RX", T0 + 44 * MIN, { asset_id: "X" }), // another machine
  remark("RD", T0 + 45 * MIN, { deleted_at: T0 + 46 * MIN }), // deleted
  remark("RP", T0 + 46 * MIN, { asset_id: "P1" }), // on a part
  // ----- a request, no remark -----
  rec("request", "Q", {
    number: "REQ-Q",
    title: "Belt noise",
    asset_id: "M",
    status: "accepted",
    reporter_id: "OLG",
    work_order_id: "W1",
    created_at: T0 + 5 * MIN,
    triaged_at: T0 + 15 * MIN,
  }),
  // ----- work orders -----
  rec("work_order", "Q1", {
    number: "WO-5",
    title: "Quick fix: Words of RF",
    asset_id: "M",
    status: "done",
    type: "corrective",
    quick_fix: true,
    closed_by: "TOM",
    closed_at: T0 + 60 * MIN,
    created_at: T0 + 60 * MIN,
  }),
  row("labor_entry", "L1", { work_order_id: "Q1", minutes: 15, person_id: "TOM" }),
  row("labor_entry", "L2", { work_order_id: "Q1", minutes: 5, person_id: "TOM" }, "L3"), // taken back
  rec("work_order", "W1", {
    number: "WO-1",
    title: "Belt slipping",
    asset_id: "M",
    status: "done",
    type: "corrective",
    cause: "Worn belt",
    action: "Replaced it",
    assignee_id: "TOM",
    created_at: T0 + 10 * MIN,
  }),
  row("wo_status_transition", "T1", {
    work_order_id: "W1",
    from_status: "in_progress",
    to_status: "done",
    at: T0 + 90 * MIN,
  }),
  rec("work_order", "WP", {
    number: "WO-2",
    title: "Lubricate",
    asset_id: "M",
    status: "done",
    type: "preventive",
    created_at: T0 + 11 * MIN,
  }),
  row("wo_status_transition", "T2", {
    work_order_id: "WP",
    from_status: "in_progress",
    to_status: "done",
    at: T0 + 100 * MIN,
  }),
  rec("work_order", "WI", {
    number: "WO-3",
    title: "Walk-round",
    asset_id: "M",
    status: "done",
    type: "inspection",
    created_at: T0 + 12 * MIN,
  }),
  row("wo_status_transition", "T3", {
    work_order_id: "WI",
    from_status: "in_progress",
    to_status: "done",
    at: T0 + 101 * MIN,
  }),
  rec("work_order", "WA", {
    number: "WO-9",
    title: "From remark",
    asset_id: "M",
    status: "open",
    type: "corrective",
    created_at: T0 + 50 * MIN,
  }),
  // ----- stops -----
  rec("downtime_event", "D1", {
    asset_id: "M",
    started_at: T0,
    ended_at: T0 + 72 * MIN,
    reason: "breakdown",
    work_order_id: "W1",
  }),
  rec("downtime_event", "D2", {
    asset_id: "M",
    started_at: T0 + 120 * MIN,
    source: "device",
    note: "Alarm E12: overload\nAlarm E40: fan",
  }), // running, no reason said, from the device
  rec("downtime_event", "D3", {
    asset_id: "M",
    started_at: T0 + 80 * MIN,
    ended_at: T0 + 85 * MIN,
    reason: "other",
    reason_def_id: "DEF",
    note: "Waiting for the truck",
  }),
  rec("downtime_reason_def", "DEF", { label: "Line starved" }),
  rec("downtime_event", "DP", {
    asset_id: "P1",
    started_at: T0 + 130 * MIN,
    ended_at: T0 + 131 * MIN,
    reason: "breakdown",
  }),
  rec("downtime_event", "DX", { asset_id: "X", started_at: T0 + 140 * MIN }),
];

function input(ids: Set<string>, states: EntityState[] = STATES): HistoryInput {
  return {
    assetIds: ids,
    states: (entity) => states.filter((s) => s.entity === entity),
    now: NOW,
  };
}

const machine = () => input(historyAssetIds("M", assets, false));
const keys = (rows: readonly FeedRow[]) => rows.map((r) => r.entity_id);
const byId = (rows: readonly FeedRow[], id: string) => rows.find((r) => r.entity_id === id);

describe("the machine's feed (contracts §167.1)", () => {
  it("lists remarks, stops, fixes and requests newest first, one row per story", () => {
    const rows = machineFeed(machine());
    expect(rows.map((r) => [r.kind, r.entity_id])).toEqual([
      ["stop", "D2"],
      ["fix", "WP"],
      ["fix", "W1"],
      ["stop", "D3"],
      ["fix", "Q1"],
      ["remark", "RJ"],
      ["remark", "RM"],
      ["remark", "RB"],
      ["remark", "RA"],
      ["remark", "RF"],
      ["remark", "RS"],
      ["remark", "RN"],
      ["request", "Q"],
      ["stop", "D1"],
    ]);
    // a stop is one row (its end is folded in), not «stopped» and «running again»
    expect(rows.filter((r) => r.entity_id === "D1")).toHaveLength(1);
    // the descending order holds for every pair
    for (let i = 1; i < rows.length; i++) {
      expect((rows[i - 1]?.at ?? 0) >= (rows[i]?.at ?? 0)).toBe(true);
    }
    // the rows are the History's stories: the same records, nothing the History cannot show
    const history = new Set(buildAssetHistory(machine()).map((i) => `${i.entity}/${i.entity_id}`));
    for (const r of rows) expect(history.has(`${r.entity}/${r.entity_id}`)).toBe(true);
    expect(FEED_KINDS).toEqual(["remark", "stop", "fix", "request", "check", "washdown"]);
  });

  it("a remark reads who wrote it (the person, else the name it carries) and how it stands", () => {
    const rows = machineFeed(machine());
    const open = byId(rows, "RN") as FeedRemark;
    expect(open).toMatchObject({
      kind: "remark",
      title: "Words of RN",
      who: "Olga",
      status: "new",
      answer: null,
      workOrder: null,
      floorOnly: false,
      href: "/requests/RN",
      at: T0 + 10 * MIN,
    });
    // seen by Tom first and by Rosa: «Seen by Tom and 1 more» (Tom's second press counts once);
    // Omar has no person row here, his name comes with the remark
    const seen = byId(rows, "RS") as FeedRemark;
    expect(seen.who).toBe("Omar");
    expect(seen.answer).toEqual({ kind: "seen", name: "Tom", at: T0 + 25 * MIN, more: 1 });
    // fixed by Tom with his line, and the work order the remark points at
    const fixed = byId(rows, "RF") as FeedRemark;
    expect(fixed.answer).toEqual({
      kind: "fixed",
      name: "Tom",
      at: T0 + 60 * MIN,
      text: "wiped and sealed",
      workOrderId: "Q1",
    });
    expect(fixed.workOrder).toEqual({ id: "Q1", number: "WO-5" });
    // accepted into a work order by Make a work order: no answer, the number when the replica has it
    const made = byId(rows, "RA") as FeedRemark;
    expect(made).toMatchObject({ status: "accepted", answer: null });
    expect(made.workOrder).toEqual({ id: "WA", number: "WO-9" });
    expect((byId(rows, "RB") as FeedRemark).workOrder).toEqual({ id: "WHIDDEN", number: null });
    expect((byId(rows, "RM") as FeedRemark).status).toBe("merged");
    expect((byId(rows, "RJ") as FeedRemark).status).toBe("rejected");
    // never another machine's, a deleted one, or a part's (the machine alone)
    expect(keys(rows)).not.toContain("RX");
    expect(keys(rows)).not.toContain("RD");
    expect(keys(rows)).not.toContain("RP");
  });

  it("a remark fixed with a voice note only reads «Voice note»; the bare word «Fixed» stays", () => {
    const states = [
      rec("person", "TOM", { name: "Tom" }),
      remark("R1", T0, { status: "accepted", triaged_by: "TOM", work_order_id: "Z" }),
      comment("F1", "R1", "fixed", "TOM", "Tom", T0 + MIN, "Voice note"),
      remark("R2", T0 + 5 * MIN, { status: "accepted", triaged_by: "TOM" }),
      comment("F2", "R2", "fixed", "TOM", "Tom", T0 + 6 * MIN),
    ];
    const rows = machineFeed(input(new Set(["M"]), states));
    expect((byId(rows, "R1") as FeedRemark).answer).toMatchObject({
      kind: "fixed",
      text: "Voice note",
    });
    expect((byId(rows, "R2") as FeedRemark).answer).toMatchObject({ kind: "fixed", text: "Fixed" });
  });

  it("a floor-only remark is a row where the replica holds it and nowhere else", () => {
    const floor = remark("RO", T0 + 200 * MIN, { floor_only: true });
    // an operator's, technician's or administrator's replica holds it...
    const held = machineFeed(input(new Set(["M"]), [...STATES, floor]));
    expect(held[0]).toMatchObject({ kind: "remark", entity_id: "RO", floorOnly: true });
    // ...a manager's or viewer's does not (contracts §165.2): the feed has nothing to say of it
    const without = machineFeed(input(new Set(["M"])));
    expect(keys(without)).not.toContain("RO");
    // and a replica with no remark, stop or fix at all gives an empty feed
    expect(machineFeed(input(new Set(["M"]), [rec("person", "TOM", { name: "Tom" })]))).toEqual([]);
  });

  it("a quick fix is a row with its minutes and who; any other fix needs corrective or preventive", () => {
    const rows = machineFeed(machine(), { kinds: ["fix"] });
    expect(rows.map((r) => r.entity_id)).toEqual(["WP", "W1", "Q1"]);
    expect(byId(rows, "Q1") as FeedFix).toMatchObject({
      quick: true,
      minutes: 15, // the labour taken back does not count
      who: "Tom",
      title: "WO-5 · Quick fix: Words of RF",
      href: "/work-orders/Q1",
      at: T0 + 60 * MIN,
      detail: null,
    });
    expect(byId(rows, "W1") as FeedFix).toMatchObject({
      quick: false,
      minutes: null,
      who: "Tom",
      title: "WO-1 · Belt slipping",
      detail: "Worn belt · Replaced it",
      at: T0 + 90 * MIN,
    });
    expect((byId(rows, "WP") as FeedFix).quick).toBe(false);
    // an inspection done and an open work order are no fix
    expect(keys(rows)).not.toContain("WI");
    expect(keys(rows)).not.toContain("WA");
    // a quick fix is one row, not «created» and «done»
    expect(rows.filter((r) => r.entity_id === "Q1")).toHaveLength(1);
  });

  it("a quick fix of a remark this replica lacks is still a fix, under its own title", () => {
    const states = [
      rec("work_order", "Q9", {
        number: "WO-9",
        title: "Quick fix on Press 4",
        asset_id: "M",
        status: "done",
        type: "corrective",
        quick_fix: true,
        source_request_id: "HIDDEN",
        closed_by: "TOM",
        closed_at: T0,
      }),
      row("labor_entry", "L9", { work_order_id: "Q9", minutes: 30, person_id: "TOM" }),
    ];
    const rows = machineFeed(input(new Set(["M"]), states));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "fix",
      quick: true,
      minutes: 30,
      who: null, // no person row for him here
      title: "WO-9 · Quick fix on Press 4",
    });
  });

  it("a stop: the reason (Not specified when nobody said), the device, the alarm line, running or not", () => {
    const rows = machineFeed(machine(), { kinds: ["stop"] });
    expect(rows.map((r) => r.entity_id)).toEqual(["D2", "D3", "D1"]);
    const running = byId(rows, "D2") as FeedStop;
    expect(running).toMatchObject({
      device: true,
      endedAt: null,
      durationMs: NOW - (T0 + 120 * MIN),
      title: "Alarm E12: overload", // the first line of the note only
      href: "#downtime-title",
      at: T0 + 120 * MIN,
    });
    expect(running.reason).toMatchObject({ message: "Not specified" });
    const own = byId(rows, "D3") as FeedStop;
    expect(own).toMatchObject({
      device: false,
      endedAt: T0 + 85 * MIN,
      durationMs: 5 * MIN,
      title: "Waiting for the truck",
      reason: "Line starved", // the site's own reason, by its label
    });
    // no note: the stop reads as the work order it is linked to
    const linked = byId(rows, "D1") as FeedStop;
    expect(linked).toMatchObject({ device: false, durationMs: 72 * MIN, title: "WO-1" });
    expect(linked.reason).toMatchObject({ message: "Breakdown" });
    // a stop of another machine or of a part is not the machine's
    expect(keys(rows)).not.toContain("DX");
    expect(keys(rows)).not.toContain("DP");
  });

  it("a request is a row with its status and the work order it became", () => {
    const rows = machineFeed(machine(), { kinds: ["request"] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "request",
      title: "REQ-Q · Belt noise",
      who: "Olga",
      status: "accepted",
      href: "/requests/Q",
    });
    expect((rows[0] as { workOrder: unknown }).workOrder).toEqual({ id: "W1", number: "WO-1" });
  });

  it("kinds, openRemarks and limit only drop rows; the machine with its parts adds the parts' own", () => {
    const all = machineFeed(machine());
    const operator = machineFeed(machine(), { kinds: OPERATOR_FEED_KINDS });
    expect(OPERATOR_FEED_KINDS).toEqual(["remark", "fix", "check", "washdown"]);
    expect(new Set(operator.map((r) => r.kind))).toEqual(new Set(["remark", "fix"]));
    expect(operator).toEqual(all.filter((r) => r.kind === "remark" || r.kind === "fix"));
    // open remarks (still new) are left out when the landing lists them itself
    const answered = machineFeed(machine(), { openRemarks: false });
    expect(keys(answered)).not.toContain("RN");
    expect(keys(answered)).not.toContain("RS");
    expect(keys(answered)).toContain("RF");
    expect(answered).toEqual(
      all.filter((r) => !(r.kind === "remark" && (r as FeedRemark).status === "new")),
    );
    expect(keys(machineFeed(machine(), { limit: 3 }))).toEqual(["D2", "WP", "W1"]);
    // with its parts: the part's stop and remark, each saying which asset
    const withParts = machineFeed(input(historyAssetIds("M", assets, true)));
    expect(byId(withParts, "DP")?.asset_id).toBe("P1");
    expect(byId(withParts, "RP")?.asset_id).toBe("P1");
    expect(withParts).toHaveLength(all.length + 2);
  });

  it("the first line of a note is its first line that has text", () => {
    expect(firstLine("Alarm E12\nAlarm E40")).toBe("Alarm E12");
    expect(firstLine("\n  \n  second  \nthird")).toBe("second");
    expect(firstLine(" \n ")).toBeNull();
  });
});

describe("an operator's check in the machine's feed (contracts §170.5)", () => {
  const check = (
    id: string,
    at: number,
    passes: boolean[],
    fields: Record<string, unknown> = {},
    retracted_by: string | null = null,
  ) =>
    row(
      "inspection",
      id,
      {
        asset_id: "M",
        site_id: "S1",
        title: "Start-up check",
        at,
        by: "OLG",
        by_name: "Olga",
        answers: passes.map((pass, i) => ({
          item_id: `i${i}`,
          label: `Item ${i}`,
          kind: "pass_fail",
          pass,
        })),
        ...fields,
      },
      retracted_by,
    );
  const states: EntityState[] = [
    ...STATES,
    check("K1", T0 + 200 * MIN, [true, false, false]),
    check("K2", T0 + 210 * MIN, [true, true], { by: "OMA", by_name: "Omar" }),
    check("K3", T0 + 220 * MIN, [false], {}, "RK"),
    check("K4", T0 + 230 * MIN, [false]),
    check("RK4", T0 + 231 * MIN, [false], { retracts: "K4" }),
    check("KP", T0 + 240 * MIN, [false], { asset_id: "P1" }),
    check("KX", T0 + 250 * MIN, [false], { asset_id: "X" }),
  ];
  const withChecks = (ids: Set<string>) => input(ids, states);
  const feed = (kinds?: readonly FeedKind[]) =>
    machineFeed(withChecks(historyAssetIds("M", assets, false)), kinds ? { kinds } : {});

  it("a row per live check: Check · N No, who ran it, the procedure's title, the check's page", () => {
    const rows = feed().filter((r) => r.kind === "check") as FeedCheck[];
    // newest first among themselves; the taken-back ones (marked, or only named by a retract row) are not here
    expect(rows.map((r) => r.entity_id)).toEqual(["K2", "K1"]);
    expect(rows[1]).toMatchObject({
      kind: "check",
      no: 2,
      who: "Olga",
      title: "Start-up check",
      href: "/inspections/K1",
      at: T0 + 200 * MIN,
    });
    expect(rows[0]).toMatchObject({ no: 0, who: "Omar" });
    // the rows sit among the others by time
    const all = feed();
    expect(all[0]?.entity_id).toBe("K2");
    for (let i = 1; i < all.length; i++) {
      expect((all[i - 1]?.at ?? 0) >= (all[i]?.at ?? 0)).toBe(true);
    }
  });

  it("the person row names the runner when this replica holds it", () => {
    const rows = feed().filter((r) => r.kind === "check");
    // OLG is a person here (Olga): her row beats the snapshot, which says the same
    expect(rows.find((r) => r.entity_id === "K1")?.who).toBe("Olga");
  });

  it("kinds drops them, and an operator's kinds list them; with its parts the part's check joins", () => {
    expect(feed(["remark"]).some((r) => r.kind === "check")).toBe(false);
    expect(
      machineFeed(withChecks(historyAssetIds("M", assets, false)), { kinds: OPERATOR_FEED_KINDS })
        .filter((r) => r.kind === "check")
        .map((r) => r.entity_id),
    ).toEqual(["K2", "K1"]);
    const parts = machineFeed(withChecks(historyAssetIds("M", assets, true)));
    expect(parts.find((r) => r.entity_id === "KP")).toMatchObject({
      kind: "check",
      asset_id: "P1",
    });
    expect(parts.some((r) => r.entity_id === "KX")).toBe(false);
  });
});

describe("Washdown done in the machine's feed (contracts §171.4)", () => {
  const wash = (
    id: string,
    at: number,
    fields: Record<string, unknown> = {},
    retracted_by: string | null = null,
  ) =>
    row(
      "comment",
      id,
      {
        entity: "asset",
        entity_id: "M",
        body: "Washdown done",
        kind: "washdown",
        by: "OLG",
        by_name: "Olga",
        at,
        ...fields,
      },
      retracted_by,
    );
  const states: EntityState[] = [
    ...STATES,
    wash("W1x", T0 + 300 * MIN),
    wash("W2x", T0 + 310 * MIN, { by: "OMA", by_name: "Omar" }),
    wash("W3x", T0 + 320 * MIN, {}, "RW3"), // taken back (marked)
    wash("W4x", T0 + 330 * MIN),
    wash("RW4", T0 + 331 * MIN, { retracts: "W4x" }), // taken back (only the retract row says so)
    wash("WPx", T0 + 340 * MIN, { entity_id: "P1" }),
    wash("WXx", T0 + 350 * MIN, { entity_id: "X" }),
    // a plain comment and a comment on a remark are no washdown
    row("comment", "C0", { entity: "asset", entity_id: "M", body: "Noisy", at: T0 + 360 * MIN }),
  ];
  const feed = (ids: Set<string>, kinds?: readonly FeedKind[]) =>
    machineFeed(input(ids, states), kinds ? { kinds } : {});
  const onM = () => historyAssetIds("M", assets, false);

  it("a row per live washdown: Washdown done, who recorded it, leading to the History", () => {
    const rows = feed(onM()).filter((r) => r.kind === "washdown") as FeedWashdown[];
    expect(rows.map((r) => r.entity_id)).toEqual(["W2x", "W1x"]);
    expect(rows[1]).toMatchObject({
      kind: "washdown",
      who: "Olga",
      href: "#asset-history-title",
      at: T0 + 300 * MIN,
      title: "",
    });
    // OMA has no person row here: the name the comment carries
    expect(rows[0]?.who).toBe("Omar");
    // among the other rows by time, newest first
    const all = feed(onM());
    for (let i = 1; i < all.length; i++) {
      expect((all[i - 1]?.at ?? 0) >= (all[i]?.at ?? 0)).toBe(true);
    }
  });

  it("a taken-back washdown is no row, by either sign; another machine's and a plain comment are not here", () => {
    const ids = feed(onM()).map((r) => r.entity_id);
    for (const gone of ["W3x", "W4x", "RW4", "WXx", "C0"]) expect(ids).not.toContain(gone);
  });

  it("with its parts the part's washdown is a row; an operator's landing lists washdowns", () => {
    expect(feed(historyAssetIds("M", assets, true)).map((r) => r.entity_id)).toContain("WPx");
    const operator = feed(onM(), OPERATOR_FEED_KINDS);
    expect(operator.map((r) => r.kind)).toContain("washdown");
    // and the kinds filter can leave them out
    expect(feed(onM(), ["remark"]).some((r) => r.kind === "washdown")).toBe(false);
  });
});

describe("a washdown run in the machine's feed: one row per washdown (contracts §172.3)", () => {
  const run = (id: string, at: number, passes: boolean[], fields: Record<string, unknown> = {}) =>
    row("inspection", id, {
      asset_id: "M",
      site_id: "S1",
      title: "Washdown checklist",
      kind: "washdown",
      at,
      by: "OLG",
      by_name: "Olga",
      answers: passes.map((pass, i) => ({
        item_id: `i${i}`,
        label: `Item ${i}`,
        kind: "pass_fail",
        pass,
      })),
      ...fields,
    });
  const wash = (id: string, at: number, fields: Record<string, unknown> = {}) =>
    row("comment", id, {
      entity: "asset",
      entity_id: "M",
      body: "Washdown done",
      kind: "washdown",
      by: "OLG",
      by_name: "Olga",
      at,
      ...fields,
    });
  const states: EntityState[] = [
    ...STATES,
    // one washdown as Done writes it: the run, then the comment 1 ms later
    run("RUN1", T0 + 300 * MIN, [true, false]),
    wash("K1", T0 + 300 * MIN + 1),
    // a lone comment, and a run whose comment was never written
    wash("K2", T0 + 310 * MIN, { by: "OMA", by_name: "Omar" }),
    run("RUN2", T0 + 320 * MIN, [true, true], { by: "OMA", by_name: "Omar" }),
  ];
  const feed = (kinds?: readonly FeedKind[]) =>
    machineFeed(input(historyAssetIds("M", assets, false), states), kinds ? { kinds } : {});

  it("a run with its comment is one row: Washdown done, who, the number of No, leading to the run's page; a lone comment has no count", () => {
    const rows = feed().filter((r) => r.kind === "washdown") as FeedWashdown[];
    expect(rows.map((r) => r.entity_id)).toEqual(["RUN2", "K2", "RUN1"]);
    expect(rows[2]).toMatchObject({
      kind: "washdown",
      who: "Olga",
      no: 1,
      href: "/inspections/RUN1",
      title: "Washdown checklist",
      entity: "inspection",
    });
    // a run with every answer a Yes reads 0, a run without its comment is a row of its own
    expect(rows[0]).toMatchObject({ who: "Omar", no: 0, href: "/inspections/RUN2" });
    // a comment with no run keeps §171's row: the History, no count
    expect(rows[1]).toMatchObject({
      who: "Omar",
      no: null,
      href: "#asset-history-title",
      entity: "comment",
    });
    // no Check row for a run
    expect(feed().some((r) => r.kind === "check" && r.entity_id.startsWith("RUN"))).toBe(false);
  });

  it("an operator's landing lists them; the kinds filter can leave them out", () => {
    expect(feed(OPERATOR_FEED_KINDS).filter((r) => r.kind === "washdown")).toHaveLength(3);
    expect(feed(["check"]).some((r) => r.kind === "washdown")).toBe(false);
  });
});
