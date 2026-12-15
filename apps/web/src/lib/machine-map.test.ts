// What a mechanism of the machine map mentions (contracts §181.2): the text match (lower case,
// white space collapsed, a name under three characters matches nothing), and the records the sheet
// lists — sub-assets and positions, open work orders and requests by title or description, the
// documents of the scope by title, the machine's parts by name — within §163.1's scope, open
// statuses only, each list capped.

import type { EditableState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import type { DocumentIndex, DocumentRow, LinkRow } from "./documents.tsx";
import {
  MAP_NAME_MIN,
  MAP_SHOWN,
  type MapSources,
  mapMentions,
  matchKey,
  mentionsGroup,
} from "./machine-map.ts";

const SITE = "01J00000000000000000000S1T";
const id = (tag: string): string => `01J${tag.toUpperCase().padStart(23, "0")}`;

function editable(
  entity: string,
  entityId: string,
  fields: Record<string, unknown>,
): EditableState {
  return { cls: "editable", entity, entity_id: entityId, fields, _clocks: {} };
}

const MACHINE = id("M1");
const GEARBOX = id("G1");
const POSITION = id("P1");
const OTHER = id("M2");

const ASSETS = [
  editable("asset", MACHINE, { site_id: SITE, kind: "machine", name: "Packer" }),
  editable("asset", GEARBOX, {
    site_id: SITE,
    kind: "sub_assembly",
    parent_id: MACHINE,
    name: "Gate 2 gearbox",
    code: "A-0002",
  }),
  editable("asset", POSITION, {
    site_id: SITE,
    kind: "position",
    parent_id: GEARBOX,
    name: "Gate 2 sensor",
  }),
  editable("asset", OTHER, { site_id: SITE, kind: "machine", name: "Gate 2 on the other line" }),
];

const wo = (tag: string, over: Record<string, unknown> = {}): EditableState =>
  editable("work_order", id(tag), {
    site_id: SITE,
    asset_id: MACHINE,
    title: `Order ${tag}`,
    status: "open",
    priority: "medium",
    created_at: 1_000,
    ...over,
  });

const req = (tag: string, over: Record<string, unknown> = {}): EditableState =>
  editable("request", id(tag), {
    site_id: SITE,
    asset_id: MACHINE,
    title: `Request ${tag}`,
    status: "new",
    kind: "request",
    created_at: 1_000,
    ...over,
  });

const doc = (tag: string, title: string): DocumentRow => ({
  id: id(tag),
  site_id: SITE,
  title,
  description: null,
  kind: "manual",
  current_revision_id: null,
  created_at: 1,
  updated_at: 1,
});

let linkCount = 0;
const link = (document: string, asset: string, over: Partial<LinkRow> = {}): LinkRow => ({
  id: id(`L${++linkCount}`),
  site_id: SITE,
  document_id: document,
  entity: "asset",
  entity_id: asset,
  pinned: false,
  deleted: false,
  ...over,
});

function indexOf(documents: DocumentRow[], links: LinkRow[]): DocumentIndex {
  return {
    documents,
    byId: new Map(documents.map((d) => [d.id, d])),
    revisionsOf: new Map(),
    revisionById: new Map(),
    links,
  };
}

function sources(over: Partial<MapSources> = {}): MapSources {
  return {
    assetId: MACHINE,
    assets: ASSETS,
    workOrders: [],
    requests: [],
    documents: indexOf([], []),
    parts: [],
    ...over,
  };
}

const ids = (list: { shown: EditableState[] }): string[] => list.shown.map((s) => s.entity_id);

describe("mentionsGroup", () => {
  it("is a lower-case substring match with white space collapsed on both sides", () => {
    expect(matchKey("  Gate \t\n 2  ")).toBe("gate 2");
    expect(mentionsGroup("The GATE 2 sensor is loose", "Gate 2")).toBe(true);
    expect(mentionsGroup("gate\n\n2 sensor", " GATE   2 ")).toBe(true);
    expect(mentionsGroup("Gate 2", "gate 2")).toBe(true);
    expect(mentionsGroup("Gate 3 sensor", "Gate 2")).toBe(false);
    // a substring, not a word: «Infeed» is in «Infeeding»
    expect(mentionsGroup("Infeeding jams", "Infeed")).toBe(true);
    // white space is one space, not nothing
    expect(mentionsGroup("Gate2", "Gate 2")).toBe(false);
  });

  it("a name under three characters matches nothing; three is enough; a missing text matches nothing", () => {
    expect(MAP_NAME_MIN).toBe(3);
    expect(mentionsGroup("A2 jam at G2", "A2")).toBe(false);
    expect(mentionsGroup("anything", "")).toBe(false);
    expect(mentionsGroup("anything", "   ")).toBe(false);
    // the length is read after the white space is collapsed
    expect(mentionsGroup("a gate", " a ")).toBe(false);
    expect(mentionsGroup("the cap is loose", "cap")).toBe(true);
    expect(mentionsGroup("a b c", "a b")).toBe(true);
    // three characters, not three UTF-16 units
    expect(mentionsGroup("jam at 𝟏𝟐𝟑", "𝟏𝟐𝟑")).toBe(true);
    expect(mentionsGroup("jam at 𝟏𝟐", "𝟏𝟐")).toBe(false);
    expect(mentionsGroup(null, "Gate 2")).toBe(false);
    expect(mentionsGroup(undefined, "Gate 2")).toBe(false);
    expect(mentionsGroup("", "Gate 2")).toBe(false);
  });
});

describe("mapMentions", () => {
  it("lists the open work orders of the machine by title or by description, and only the open ones", () => {
    const m = mapMentions(
      "Gate 2",
      sources({
        workOrders: [
          wo("W1", { title: "Gate 2 sensor loose" }),
          wo("W2", { description: "Re-tighten the bracket of gate 2." }),
          wo("W3", { title: "Gate 2 belt", status: "in_progress" }),
          wo("W4", { title: "Gate 2 guard", status: "on_hold" }),
          wo("W5", { title: "Gate 2 old job", status: "done" }),
          wo("W6", { title: "Gate 2 older job", status: "closed" }),
          wo("W7", { title: "Gate 2 removed", deleted_at: 5 }),
          wo("W8", { title: "Gate 3 sensor" }),
          wo("W9", { title: "Gate 2 on another machine", asset_id: OTHER }),
        ],
      }),
    );
    expect(ids(m.workOrders).sort()).toEqual([id("W1"), id("W2"), id("W3"), id("W4")].sort());
    expect(m.workOrders.more).toBe(0);
    expect(m.none).toBe(false);
  });

  it("lists the open requests (new, accepted) by title or description; merged, rejected, remarks and removed ones are not", () => {
    const m = mapMentions(
      "Gate 2",
      sources({
        requests: [
          req("Q1", { title: "Gate 2 jams" }),
          req("Q2", { description: "it is the gate 2 again", status: "accepted" }),
          req("Q3", { title: "Gate 2 merged", status: "merged" }),
          req("Q4", { title: "Gate 2 rejected", status: "rejected" }),
          req("Q5", { title: "Gate 2 remark", kind: "remark" }),
          req("Q6", { title: "Gate 2 removed", deleted_at: 5 }),
          req("Q7", { title: "Gate 2 elsewhere", asset_id: OTHER }),
          req("Q8", { title: "Gate 1 jams" }),
        ],
      }),
    );
    expect(ids(m.requests).sort()).toEqual([id("Q1"), id("Q2")].sort());
  });

  it("the scope is a machine with everything under it; a sub-assembly or a position has its own only", () => {
    const records = {
      workOrders: [
        wo("W1", { title: "Gate 2 on the machine" }),
        wo("W2", { title: "Gate 2 on the gearbox", asset_id: GEARBOX }),
        wo("W3", { title: "Gate 2 on the position", asset_id: POSITION }),
        wo("W4", { title: "Gate 2 on the other machine", asset_id: OTHER }),
        wo("W5", { title: "Gate 2 on nothing", asset_id: null }),
      ],
      requests: [
        req("Q1", { title: "Gate 2 jam" }),
        req("Q2", { title: "Gate 2 jam, gearbox", asset_id: GEARBOX }),
        req("Q3", { title: "Gate 2 jam, position", asset_id: POSITION }),
      ],
    };
    const machine = mapMentions("Gate 2", sources(records));
    expect(ids(machine.workOrders).sort()).toEqual([id("W1"), id("W2"), id("W3")].sort());
    expect(ids(machine.requests).sort()).toEqual([id("Q1"), id("Q2"), id("Q3")].sort());
    const gearbox = mapMentions("Gate 2", sources({ ...records, assetId: GEARBOX }));
    expect(ids(gearbox.workOrders)).toEqual([id("W2")]);
    expect(ids(gearbox.requests)).toEqual([id("Q2")]);
    const position = mapMentions("Gate 2", sources({ ...records, assetId: POSITION }));
    expect(ids(position.workOrders)).toEqual([id("W3")]);
    expect(ids(position.requests)).toEqual([id("Q3")]);
  });

  it("lists the sub-assets and positions of the machine by name, never the machine itself or another machine", () => {
    const m = mapMentions("Gate 2", sources());
    expect(new Set(ids(m.assets))).toEqual(new Set([GEARBOX, POSITION]));
    // by name, in name order
    expect(m.assets.shown.map((a) => a.fields.name)).toEqual(["Gate 2 gearbox", "Gate 2 sensor"]);
    // the machine's own name saying the group is not a «sub-asset»
    const renamed = mapMentions("Packer", sources());
    expect(ids(renamed.assets)).toEqual([]);
    // a removed sub-asset is out
    const gone = mapMentions(
      "Gate 2",
      sources({
        assets: ASSETS.map((a) =>
          a.entity_id === POSITION
            ? editable("asset", POSITION, { ...a.fields, deleted_at: 9 })
            : a,
        ),
      }),
    );
    expect(ids(gone.assets)).toEqual([GEARBOX]);
    // a position lists nothing under it
    expect(ids(mapMentions("Gate 2", sources({ assetId: POSITION })).assets)).toEqual([]);
  });

  it("lists the live documents linked to an asset of the scope by title; a description, an unlinked or another machine's document is not", () => {
    const docs = [
      doc("D1", "Gate 2 wiring diagram"),
      doc("D2", "GATE 2 — vendor manual"),
      doc("D3", "Gate 3 manual"),
      doc("D4", "Gate 2 on the other machine"),
      doc("D5", "Gate 2 unlinked"),
      { ...doc("D6", "Packer manual"), description: "covers gate 2" },
    ];
    const links = [
      link(id("D1"), MACHINE),
      link(id("D2"), GEARBOX),
      link(id("D3"), MACHINE),
      link(id("D4"), OTHER),
      link(id("D5"), MACHINE, { deleted: true }),
      link(id("D6"), MACHINE),
    ];
    const m = mapMentions("Gate 2", sources({ documents: indexOf(docs, links) }));
    expect(m.documents.shown.map((d) => d.document.id).sort()).toEqual([id("D1"), id("D2")].sort());
    // on a position's page only the position's own documents count
    expect(
      mapMentions("Gate 2", sources({ assetId: POSITION, documents: indexOf(docs, links) }))
        .documents.shown,
    ).toEqual([]);
  });

  it("lists the machine's parts by name", () => {
    const parts = [
      { id: "p1", code: "P-0001", name: "Gate 2 sensor, inductive" },
      { id: "p2", code: null, name: "GATE  2 belt" },
      { id: "p3", code: "P-0003", name: "Gate 3 sensor" },
    ];
    const m = mapMentions("Gate 2", sources({ parts }));
    expect(m.parts.shown.map((p) => p.id)).toEqual(["p1", "p2"]);
  });

  it("caps each list at ten and counts the rest; nothing mentioning it is none", () => {
    expect(MAP_SHOWN).toBe(10);
    const many = Array.from({ length: 12 }, (_, i) =>
      wo(`X${i}`, { title: `Gate 2 job ${i + 1}`, created_at: 1_000 + i }),
    );
    const m = mapMentions("Gate 2", sources({ workOrders: many }));
    expect(m.workOrders.shown).toHaveLength(10);
    expect(m.workOrders.more).toBe(2);
    expect(m.requests).toEqual({ shown: [], more: 0 });
    // the newest of equal priority first (the work orders' own order)
    expect(m.workOrders.shown[0]?.fields.title).toBe("Gate 2 job 12");
    const none = mapMentions("Gate 2", sources());
    expect(none.none).toBe(false); // the sub-assets named Gate 2 are records too
    expect(mapMentions("Seal station", sources()).none).toBe(true);
    expect(mapMentions("G2", sources({ workOrders: [wo("W1", { title: "G2 jam" })] })).none).toBe(
      true,
    );
  });

  it("orders the open work orders as the work order list does and the requests newest first", () => {
    const m = mapMentions(
      "Gate 2",
      sources({
        workOrders: [
          wo("W1", { title: "Gate 2 low", priority: "low", created_at: 9_000 }),
          wo("W2", { title: "Gate 2 critical", priority: "critical", created_at: 1_000 }),
          wo("W3", { title: "Gate 2 medium, newer", created_at: 8_000 }),
          wo("W4", { title: "Gate 2 medium, older", created_at: 2_000 }),
        ],
        requests: [
          req("Q1", { title: "Gate 2 first", created_at: 1_000 }),
          req("Q2", { title: "Gate 2 last", created_at: 3_000 }),
          req("Q3", { title: "Gate 2 middle", created_at: 2_000 }),
        ],
      }),
    );
    expect(m.workOrders.shown.map((w) => w.fields.title)).toEqual([
      "Gate 2 critical",
      "Gate 2 medium, newer",
      "Gate 2 medium, older",
      "Gate 2 low",
    ]);
    expect(m.requests.shown.map((r) => r.fields.title)).toEqual([
      "Gate 2 last",
      "Gate 2 middle",
      "Gate 2 first",
    ]);
  });
});
