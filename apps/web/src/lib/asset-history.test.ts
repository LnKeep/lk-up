import type { AppendRow, EditableState, EntityState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  buildAssetHistory,
  countHistory,
  filterHistory,
  type HistoryInput,
  type HistorySource,
  historyAssetIds,
  historySources,
} from "./asset-history.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 8, 20, 8, 0);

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

/** A machine M with a part P1 (and P1's part P2); another machine X. */
const assets = [
  { id: "M", parent_id: null },
  { id: "P1", parent_id: "M" },
  { id: "P2", parent_id: "P1" },
  { id: "X", parent_id: null },
];

const STATES: EntityState[] = [
  rec("work_order", "W1", {
    number: "WO-1",
    title: "Belt slipping",
    asset_id: "M",
    status: "done",
    cause: "Worn belt",
    action: "Replaced it",
    created_at: T0 + 10 * MIN,
  }),
  row("wo_status_transition", "T1", {
    work_order_id: "W1",
    from_status: "open",
    to_status: "in_progress",
    at: T0 + 20 * MIN,
  }),
  row("wo_status_transition", "T2", {
    work_order_id: "W1",
    from_status: "in_progress",
    to_status: "done",
    at: T0 + 90 * MIN,
  }),
  rec("work_order", "W2", {
    number: null,
    title: "Grease the part",
    asset_id: "P2",
    status: "open",
    created_at: T0 + 5 * MIN,
  }),
  rec("work_order", "WX", { title: "Other machine", asset_id: "X", created_at: T0 + MIN }),
  rec("work_order", "WD", {
    title: "Deleted",
    asset_id: "M",
    created_at: T0 + MIN,
    deleted_at: T0 + 2 * MIN,
  }),
  // closed with no transition in the replica (pruned): the close-out fields still show
  rec("work_order", "W3", {
    number: "WO-3",
    title: "Old repair",
    asset_id: "M",
    status: "closed",
    closed_at: T0 - 100 * MIN,
    created_at: T0 - 200 * MIN,
  }),
  rec("request", "R1", {
    number: "REQ-1",
    title: "Belt noise",
    asset_id: "M",
    status: "accepted",
    created_at: T0,
    triaged_at: T0 + 10 * MIN,
  }),
  rec("request", "R2", {
    number: "REQ-2",
    title: "Guard",
    asset_id: "P1",
    status: "rejected",
    reject_reason: "Duplicate",
    created_at: T0 + 30 * MIN,
    triaged_at: T0 + 31 * MIN,
  }),
  rec("downtime_event", "D1", {
    asset_id: "M",
    site_id: "S",
    started_at: T0,
    ended_at: T0 + 72 * MIN,
    reason: "breakdown",
    request_id: "R1",
    work_order_id: "W1",
  }),
  rec("downtime_event", "D2", { asset_id: "P1", site_id: "S", started_at: T0 + 100 * MIN }),
  row("comment", "C1", { entity: "asset", entity_id: "M", body: "Noisy again", at: T0 + 95 * MIN }),
  row("comment", "C2", { entity: "asset", entity_id: "M", body: "Retracted", at: T0 }, "C3"),
  row("comment", "C4", { entity: "work_order", entity_id: "W1", body: "On a WO", at: T0 }),
  row("attachment_link", "A1", {
    entity: "asset",
    entity_id: "P2",
    kind: "photo",
    blob_sha: "a".repeat(64),
    at: T0 + 96 * MIN,
  }),
];

function input(ids: Set<string>): HistoryInput {
  return {
    assetIds: ids,
    states: (entity) => STATES.filter((s) => s.entity === entity),
    now: T0 + 120 * MIN,
  };
}

describe("asset history (contracts §29)", () => {
  it("merges every source newest first, for the machine alone", () => {
    const items = buildAssetHistory(input(historyAssetIds("M", assets, false)));
    expect(items.map((i) => [i.kind, i.entity_id])).toEqual([
      ["comment", "C1"],
      ["wo_done", "W1"],
      ["downtime_ended", "D1"],
      ["wo_created", "W1"],
      ["request_accepted", "R1"],
      ["request_created", "R1"],
      ["downtime_started", "D1"],
      ["wo_closed", "W3"],
      ["wo_created", "W3"],
    ]);
    const done = items.find((i) => i.kind === "wo_done");
    expect(done).toMatchObject({
      title: "WO-1 · Belt slipping",
      detail: "Worn belt · Replaced it",
      href: "/work-orders/W1",
      group: "work",
    });
    expect(items.find((i) => i.kind === "downtime_ended")).toMatchObject({
      // no note: the stop reads as the work order it is linked to
      title: "WO-1",
      detail: "1 h 12 min",
      href: "/work-orders/W1",
      group: "downtime",
    });
    // the descending order holds for every pair
    for (let i = 1; i < items.length; i++) {
      expect((items[i - 1]?.at ?? 0) >= (items[i]?.at ?? 0)).toBe(true);
    }
  });

  it("with its parts: children and their children, each item saying which asset", () => {
    const ids = historyAssetIds("M", assets, true);
    expect([...ids].sort()).toEqual(["M", "P1", "P2"]);
    const items = buildAssetHistory(input(ids));
    const extra = items.filter((i) => i.asset_id !== "M").map((i) => [i.kind, i.asset_id]);
    expect(extra).toEqual([
      ["downtime_started", "P1"],
      ["photo", "P2"],
      ["request_rejected", "P1"],
      ["request_created", "P1"],
      ["wo_created", "P2"],
    ]);
    // the part's work order is still pending its number
    expect(items.find((i) => i.entity_id === "W2")?.title).toBe("Grease the part");
    expect(items.find((i) => i.kind === "request_rejected")?.detail).toBe("Duplicate");
    // never another machine, a deleted record, a retracted comment or a comment on a WO
    const seen = new Set(items.map((i) => i.entity_id));
    for (const id of ["WX", "WD", "C2", "C4"]) expect(seen.has(id)).toBe(false);
  });

  it("a voice note is its own line in Notes & files, not «File added» (contracts §161.1)", () => {
    const link = (id: string, kind: string, at: number) =>
      row("attachment_link", id, {
        entity: "asset",
        entity_id: "M",
        kind,
        blob_sha: id.padEnd(64, "0"),
        at,
      });
    const states = [
      link("A1", "audio", T0),
      link("A2", "document", T0 + MIN),
      link("A3", "photo", T0 + 2 * MIN),
    ];
    const items = buildAssetHistory({
      assetIds: new Set(["M"]),
      states: (entity) => states.filter((s) => s.entity === entity),
      now: T0 + 120 * MIN,
    });
    expect(items.map((i) => [i.kind, i.group, i.label.message])).toEqual([
      ["photo", "notes", "Photo added"],
      ["file", "notes", "File added"],
      ["voice", "notes", "Voice note added"],
    ]);
  });

  it("an ongoing downtime has a start and no end yet", () => {
    const items = buildAssetHistory(input(new Set(["P1"])));
    expect(items.filter((i) => i.entity_id === "D2").map((i) => i.kind)).toEqual([
      "downtime_started",
    ]);
  });

  it("filters by chip and counts per chip", () => {
    const items = buildAssetHistory(input(historyAssetIds("M", assets, true)));
    const counts = countHistory(items);
    expect(counts).toEqual({
      all: 14,
      work: 5,
      requests: 4,
      remarks: 0,
      downtime: 3,
      notes: 2,
    });
    expect(filterHistory(items, "downtime").map((i) => [i.kind, i.entity_id])).toEqual([
      ["downtime_started", "D2"],
      ["downtime_ended", "D1"],
      ["downtime_started", "D1"],
    ]);
    expect(filterHistory(items, "notes").map((i) => i.kind)).toEqual(["photo", "comment"]);
    expect(filterHistory(items, "all")).toEqual(items);
  });

  it("a new source is one more entry: its items merge in without touching the others", () => {
    const docs: HistorySource = {
      id: "documents",
      build: ({ assetIds }) =>
        assetIds.has("M")
          ? [
              {
                at: T0 + 91 * MIN,
                kind: "document_linked",
                group: "notes",
                label: { id: "doc" },
                entity: "document_link",
                entity_id: "L1",
                asset_id: "M",
                title: "Manual",
              },
            ]
          : [],
    };
    const items = buildAssetHistory(input(new Set(["M"])), [...historySources, docs]);
    expect(items.map((i) => i.kind).slice(0, 3)).toEqual(["comment", "document_linked", "wo_done"]);
  });

  it("parts in a loop never hang the walk", () => {
    const loop = [
      { id: "M", parent_id: "Q" },
      { id: "Q", parent_id: "M" },
    ];
    expect([...historyAssetIds("M", loop, true)].sort()).toEqual(["M", "Q"]);
  });
});

describe("documents in the asset history (contracts §27)", () => {
  const DOCS: EntityState[] = [
    rec("document", "DOC1", { title: "Press manual", site_id: "S" }),
    rec("document", "DOC2", { title: "Guard drawing", site_id: "S" }),
    rec("document", "DOC3", { title: "Deleted manual", site_id: "S", deleted_at: T0 }),
    rec("document", "DOC4", { title: "Hall layout", site_id: "S" }),
    // DOC1 on the machine, pinned; later on its part too
    rec("document_link", "L1", {
      document_id: "DOC1",
      entity: "asset",
      entity_id: "M",
      pinned: true,
      created_at: T0 + 40 * MIN,
    }),
    rec("document_link", "L2", {
      document_id: "DOC1",
      entity: "asset",
      entity_id: "P2",
      pinned: false,
      created_at: T0 + 60 * MIN,
    }),
    rec("document_link", "L3", {
      document_id: "DOC2",
      entity: "asset",
      entity_id: "P1",
      pinned: false,
      created_at: T0 + 50 * MIN,
    }),
    // never: a deleted document, an unlinked one, another machine, a location
    rec("document_link", "L4", {
      document_id: "DOC3",
      entity: "asset",
      entity_id: "M",
      created_at: T0 + 41 * MIN,
    }),
    rec("document_link", "L5", {
      document_id: "DOC2",
      entity: "asset",
      entity_id: "M",
      created_at: T0 + 42 * MIN,
      deleted_at: T0 + 43 * MIN,
    }),
    rec("document_link", "L6", {
      document_id: "DOC4",
      entity: "asset",
      entity_id: "X",
      created_at: T0 + 44 * MIN,
    }),
    rec("document_link", "L7", {
      document_id: "DOC4",
      entity: "location",
      entity_id: "M",
      created_at: T0 + 45 * MIN,
    }),
    // DOC1: the file that came with the link, a later revision and a retracted one
    row("document_revision", "V1", {
      document_id: "DOC1",
      file_name: "press.pdf",
      label: "Rev A",
      at: T0 + 40 * MIN - 5,
    }),
    row("document_revision", "V2", {
      document_id: "DOC1",
      file_name: "press-c.pdf",
      label: "Rev C",
      at: T0 + 100 * MIN,
    }),
    row(
      "document_revision",
      "V3",
      { document_id: "DOC1", file_name: "wrong.pdf", at: T0 + 101 * MIN },
      "V4",
    ),
    row("document_revision", "V5", {
      document_id: "DOC2",
      file_name: "guard-2.pdf",
      label: null,
      at: T0 + 70 * MIN,
    }),
    row("document_revision", "V6", {
      document_id: "DOC3",
      file_name: "gone.pdf",
      at: T0 + 102 * MIN,
    }),
  ];
  const docInput = (ids: Set<string>): HistoryInput => ({
    assetIds: ids,
    states: (entity) => DOCS.filter((s) => s.entity === entity),
    now: T0 + 120 * MIN,
  });

  it("a document linked to the machine, then its later revisions, with the notes and files", () => {
    const items = buildAssetHistory(docInput(new Set(["M"])));
    expect(items.map((i) => [i.kind, i.entity_id, i.title])).toEqual([
      ["document_revision", "V2", "Press manual"],
      ["document_linked", "L1", "Press manual"],
    ]);
    expect(items[0]).toMatchObject({ detail: "Rev C", href: "/documents/DOC1", group: "notes" });
    expect(items[1]?.detail).toBeDefined(); // pinned
    expect(historySources.map((s) => s.id)).toContain("documents");
  });

  it("with its parts: each link on its asset; a revision once, on the asset linked first", () => {
    const items = buildAssetHistory(docInput(historyAssetIds("M", assets, true)));
    expect(items.map((i) => [i.kind, i.entity_id, i.asset_id])).toEqual([
      ["document_revision", "V2", "M"],
      ["document_revision", "V5", "P1"],
      ["document_linked", "L2", "P2"],
      ["document_linked", "L3", "P1"],
      ["document_linked", "L1", "M"],
    ]);
    expect(items.find((i) => i.entity_id === "V5")?.detail).toBe("guard-2.pdf");
    expect(items.find((i) => i.entity_id === "L2")?.detail).toBeUndefined();
    expect(countHistory(items)).toMatchObject({ all: 5, notes: 5 });
  });
});

describe("remarks, the mechanic's answers and quick fixes in the asset history (contracts §167.2)", () => {
  const states: EntityState[] = [
    rec("person", "TOM", { name: "Tom" }),
    // a remark fixed by Tom: created, seen (twice by Tom, once by Rosa), fixed; its accepted line is the Fixed one
    rec("request", "R1", {
      kind: "remark",
      number: "REQ-1",
      title: "Belt squeaks",
      asset_id: "M",
      status: "accepted",
      created_at: T0,
      triaged_at: T0 + 30 * MIN,
      work_order_id: "Q1",
    }),
    row("comment", "S1", {
      entity: "request",
      entity_id: "R1",
      kind: "seen",
      by: "TOM",
      by_name: "Tom",
      body: "Seen",
      at: T0 + 10 * MIN,
    }),
    row("comment", "S2", {
      entity: "request",
      entity_id: "R1",
      kind: "seen",
      by: "TOM",
      by_name: "Tom",
      body: "Seen",
      at: T0 + 11 * MIN,
    }),
    row("comment", "S3", {
      entity: "request",
      entity_id: "R1",
      kind: "seen",
      by: "ROS",
      by_name: "Rosa",
      body: "Seen",
      at: T0 + 12 * MIN,
    }),
    row("comment", "F1", {
      entity: "request",
      entity_id: "R1",
      kind: "fixed",
      by: "TOM",
      by_name: "Tom",
      body: "belt tightened",
      at: T0 + 30 * MIN,
    }),
    rec("work_order", "Q1", {
      number: "WO-5",
      title: "Quick fix: Belt squeaks",
      asset_id: "M",
      status: "done",
      type: "corrective",
      quick_fix: true,
      closed_by: "TOM",
      closed_at: T0 + 30 * MIN,
      created_at: T0 + 30 * MIN,
    }),
    row("wo_status_transition", "T1", {
      work_order_id: "Q1",
      from_status: "open",
      to_status: "done",
      at: T0 + 30 * MIN,
    }),
    row("labor_entry", "L1", { work_order_id: "Q1", minutes: 90, person_id: "TOM" }),
    // a remark nobody answered but a manager rejected, and a plain request
    rec("request", "R2", {
      kind: "remark",
      number: "REQ-2",
      title: "Light flickers",
      asset_id: "M",
      status: "rejected",
      reject_reason: "Known",
      created_at: T0 + 40 * MIN,
      triaged_at: T0 + 41 * MIN,
    }),
    rec("request", "R3", {
      number: "REQ-3",
      title: "Guard",
      asset_id: "M",
      status: "new",
      created_at: T0 + 50 * MIN,
    }),
    // a remark of another machine, and its answer
    rec("request", "RX", {
      kind: "remark",
      number: "REQ-9",
      title: "Elsewhere",
      asset_id: "X",
      status: "new",
      created_at: T0,
    }),
    row("comment", "SX", {
      entity: "request",
      entity_id: "RX",
      kind: "seen",
      by: "TOM",
      body: "Seen",
      at: T0 + MIN,
    }),
  ];
  const items = buildAssetHistory({
    assetIds: new Set(["M"]),
    states: (entity) => states.filter((s) => s.entity === entity),
    now: T0 + 120 * MIN,
  });

  it("a remark reads Remark in the Remarks chip, a request keeps Problem reported", () => {
    expect(items.map((i) => [i.kind, i.group, i.label.message])).toEqual([
      ["request_created", "requests", "Problem reported"],
      ["remark_rejected", "remarks", "Remark rejected"],
      ["remark_created", "remarks", "Remark"],
      ["quick_fix", "work", "Quick fix"],
      ["remark_fixed", "remarks", "Fixed by {name}"],
      ["remark_seen", "remarks", "Seen by {name}"],
      ["remark_seen", "remarks", "Seen by {name}"],
      ["remark_created", "remarks", "Remark"],
    ]);
    expect(items.find((i) => i.kind === "remark_rejected")?.detail).toBe("Known");
    expect(countHistory(items)).toEqual({
      all: 8,
      work: 1,
      requests: 1,
      remarks: 6,
      downtime: 0,
      notes: 0,
    });
    expect(filterHistory(items, "remarks")).toHaveLength(6);
  });

  it("the mechanic's answers: each mechanic's first «Seen» and every «Fixed» with its line, on the remark", () => {
    const seen = items.filter((i) => i.kind === "remark_seen");
    expect(seen.map((i) => [i.entity_id, i.label.values])).toEqual([
      ["S3", { name: "Rosa" }],
      ["S1", { name: "Tom" }],
    ]);
    const fixed = items.find((i) => i.kind === "remark_fixed");
    expect(fixed).toMatchObject({
      entity_id: "F1",
      detail: "belt tightened",
      title: "REQ-1 · Belt squeaks",
      href: "/requests/R1",
      group: "remarks",
    });
    expect(fixed?.label.values).toEqual({ name: "Tom" });
    // the accepted line is the Fixed one: no «Remark accepted» beside it
    expect(items.some((i) => i.kind === "remark_accepted")).toBe(false);
    // another machine's remark has no line here, nor does its answer
    expect(items.some((i) => i.entity_id === "RX" || i.entity_id === "SX")).toBe(false);
  });

  it("a quick fix is one line: its minutes and who, not «created» and «done»", () => {
    const fix = items.filter((i) => i.entity_id === "Q1");
    expect(fix.map((i) => i.kind)).toEqual(["quick_fix"]);
    expect(fix[0]).toMatchObject({
      detail: "1 h 30 min · Tom",
      title: "WO-5 · Quick fix: Belt squeaks",
      href: "/work-orders/Q1",
      at: T0 + 30 * MIN,
      fix: { minutes: 90, by: "Tom" },
    });
  });

  it("a remark that was accepted without a Fixed comment says so", () => {
    const rest = states.filter((s) => s.entity_id !== "F1");
    const out = buildAssetHistory({
      assetIds: new Set(["M"]),
      states: (entity) => rest.filter((s) => s.entity === entity),
      now: T0,
    });
    expect(out.find((i) => i.kind === "remark_accepted")).toMatchObject({
      group: "remarks",
      at: T0 + 30 * MIN,
    });
  });
});

describe("an operator's check in the asset history (contracts §170.5)", () => {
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
    rec("person", "OLG", { name: "Olga K." }),
    check("C1", T0, [true, false, false]),
    check("C2", T0 + 10 * MIN, [true, true]),
    check("C3", T0 + 20 * MIN, [false], { by: "OMA", by_name: "Omar" }),
    // taken back: the replica marks it, or only a retract row says so (the I.7a persistence gotcha)
    check("C4", T0 + 30 * MIN, [false], {}, "R4"),
    check("C5", T0 + 40 * MIN, [false]),
    check("R5", T0 + 41 * MIN, [false], { retracts: "C5" }),
    // another machine, and a part of M
    check("CX", T0 + 50 * MIN, [false], { asset_id: "X" }),
    check("CP", T0 + 60 * MIN, [true], { asset_id: "P1" }),
  ];
  const input = (ids: string[]): HistoryInput => ({
    assetIds: new Set(ids),
    states: (entity) => states.filter((s) => s.entity === entity),
    now: T0 + 120 * MIN,
  });

  it("one line Check per live check, in the Work chip: the procedure's title, who and how many No", () => {
    const items = buildAssetHistory(input(["M"])).filter((i) => i.kind === "check");
    expect(items.map((i) => i.entity_id)).toEqual(["C3", "C2", "C1"]);
    expect(items[2]).toMatchObject({
      group: "work",
      label: { message: "Check" },
      entity: "inspection",
      title: "Start-up check",
      href: "/inspections/C1",
      at: T0,
      check: { no: 2, who: "Olga K." },
    });
    // the detail names the runner (the person row, else the name the check carries) and the count
    expect(items.map((i) => i.detail && (i.detail as { message: string }).message)).toEqual([
      "{who} · {no} No",
      "{who} · all Yes",
      "{who} · {no} No",
    ]);
    expect(items[0]?.check).toEqual({ no: 1, who: "Omar" });
    const counts = countHistory(items);
    expect(counts.work).toBe(3);
    expect(filterHistory(items, "work")).toHaveLength(3);
  });

  it("a taken-back check is no line, by either sign of it; another machine's is not here", () => {
    const ids = buildAssetHistory(input(["M"]))
      .filter((i) => i.kind === "check")
      .map((i) => i.entity_id);
    expect(ids).not.toContain("C4");
    expect(ids).not.toContain("C5");
    expect(ids).not.toContain("R5");
    expect(ids).not.toContain("CX");
  });

  it("with its parts the part's check is a line too; a replica without checks adds nothing", () => {
    expect(
      buildAssetHistory(input(["M", "P1"]))
        .filter((i) => i.kind === "check")
        .map((i) => i.entity_id),
    ).toContain("CP");
    expect(buildAssetHistory({ assetIds: new Set(["M"]), states: () => [], now: T0 })).toEqual([]);
  });

  it("is one of the history sources, so the machine page and the feed read the same", () => {
    expect(historySources.map((source) => source.id)).toContain("inspections");
  });
});

describe("Washdown done in the asset history (contracts §171.4)", () => {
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
    rec("person", "OLG", { name: "Olga K." }),
    wash("A1", T0),
    wash("A2", T0 + 10 * MIN, { by: "OMA", by_name: "Omar" }),
    wash("A3", T0 + 20 * MIN, {}, "RA3"), // taken back (marked)
    wash("A4", T0 + 30 * MIN),
    wash("RA4", T0 + 31 * MIN, { retracts: "A4" }), // taken back (only the retract row says so)
    wash("AX", T0 + 40 * MIN, { entity_id: "X" }),
    wash("AP", T0 + 50 * MIN, { entity_id: "P1" }),
    row("comment", "N1", { entity: "asset", entity_id: "M", body: "Noisy", at: T0 + 5 * MIN }),
  ];
  const input = (ids: string[]): HistoryInput => ({
    assetIds: new Set(ids),
    states: (entity) => states.filter((s) => s.entity === entity),
    now: T0 + 120 * MIN,
  });

  it("one line Washdown done per live washdown, in the Work chip, the name as its detail", () => {
    const items = buildAssetHistory(input(["M"])).filter((i) => i.kind === "washdown");
    expect(items.map((i) => i.entity_id)).toEqual(["A2", "A1"]);
    expect(items[1]).toMatchObject({
      group: "work",
      label: { message: "Washdown done" },
      entity: "comment",
      asset_id: "M",
      title: "",
      detail: "Olga K.",
      at: T0,
    });
    expect(items[0]?.detail).toBe("Omar");
    expect(countHistory(items).work).toBe(2);
  });

  it("is not a comment line too; a plain comment stays one; a taken-back washdown is none", () => {
    const all = buildAssetHistory(input(["M"]));
    const comments = all.filter((i) => i.kind === "comment").map((i) => i.entity_id);
    expect(comments).toEqual(["N1"]);
    const ids = all.map((i) => i.entity_id);
    for (const gone of ["A3", "A4", "RA4", "AX"]) expect(ids).not.toContain(gone);
  });

  it("with its parts the part's washdown is a line; a source of the list", () => {
    expect(buildAssetHistory(input(["M", "P1"])).map((i) => i.entity_id)).toContain("AP");
    expect(historySources.map((source) => source.id)).toContain("washdowns");
  });
});

describe("a washdown run in the asset history: one line Washdown done per washdown (contracts §172.3)", () => {
  const run = (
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
        title: "Washdown checklist",
        kind: "washdown",
        at,
        by: "WES",
        by_name: "Wes",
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
  const comment = (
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
        by: "WES",
        by_name: "Wes",
        at,
        ...fields,
      },
      retracted_by,
    );
  const build = (states: EntityState[], ids = ["M"]) =>
    buildAssetHistory({
      assetIds: new Set(ids),
      states: (entity) => states.filter((s) => s.entity === entity),
      now: T0 + 600 * MIN,
    }).filter((i) => i.kind === "washdown" || i.kind === "check");

  it("a run with its comment (Done writes them 1 ms apart) is one line: the run's, «Wes · 1 No», leading to the run's page", () => {
    const items = build([
      rec("person", "WES", { name: "Wes K." }),
      run("W1", T0, [true, false, true]),
      comment("K1", T0 + 1),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "washdown",
      group: "work",
      label: { message: "Washdown done" },
      entity: "inspection",
      entity_id: "W1",
      title: "Washdown checklist",
      href: "/inspections/W1",
      at: T0,
      check: { no: 1, who: "Wes K." },
    });
    expect((items[0]?.detail as { message: string } | undefined)?.message).toBe("{who} · {no} No");
    // all Yes says so
    const yes = build([run("W2", T0, [true, true]), comment("K2", T0 + 1)]);
    expect(yes).toHaveLength(1);
    expect((yes[0]?.detail as { message: string } | undefined)?.message).toBe("{who} · all Yes");
    expect(yes[0]?.check).toEqual({ no: 0, who: "Wes" });
    // it is not a Check line
    expect(items.map((i) => i.kind)).not.toContain("check");
  });

  it("a comment 0–60 s after a run by the same person is the run's; a later one, another person's or another machine's stands alone", () => {
    const base = [run("W1", T0, [false])];
    const ids = (extra: EntityState[]) =>
      build([...base, ...extra])
        .map((i) => i.entity_id)
        .sort();
    expect(ids([comment("K", T0)])).toEqual(["W1"]); // the same instant
    expect(ids([comment("K", T0 + 60_000)])).toEqual(["W1"]); // the edge
    expect(ids([comment("K", T0 + 60_001)])).toEqual(["K", "W1"]); // just past it
    expect(ids([comment("K", T0 - 1)])).toEqual(["K", "W1"]); // before the run
    expect(ids([comment("K", T0 + 1, { by: "OMA", by_name: "Omar" })])).toEqual(["K", "W1"]);
    expect(ids([comment("K", T0 + 1, { entity_id: "X" })])).toEqual(["W1"]); // another machine: not here at all
    // a comment with no run stays §171's line
    const lone = build([comment("K", T0)]);
    expect(lone).toHaveLength(1);
    expect(lone[0]).toMatchObject({ entity: "comment", detail: "Wes", title: "" });
  });

  it("a run without its comment is a line too; a retracted run (either sign) leaves the comment as its line", () => {
    expect(build([run("W1", T0, [false])]).map((i) => i.entity_id)).toEqual(["W1"]);
    // marked
    expect(
      build([run("W1", T0, [false], {}, "R"), comment("K1", T0 + 1)]).map((i) => i.entity_id),
    ).toEqual(["K1"]);
    // only a retract row says so
    expect(
      build([
        run("W1", T0, [false]),
        run("R1", T0 + 5, [false], { retracts: "W1" }),
        comment("K1", T0 + 1),
      ]).map((i) => i.entity_id),
    ).toEqual(["K1"]);
    // a retracted comment leaves the run
    expect(
      build([run("W1", T0, [false]), comment("K1", T0 + 1, {}, "RK")]).map((i) => i.entity_id),
    ).toEqual(["W1"]);
  });

  it("a check and a washdown side by side are two lines; the parts' runs are lines with their parts", () => {
    const check = row("inspection", "C1", {
      asset_id: "M",
      site_id: "S1",
      title: "Start-up check",
      at: T0 + 10 * MIN,
      by: "OLG",
      by_name: "Olga",
      answers: [{ item_id: "g", label: "Guard", kind: "pass_fail", pass: true }],
    });
    const items = build([run("W1", T0, [false]), comment("K1", T0 + 1), check]);
    expect(items.map((i) => [i.kind, i.entity_id])).toEqual([
      ["check", "C1"],
      ["washdown", "W1"],
    ]);
    expect(
      build([run("WP", T0, [true], { asset_id: "P1" })], ["M", "P1"]).map((i) => i.entity_id),
    ).toEqual(["WP"]);
    expect(build([run("WP", T0, [true], { asset_id: "P1" })])).toEqual([]);
  });
});
