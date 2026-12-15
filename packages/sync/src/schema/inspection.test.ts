// Contracts §170 through the pure builder and the authority: the operator's check of a machine.
// `inspectionWrites` is tested first (shown items only, `show_if`, a number out of its limits is a
// No, the same seed gives the same id); then the batch goes through the authority as an operator
// signs it — accepted whole, born complete, never updated — with the two invariants it owes:
// `inspection_site_mismatch` (and a deleted machine, `parent_deleted: asset`; a deleted procedure
// refuses nothing) and `check_procedure_out_of_scope` on the machine's `check_procedure_id`.

import { type ChecklistItem, SCHEMA_VERSION, SYNCED_ENTITIES } from "@lkup/schema";
import { describe, expect, it } from "vitest";
import { ClientNode } from "../client.ts";
import { generateKeyPair } from "../crypto.ts";
import { EntityStore } from "../merge.ts";
import type { Op, Payload } from "../op.ts";
import { type EntityPolicy, PolicyRegistry, type Role } from "../policy.ts";
import { mulberry32 } from "../prng.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  pushAccepted,
  SITE_1,
  SITE_2,
  syncOnce,
  type TestNode,
} from "../testkit.ts";
import { ulid } from "../ulid.ts";
import {
  CHECK_PROCEDURE_OUT_OF_SCOPE,
  CHECK_REMARK_TITLE_MAX,
  checkAnswers,
  checkComplete,
  checkRemarkTitle,
  hasCheckableItem,
  INSPECTION_SITE_MISMATCH,
  type InspectionInput,
  inspectionIds,
  inspectionWrites,
  isMachineCheck,
  isWashdownList,
  noCount,
  shownCheckItems,
  WASHDOWN_PROCEDURE_OUT_OF_SCOPE,
} from "./inspection.ts";
import { schemaPolicy } from "./registry.ts";

const NOW = 1_750_000_000_000;
const ASSET = "01ASSETFIXTUREROWID0000000";
const RUNNER = "01RUNNERPERSONFIXTURE0000";
const SHA = "c".repeat(64);
const WORDS = { fromCheck: "From the check «Start-up check»", stillNo: "Still no — 22 Oct 2026" };
/** Every shown item of ITEMS answered well: no No anywhere, so the batch is the append alone. */
const ALL_YES: InspectionInput["answers"] = {
  guard: { pass: true },
  bar: { value: 6 },
  hours: { value: 1200 },
};

/** A start-up check: a heading, two Yes / No items (one only after a No), a number and the kinds a check skips. */
const ITEMS: ChecklistItem[] = [
  { id: "head", label: "Before you start", kind: "section" },
  { id: "guard", label: "Guard intact?", kind: "pass_fail", required: true },
  {
    id: "why",
    label: "Guard fixed again?",
    kind: "pass_fail",
    show_if: { item: "guard", answer: "fail" },
  },
  { id: "bar", label: "Air pressure", kind: "number", unit: "bar", min: 5, max: 7 },
  { id: "hours", label: "Hours counter", kind: "number" },
  { id: "note", label: "Anything else?", kind: "text" },
  { id: "photo", label: "Photo of the panel", kind: "photo", required: true },
  { id: "sign", label: "Operator", kind: "signature", required: true },
];

const ITEM_IDS = ITEMS.map((i) => i.id);

async function inputOf(extra: Partial<InspectionInput> = {}): Promise<InspectionInput> {
  return {
    ids: await inspectionIds("seed-1", NOW, ITEM_IDS),
    siteId: SITE_1,
    assetId: ASSET,
    procedureId: "01PROCEDUREFIXTUREROWID00",
    title: "Start-up check",
    version: 3,
    items: ITEMS,
    answers: {
      guard: { pass: true },
      bar: { value: 6 },
      hours: { value: 1200 },
    },
    personId: RUNNER,
    byName: "Olga",
    words: WORDS,
    ...extra,
  };
}

/** The check's own append: the last write of a batch (the remarks a No makes come ahead of it). */
function appendOf(writes: readonly { entity: string; payload: Payload }[]) {
  const last = writes.at(-1);
  expect(last?.entity).toBe("inspection");
  return last as { entity: string; entity_id?: string; payload: Payload };
}

describe("inspectionWrites (contracts §170.4), the pure builder", () => {
  it("one inspection append: the shown Yes / No and number items in order, nothing a check skips", async () => {
    const writes = inspectionWrites(await inputOf());
    expect(writes).toHaveLength(1);
    const [write] = writes;
    expect(write).toMatchObject({ entity: "inspection", kind: "append" });
    expect(write?.entity_id).toBe((await inspectionIds("seed-1", NOW)).inspection);
    expect(write?.payload).toEqual({
      site_id: SITE_1,
      asset_id: ASSET,
      procedure_id: "01PROCEDUREFIXTUREROWID00",
      title: "Start-up check",
      version: 3,
      by_name: "Olga",
      answers: [
        { item_id: "guard", label: "Guard intact?", kind: "pass_fail", pass: true },
        {
          item_id: "bar",
          label: "Air pressure",
          kind: "number",
          pass: true,
          value: 6,
          unit: "bar",
          min: 5,
          max: 7,
        },
        { item_id: "hours", label: "Hours counter", kind: "number", pass: true, value: 1200 },
      ],
    });
    // no `by`, no `at`: the client fills them with the actor and the moment
    expect(write?.payload).not.toHaveProperty("by");
    expect(write?.payload).not.toHaveProperty("at");
  });

  it("show_if: an item waits for its verdict, and an answer to an item that hides again is dropped", async () => {
    // guard = Yes: «Guard fixed again?» stays hidden, whatever was answered before
    const hidden = inspectionWrites(
      await inputOf({
        answers: {
          guard: { pass: true },
          why: { pass: true },
          bar: { value: 6 },
          hours: { value: 1 },
        },
      }),
    );
    expect(
      ((hidden[0]?.payload.answers ?? []) as { item_id: string }[]).map((a) => a.item_id),
    ).toEqual(["guard", "bar", "hours"]);
    // guard = No: it is shown, in its place, and must be answered
    const shown = inspectionWrites(
      await inputOf({
        answers: {
          guard: { pass: false },
          why: { pass: true },
          bar: { value: 6 },
          hours: { value: 1 },
        },
      }),
    );
    expect(
      ((appendOf(shown).payload.answers ?? []) as { item_id: string }[]).map((a) => a.item_id),
    ).toEqual(["guard", "why", "bar", "hours"]);
    expect(shownCheckItems(ITEMS, { guard: { pass: false } }).map((i) => i.id)).toEqual([
      "head",
      "guard",
      "why",
      "bar",
      "hours",
    ]);
    // no answer yet: the conditional item is hidden, the heading shown, text / photo / signature never
    expect(shownCheckItems(ITEMS, {}).map((i) => i.id)).toEqual(["head", "guard", "bar", "hours"]);
    // flipping the guard back to Yes drops the answer to «why» again
    const flipped = checkAnswers(ITEMS, {
      guard: { pass: true },
      why: { pass: false },
      bar: { value: 6 },
      hours: { value: 1 },
    });
    expect(flipped.map((a) => a.item_id)).toEqual(["guard", "bar", "hours"]);
  });

  it("a number out of its limits is a No; the count of No is derived, never stored", async () => {
    const answers = checkAnswers(ITEMS, {
      guard: { pass: false },
      why: { pass: false },
      bar: { value: 7.2 },
      hours: { value: 1200 },
    });
    expect(answers.map((a) => [a.item_id, a.pass])).toEqual([
      ["guard", false],
      ["why", false],
      ["bar", false],
      ["hours", true],
    ]);
    expect(noCount(answers)).toBe(3);
    // the limits are inclusive, a missing limit is open on that side
    const edge = (value: number) =>
      checkAnswers(ITEMS, { guard: { pass: true }, bar: { value }, hours: { value: 0 } }).find(
        (a) => a.item_id === "bar",
      )?.pass;
    expect(edge(5)).toBe(true);
    expect(edge(7)).toBe(true);
    expect(edge(4.99)).toBe(false);
    expect(edge(7.01)).toBe(false);
    const open: ChecklistItem[] = [{ id: "n", label: "Level", kind: "number", min: 10 }];
    expect(checkAnswers(open, { n: { value: 1_000_000 } })[0]?.pass).toBe(true);
    expect(checkAnswers(open, { n: { value: 9 } })[0]?.pass).toBe(false);
    // the batch never carries a count of No
    const [write] = inspectionWrites(await inputOf());
    expect(Object.keys(write?.payload ?? {})).not.toContain("no_count");
    const withNo = inspectionWrites(
      await inputOf({
        answers: {
          guard: { pass: false },
          why: { pass: true },
          bar: { value: 6 },
          hours: { value: 1 },
        },
      }),
    );
    expect(Object.keys(appendOf(withNo).payload)).not.toContain("no_count");
  });

  it("every shown item must be answered: Done waits, and a build with a gap throws", async () => {
    expect(checkComplete(ITEMS, {})).toBe(false);
    expect(checkComplete(ITEMS, { guard: { pass: true }, bar: { value: 6 } })).toBe(false);
    expect(
      checkComplete(ITEMS, { guard: { pass: true }, bar: { value: 6 }, hours: { value: 1 } }),
    ).toBe(true);
    // a shown conditional item joins the gate
    expect(
      checkComplete(ITEMS, { guard: { pass: false }, bar: { value: 6 }, hours: { value: 1 } }),
    ).toBe(false);
    expect(
      checkComplete(ITEMS, {
        guard: { pass: false },
        why: { pass: true },
        bar: { value: 6 },
        hours: { value: 1 },
      }),
    ).toBe(true);
    // a number is not answered by NaN or by nothing
    expect(
      checkComplete(ITEMS, {
        guard: { pass: true },
        bar: { value: Number.NaN },
        hours: { value: 1 },
      }),
    ).toBe(false);
    await expect(
      (async () => inspectionWrites(await inputOf({ answers: { guard: { pass: true } } })))(),
    ).rejects.toThrow(/not answered/);
  });

  it("a procedure with nothing a check asks is no check", async () => {
    const kinds: ChecklistItem[] = [
      { id: "s", label: "Heading", kind: "section" },
      { id: "t", label: "Note", kind: "text" },
      { id: "p", label: "Photo", kind: "photo" },
      { id: "g", label: "Sign", kind: "signature" },
    ];
    expect(hasCheckableItem(kinds)).toBe(false);
    expect(hasCheckableItem([])).toBe(false);
    expect(hasCheckableItem(null)).toBe(false);
    expect(hasCheckableItem(ITEMS)).toBe(true);
    expect(checkComplete(kinds, {})).toBe(false);
    expect(() => checkAnswers(kinds, {})).toThrow(/at least one/);
  });

  it("at most fifty answers (the checklist's own limit), and the same seed gives the same id", async () => {
    const fifty: ChecklistItem[] = Array.from({ length: 50 }, (_, i) => ({
      id: `i${i}`,
      label: `Item ${i}`,
      kind: "pass_fail",
    }));
    const yes = Object.fromEntries(fifty.map((i) => [i.id, { pass: true }]));
    expect(checkAnswers(fifty, yes)).toHaveLength(50);
    const a = await inspectionIds("seed-1", NOW);
    const b = await inspectionIds("seed-2", NOW);
    expect(a.inspection).not.toBe(b.inspection);
    expect((await inspectionIds("seed-1", NOW)).inspection).toBe(a.inspection);
    expect(inspectionWrites(await inputOf())).toEqual(inspectionWrites(await inputOf()));
    // without a procedure id or a name the payload leaves them out
    const bare = inspectionWrites(await inputOf({ procedureId: null, byName: null }));
    expect(bare[0]?.payload).not.toHaveProperty("procedure_id");
    expect(bare[0]?.payload).not.toHaveProperty("by_name");
  });
});

describe("isMachineCheck: the one question of the phone's Home and the server's digest (contracts §171.5)", () => {
  const procedure = (extra: Record<string, unknown> = {}) => ({
    site_id: SITE_1,
    title: "Start-up check",
    checklist: { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] },
    active: true,
    operator_check: true,
    ...extra,
  });

  it("a live, active, flagged procedure of the machine's site or org-wide with a Yes / No or number item", () => {
    expect(isMachineCheck(procedure(), SITE_1)).toBe(true);
    expect(isMachineCheck(procedure({ site_id: null }), SITE_1)).toBe(true);
    expect(isMachineCheck(procedure({ site_id: undefined }), SITE_2)).toBe(true);
    const number = { id: "n", label: "Pressure", kind: "number" };
    expect(isMachineCheck(procedure({ checklist: { version: 1, items: [number] } }), SITE_1)).toBe(
      true,
    );
  });

  it("none: not found, unflagged, inactive, deleted, another site's, nothing to answer, a broken checklist", () => {
    expect(isMachineCheck(undefined, SITE_1)).toBe(false);
    expect(isMachineCheck(procedure({ operator_check: false }), SITE_1)).toBe(false);
    expect(isMachineCheck(procedure({ operator_check: undefined }), SITE_1)).toBe(false);
    expect(isMachineCheck(procedure({ active: false }), SITE_1)).toBe(false);
    expect(isMachineCheck(procedure({ deleted_at: 5 }), SITE_1)).toBe(false);
    expect(isMachineCheck(procedure(), SITE_2)).toBe(false);
    const text = [
      { id: "s", label: "Heading", kind: "section" },
      { id: "t", label: "Note", kind: "text" },
      { id: "p", label: "Photo", kind: "photo" },
      { id: "g", label: "Sign", kind: "signature" },
    ];
    expect(isMachineCheck(procedure({ checklist: { version: 1, items: text } }), SITE_1)).toBe(
      false,
    );
    for (const checklist of [
      null,
      "broken",
      7,
      [],
      {},
      { items: "x" },
      { items: [null, 3, "x"] },
    ]) {
      expect(isMachineCheck(procedure({ checklist }), SITE_1), JSON.stringify(checklist)).toBe(
        false,
      );
    }
  });

  it("reads the checklist as the app does: an item without an id or a label is skipped, an unknown kind is a Yes / No", () => {
    const only = (...items: unknown[]) =>
      isMachineCheck(procedure({ checklist: { version: 1, items } }), SITE_1);
    expect(only({ label: "No id", kind: "pass_fail" })).toBe(false);
    expect(only({ id: "x", kind: "pass_fail" })).toBe(false);
    expect(only({ id: "x", label: 5, kind: "pass_fail" })).toBe(false);
    expect(only({ id: "x", label: "From a newer build", kind: "thermometer" })).toBe(true);
    expect(only({ id: "x", label: "No kind" })).toBe(true);
    expect(
      only({ id: "t", label: "Text", kind: "text" }, { id: "n", label: "N", kind: "number" }),
    ).toBe(true);
  });
});

describe("a No becomes a remark (contracts §170.5), the pure builder", () => {
  /** The guard and the pressure are No; «Guard fixed again?» is shown by the guard's No. */
  const NOS: InspectionInput["answers"] = {
    guard: { pass: false },
    why: { pass: true },
    bar: { value: 7.2 },
    hours: { value: 5 },
  };

  it("one remark per No ahead of the append, none for a Yes; each No answer names its remark", async () => {
    const input = await inputOf({ answers: NOS });
    const writes = inspectionWrites(input);
    expect(writes.map((w) => `${w.entity}.${w.kind}`)).toEqual([
      "request.create",
      "request.create",
      "inspection.append",
    ]);
    const [guard, bar, check] = writes;
    expect(guard).toMatchObject({
      entity_id: input.ids.items.guard?.remark,
      payload: {
        site_id: SITE_1,
        asset_id: ASSET,
        kind: "remark",
        floor_only: false,
        title: "Guard intact?",
        description: WORDS.fromCheck,
        status: "new",
        reporter_id: RUNNER,
        reporter_name: "Olga",
      },
    });
    expect(bar?.payload.title).toBe("Air pressure: 7.2 bar (5–7)");
    // the answers: a Yes (the conditional «why», the hours) names no remark, a No names its own
    const answers = appendOf(writes).payload.answers as { item_id: string; remark_id?: string }[];
    expect(answers.map((a) => [a.item_id, a.remark_id])).toEqual([
      ["guard", input.ids.items.guard?.remark],
      ["why", undefined],
      ["bar", input.ids.items.bar?.remark],
      ["hours", undefined],
    ]);
    expect(check?.entity_id).toBe(input.ids.inspection);
    // all Yes → the append alone
    expect(inspectionWrites(await inputOf())).toHaveLength(1);
  });

  it("the runner's text is the description, else «From the check …»; no name, no reporter_name", async () => {
    const written = inspectionWrites(
      await inputOf({
        answers: NOS,
        byName: null,
        extras: { guard: { text: "  The guard is bent  " } },
      }),
    );
    expect(written[0]?.payload.description).toBe("The guard is bent");
    expect(written[0]?.payload).not.toHaveProperty("reporter_name");
    expect(written[1]?.payload.description).toBe(WORDS.fromCheck);
  });

  it("a photo is linked to the remark as a photo, after it and ahead of the append, once", async () => {
    const input = await inputOf({ answers: NOS, extras: { bar: { photoSha: SHA } } });
    const writes = inspectionWrites(input);
    expect(writes.map((w) => `${w.entity}.${w.kind}`)).toEqual([
      "request.create",
      "request.create",
      "attachment_link.append",
      "inspection.append",
    ]);
    expect(writes[2]).toMatchObject({
      entity_id: input.ids.items.bar?.link,
      payload: {
        blob_sha: SHA,
        entity: "request",
        entity_id: input.ids.items.bar?.remark,
        kind: "photo",
      },
    });
    // a photo or text given to a Yes item is ignored
    const ignored = inspectionWrites(
      await inputOf({ extras: { guard: { text: "fine", photoSha: SHA } } }),
    );
    expect(ignored).toHaveLength(1);
  });

  it("a long item's words are cut as a remark's title (120 on a word boundary), a number's limits are spelled", async () => {
    const long = `${"word ".repeat(40)}end`;
    const title = checkRemarkTitle({ item_id: "x", label: long, kind: "pass_fail", pass: false });
    expect(title.length).toBeLessThanOrEqual(CHECK_REMARK_TITLE_MAX + 1);
    expect(title.endsWith("word…")).toBe(true);
    const base = { item_id: "n", label: "Level", kind: "number" as const, pass: false };
    expect(checkRemarkTitle({ ...base, value: 4, unit: "bar", min: 5, max: 7 })).toBe(
      "Level: 4 bar (5–7)",
    );
    expect(checkRemarkTitle({ ...base, value: 4, min: 5 })).toBe("Level: 4 (≥ 5)");
    expect(checkRemarkTitle({ ...base, value: 9.12345, unit: "bar", max: 7 })).toBe(
      "Level: 9.123 bar (≤ 7)",
    );
    expect(checkRemarkTitle({ ...base, label: "  Level \n high ", value: 8, max: 7 })).toBe(
      "Level high: 8 (≤ 7)",
    );
  });

  it("Still no: the earlier No's remark is still new → a plain comment (and the photo) on it, no second remark", async () => {
    const earlier = "01EARLIERREMARKROWID00000";
    const input = await inputOf({
      answers: NOS,
      still: { guard: earlier },
      extras: { guard: { text: "still bent", photoSha: SHA } },
    });
    const writes = inspectionWrites(input);
    expect(writes.map((w) => `${w.entity}.${w.kind}`)).toEqual([
      "comment.append",
      "attachment_link.append",
      "request.create",
      "inspection.append",
    ]);
    expect(writes[0]).toMatchObject({
      entity_id: input.ids.items.guard?.comment,
      payload: { entity: "request", entity_id: earlier, body: `${WORDS.stillNo}\nstill bent` },
    });
    expect(writes[0]?.payload).not.toHaveProperty("kind");
    expect(writes[1]?.payload).toMatchObject({
      entity: "request",
      entity_id: earlier,
      kind: "photo",
    });
    // the pressure has no earlier remark: a new one
    expect(writes[2]?.entity_id).toBe(input.ids.items.bar?.remark);
    const answers = appendOf(writes).payload.answers as { item_id: string; remark_id?: string }[];
    expect(answers.find((a) => a.item_id === "guard")?.remark_id).toBe(earlier);
    expect(answers.find((a) => a.item_id === "bar")?.remark_id).toBe(input.ids.items.bar?.remark);
    // without words the comment is the line alone
    const bare = inspectionWrites(await inputOf({ answers: NOS, still: { guard: earlier } }));
    expect(bare[0]?.payload.body).toBe(WORDS.stillNo);
  });

  it("the ids come from one seed and the item: the same seed builds the same batch, another seed another", async () => {
    const a = await inspectionIds("seed-1", NOW, ITEM_IDS);
    const b = await inspectionIds("seed-1", NOW, [...ITEM_IDS].reverse());
    expect(b).toEqual(a);
    expect(await inspectionIds("seed-2", NOW, ITEM_IDS)).not.toEqual(a);
    const all = Object.values(a.items).flatMap((i) => [i.remark, i.comment, i.link]);
    expect(new Set([...all, a.inspection]).size).toBe(all.length + 1);
    expect(inspectionWrites(await inputOf({ answers: NOS }))).toEqual(
      inspectionWrites(await inputOf({ answers: NOS })),
    );
    // an item the ids were not made for cannot make a remark
    await expect(
      (async () =>
        inspectionWrites(
          await inputOf({ ids: await inspectionIds("seed-1", NOW, ["bar"]), answers: NOS }),
        ))(),
    ).rejects.toThrow(/no ids for the item/);
  });
});

// ----- through the authority -----

type Who = "admin" | "manager" | "manager2" | "technician" | "operator" | "operator2" | "viewer";
const WHO: readonly Who[] = [
  "admin",
  "manager",
  "manager2",
  "technician",
  "operator",
  "operator2",
  "viewer",
];
const ROLE_OF: Record<Who, Role> = {
  admin: "admin",
  manager: "manager",
  manager2: "manager",
  technician: "technician",
  operator: "operator",
  operator2: "operator",
  viewer: "viewer",
};

async function world(seed: number) {
  const stand = await createStand({ seed, systemWrites: true });
  const nodes = new Map<Who, TestNode>();
  let offset = 10;
  for (const who of WHO) {
    const node = await createTestNode({
      seed: seed + offset,
      // a second manager holds both sites: the matrix lets them name site 2, the invariant must not
      actor: actor(`${who}${seed}`, ROLE_OF[who], who === "manager2" ? [SITE_1, SITE_2] : [SITE_1]),
      clock: stand.clock,
    });
    offset += 10;
    await enrol(stand, node);
    nodes.set(who, node);
  }
  const node = (w: Who): TestNode => nodes.get(w) as TestNode;
  const tick = () => stand.clock.advance(1000);
  const system = async (
    entity: string,
    id: string,
    kind: "create" | "update" | "delete",
    payload: Payload,
  ) => {
    tick();
    await pushAccepted(stand.authority, stand.system, [
      await stand.system.op(entity, id, kind, payload),
    ]);
  };
  const assetId = stand.system.newId();
  await system("asset", assetId, "create", { site_id: SITE_1, name: "Filler" });
  /** A procedure of `site` (null = org-wide) with the switch on or off. */
  const procedure = async (
    site: string | null,
    extra: Record<string, unknown> = { operator_check: true },
  ) => {
    const id = stand.system.newId();
    await system("procedure", id, "create", {
      site_id: site,
      title: "Start-up check",
      checklist: { version: 3, items: ITEMS },
      ...extra,
    });
    return id;
  };
  const push = async (w: Who, ops: Op[]) => {
    tick();
    const res = await stand.authority.push(ops, { node_id: node(w).node_id });
    return { accepted: res.accepted.length, rejected: res.rejected.map((r) => r.reason) };
  };
  const state = (entity: string, id: string): Payload | null => {
    const s = stand.authority.store.get(entity, id);
    return s ? (s.fields as Payload) : null;
  };
  /** The check an operator's screen builds, signed by `w`. */
  const check = async (
    w: Who,
    extra: Partial<InspectionInput> = {},
    answers: InspectionInput["answers"] = {
      guard: { pass: false },
      why: { pass: true },
      bar: { value: 7.2 },
      hours: { value: 5 },
    },
  ) => {
    const n = node(w);
    const writes = inspectionWrites({
      ids: await inspectionIds(n.newId(), stand.clock.now(), ITEM_IDS),
      siteId: SITE_1,
      assetId,
      procedureId: null,
      title: "Start-up check",
      version: 3,
      items: ITEMS,
      answers,
      personId: n.actor.actor_id,
      byName: `Name of ${w}`,
      words: WORDS,
      ...extra,
    });
    const ops: Op[] = [];
    for (const write of writes) {
      ops.push(await n.op(write.entity, write.entity_id ?? n.newId(), write.kind, write.payload));
    }
    return { writes, ops, id: writes.at(-1)?.entity_id as string };
  };
  const pulled = async (w: Who) =>
    (await stand.authority.pull(0, { node_id: node(w).node_id })).ops;
  return { stand, node, tick, system, procedure, push, state, check, pulled, assetId };
}

describe("an operator's check through the authority (contracts §170.2, §170.3)", () => {
  it("the operator's batch is accepted whole, born complete, as themselves", async () => {
    const w = await world(17001);
    const b = await w.check("operator");
    const res = await w.push("operator", b.ops);
    expect(res.rejected).toEqual([]);
    // two No (the guard, the pressure) → two remarks, ahead of the one check
    expect(res.accepted).toBe(3);
    const row = w.state("inspection", b.id);
    expect(row).toMatchObject({
      site_id: SITE_1,
      asset_id: w.assetId,
      title: "Start-up check",
      version: 3,
      by: w.node("operator").actor.actor_id,
      by_name: "Name of operator",
    });
    // «Guard intact?» No, «Guard fixed again?» Yes, the pressure out of limits
    expect(((row?.answers ?? []) as { pass: boolean }[]).filter((a) => !a.pass)).toHaveLength(2);
    expect(row?.answers as unknown[]).toHaveLength(4);
    // a technician, a manager and an admin run checks too
    for (const who of ["technician", "manager", "admin"] as const) {
      const c = await w.check(who);
      expect((await w.push(who, c.ops)).rejected).toEqual([]);
    }
  });

  it("a viewer's check is refused by the matrix, and nobody appends as someone else", async () => {
    const w = await world(17002);
    const viewer = await w.check("viewer", {}, ALL_YES);
    const refused = await w.push("viewer", viewer.ops);
    expect(refused.accepted).toBe(0);
    expect(refused.rejected[0]).toMatch(/viewer may not append inspection/);
    // an operator signing a row whose `by` names a colleague
    const n = w.node("operator");
    const forged = await n.op("inspection", n.newId(), "append", {
      ...(await w.check("operator", {}, ALL_YES)).writes[0]?.payload,
      by: w.node("technician").actor.actor_id,
      at: w.stand.clock.now(),
    });
    const res = await w.push("operator", [forged]);
    expect(res.accepted).toBe(0);
    expect(res.rejected[0]).toMatch(/appended by its author only/);
  });

  it("a check is never updated; a manager retracts a wrong one and an operator cannot", async () => {
    const w = await world(17003);
    const b = await w.check("operator", {}, ALL_YES);
    await w.push("operator", b.ops);
    const n = w.node("operator");
    const update = await n.op("inspection", b.id, "update", { title: "Edited" });
    const refused = await w.push("operator", [update]);
    expect(refused.accepted).toBe(0);
    expect(refused.rejected[0]).toMatch(/kind_mismatch/);
    expect(w.state("inspection", b.id)?.title).toBe("Start-up check");

    const retractOf = async (who: Who, target: string) => {
      const m = w.node(who);
      const { id: _id, ...original } = w.state("inspection", target) as Payload;
      return m.op("inspection", m.newId(), "retract", {
        ...original,
        retracts: target,
        by: m.actor.actor_id,
        at: w.stand.clock.now(),
      });
    };
    const mine = await retractOf("operator", b.id);
    const byOperator = await w.push("operator", [mine]);
    expect(byOperator.accepted).toBe(0);
    expect(byOperator.rejected[0]).toMatch(/operator may not retract checks/);
    const byManager = await w.push("manager", [await retractOf("manager", b.id)]);
    expect(byManager.rejected).toEqual([]);
    expect(byManager.accepted).toBe(1);
  });

  it("a check sits on its machine's site; a machine deleted meanwhile refuses it; a deleted procedure refuses nothing", async () => {
    const w = await world(17004);
    // a manager of both sites names site 2 for a machine of site 1
    const wrong = await w.check("manager2", { siteId: SITE_2 }, ALL_YES);
    const refused = await w.push("manager2", wrong.ops);
    expect(refused.accepted).toBe(0);
    expect(refused.rejected).toEqual([INSPECTION_SITE_MISMATCH]);
    // a check whose procedure was deleted while the phone was offline is accepted
    const procedureId = await w.procedure(SITE_1);
    await w.system("procedure", procedureId, "delete", { deleted_at: w.stand.clock.now() });
    const orphan = await w.check("operator", { procedureId }, ALL_YES);
    expect((await w.push("operator", orphan.ops)).rejected).toEqual([]);
    expect(w.state("inspection", orphan.id)?.procedure_id).toBe(procedureId);
    // a machine that is not there at all is the foreign key's
    const ghost = await w.check("operator", { assetId: w.stand.system.newId() }, ALL_YES);
    expect((await w.push("operator", ghost.ops)).rejected[0]).toMatch(/fk_missing: asset_id/);
    // the machine deleted meanwhile
    const spare = w.stand.system.newId();
    await w.system("asset", spare, "create", { site_id: SITE_1, name: "Spare" });
    await w.system("asset", spare, "delete", { deleted_at: w.stand.clock.now() });
    const late = await w.check("operator", { assetId: spare }, ALL_YES);
    const gone = await w.push("operator", late.ops);
    expect(gone.accepted).toBe(0);
    expect(gone.rejected).toEqual(["parent_deleted: asset"]);
  });

  it("a replayed batch with the same ids is never written twice", async () => {
    const w = await world(17005);
    const b = await w.check("operator");
    expect((await w.push("operator", b.ops)).accepted).toBe(3);
    // the screen retried: the same writes signed again, each as a new op of the same record
    const n = w.node("operator");
    const retry: Op[] = [];
    for (const write of b.writes) {
      retry.push(await n.op(write.entity, write.entity_id ?? n.newId(), write.kind, write.payload));
    }
    const again = await w.push("operator", retry);
    expect(again.accepted).toBe(0);
    // the check and each remark of it: refused, never written twice
    expect(again.rejected).toEqual(["already_exists", "already_exists", "already_exists"]);
    expect(
      [...w.stand.authority.store.scan("inspection")].filter((s) => s.entity_id === b.id),
    ).toHaveLength(1);
    expect(
      [...w.stand.authority.store.scan("request")].filter((s) => s.fields.kind === "remark"),
    ).toHaveLength(2);
  });

  it("every role of the site receives the check; nobody of another site does", async () => {
    const w = await world(17006);
    const other = await createTestNode({
      seed: 17099,
      actor: actor("elsewhere", "operator", [SITE_2]),
      clock: w.stand.clock,
    });
    await enrol(w.stand, other);
    const b = await w.check("operator");
    await w.push("operator", b.ops);
    for (const who of ["operator2", "technician", "viewer", "manager", "admin"] as const) {
      const ops = await w.pulled(who);
      expect(ops.some((op) => op.entity === "inspection" && op.entity_id === b.id)).toBe(true);
    }
    const theirs = (await w.stand.authority.pull(0, { node_id: other.node_id })).ops;
    expect(theirs.some((op) => op.entity === "inspection")).toBe(false);
  });
});

describe("a No's remark through the authority (contracts §170.5, §165.3)", () => {
  const NOS = {
    guard: { pass: false },
    why: { pass: true },
    bar: { value: 7.2 },
    hours: { value: 5 },
  };

  it("the operator's whole batch — remarks, a photo link, the check — is accepted; the mechanics receive the remark", async () => {
    const w = await world(17301);
    const b = await w.check(
      "operator",
      { extras: { guard: { text: "bent", photoSha: SHA } } },
      NOS,
    );
    const res = await w.push("operator", b.ops);
    expect(res.rejected).toEqual([]);
    expect(res.accepted).toBe(4);
    const [guard, link, bar] = b.writes;
    expect(w.state("request", guard?.entity_id as string)).toMatchObject({
      kind: "remark",
      floor_only: false,
      title: "Guard intact?",
      description: "bent",
      status: "new",
      reporter_id: w.node("operator").actor.actor_id,
      reporter_name: "Name of operator",
    });
    expect(w.state("attachment_link", link?.entity_id as string)).toMatchObject({
      entity: "request",
      entity_id: guard?.entity_id,
      kind: "photo",
      blob_sha: SHA,
    });
    expect(w.state("request", bar?.entity_id as string)?.title).toBe("Air pressure: 7.2 bar (5–7)");
    const answers = w.state("inspection", b.id)?.answers as {
      item_id: string;
      remark_id?: string;
    }[];
    expect(answers.find((a) => a.item_id === "guard")?.remark_id).toBe(guard?.entity_id);
    // the technician, a colleague operator, the manager and the admin read the remark
    for (const who of ["technician", "operator2", "manager", "admin"] as const) {
      const ops = await w.pulled(who);
      expect(ops.some((op) => op.entity === "request" && op.entity_id === guard?.entity_id)).toBe(
        true,
      );
    }
  });

  it("Still no: another operator's next check adds a comment and a photo to the open remark, makes no second one", async () => {
    const w = await world(17302);
    const first = await w.check("operator", {}, NOS);
    expect((await w.push("operator", first.ops)).rejected).toEqual([]);
    const remarkId = first.writes[0]?.entity_id as string;
    const second = await w.check(
      "operator2",
      {
        still: { guard: remarkId, bar: first.writes[1]?.entity_id },
        extras: { guard: { photoSha: SHA } },
      },
      NOS,
    );
    expect(second.writes.map((x) => `${x.entity}.${x.kind}`)).toEqual([
      "comment.append",
      "attachment_link.append",
      "comment.append",
      "inspection.append",
    ]);
    const res = await w.push("operator2", second.ops);
    expect(res.rejected).toEqual([]);
    expect(
      [...w.stand.authority.store.scan("request")].filter((s) => s.fields.kind === "remark"),
    ).toHaveLength(2);
    const comments = [...w.stand.authority.store.scan("comment")].filter(
      (s) => s.fields.entity_id === remarkId,
    );
    expect(comments).toHaveLength(1);
    expect(comments[0]?.fields).toMatchObject({
      body: WORDS.stillNo,
      by: w.node("operator2").actor.actor_id,
    });
    expect(comments[0]?.fields.kind ?? null).toBeNull();
    // the technician's pull carries the comment on the remark
    const ops = await w.pulled("technician");
    expect(
      ops.filter((op) => op.entity === "comment" && op.payload.entity_id === remarkId),
    ).toHaveLength(1);
  });

  it("a retracted check leaves its remarks standing, and the next check makes its own", async () => {
    const w = await world(17303);
    const first = await w.check("operator", {}, NOS);
    await w.push("operator", first.ops);
    const m = w.node("manager");
    const { id: _id, ...original } = w.state("inspection", first.id) as Payload;
    const retract = await m.op("inspection", m.newId(), "retract", {
      ...original,
      retracts: first.id,
      by: m.actor.actor_id,
      at: w.stand.clock.now(),
    });
    expect((await w.push("manager", [retract])).rejected).toEqual([]);
    expect(w.state("request", first.writes[0]?.entity_id as string)?.status).toBe("new");
    const next = await w.check("operator", {}, NOS);
    expect((await w.push("operator", next.ops)).rejected).toEqual([]);
    expect(
      [...w.stand.authority.store.scan("request")].filter((s) => s.fields.kind === "remark"),
    ).toHaveLength(4);
  });

  it("a viewer's check, remarks and all, is refused by the matrix", async () => {
    const w = await world(17304);
    const b = await w.check("viewer", {}, NOS);
    const res = await w.push("viewer", b.ops);
    expect(res.accepted).toBe(0);
    expect(
      [...w.stand.authority.store.scan("inspection")].filter((s) => s.entity_id === b.id),
    ).toHaveLength(0);
  });
});

describe("check_procedure_out_of_scope: a machine's check is a live flagged procedure in scope (contracts §170.2)", () => {
  it("accepts a flagged site procedure and an org-wide one, and none", async () => {
    const w = await world(17101);
    const site = await w.procedure(SITE_1);
    const org = await w.procedure(null);
    for (const id of [site, org]) {
      const m = w.node("manager");
      const res = await w.push("manager", [
        await m.op("asset", w.assetId, "update", { check_procedure_id: id }),
      ]);
      expect(res.rejected).toEqual([]);
      expect(w.state("asset", w.assetId)?.check_procedure_id).toBe(id);
    }
    const m = w.node("manager");
    const cleared = await w.push("manager", [
      await m.op("asset", w.assetId, "update", { check_procedure_id: null }),
    ]);
    expect(cleared.rejected).toEqual([]);
    // a create names one too
    const created = await w.push("manager", [
      await m.op("asset", m.newId(), "create", {
        site_id: SITE_1,
        name: "Capper",
        check_procedure_id: site,
      }),
    ]);
    expect(created.rejected).toEqual([]);
  });

  it("refuses an unflagged, another site's, a deleted and an unknown procedure", async () => {
    const w = await world(17102);
    const m = w.node("manager");
    const name = async (id: string) =>
      (
        await w.push("manager", [
          await m.op("asset", w.assetId, "update", { check_procedure_id: id }),
        ])
      ).rejected;
    const unflagged = await w.procedure(SITE_1, { operator_check: false });
    const otherSite = await w.procedure(SITE_2);
    const deleted = await w.procedure(SITE_1);
    await w.system("procedure", deleted, "delete", { deleted_at: w.stand.clock.now() });
    expect(await name(unflagged)).toEqual([CHECK_PROCEDURE_OUT_OF_SCOPE]);
    expect(await name(otherSite)).toEqual([CHECK_PROCEDURE_OUT_OF_SCOPE]);
    expect(await name(deleted)).toEqual([CHECK_PROCEDURE_OUT_OF_SCOPE]);
    expect(await name(w.stand.system.newId())).toEqual([CHECK_PROCEDURE_OUT_OF_SCOPE]);
    expect(w.state("asset", w.assetId)?.check_procedure_id ?? null).toBeNull();
    // a create that names a refused one is refused too
    const created = await w.push("manager", [
      await m.op("asset", m.newId(), "create", {
        site_id: SITE_1,
        name: "Capper",
        check_procedure_id: unflagged,
      }),
    ]);
    expect(created.rejected).toEqual([CHECK_PROCEDURE_OUT_OF_SCOPE]);
  });

  it("an unmark or a delete later refuses nothing; a move of the machine is judged again", async () => {
    const w = await world(17103);
    const m = w.node("manager2");
    const site = await w.procedure(SITE_1);
    const org = await w.procedure(null);
    expect(
      (
        await w.push("manager2", [
          await m.op("asset", w.assetId, "update", { check_procedure_id: site }),
        ])
      ).rejected,
    ).toEqual([]);
    // the manager unmarks the procedure: the entry hides, the asset's other edits still pass …
    await w.system("procedure", site, "update", { operator_check: false });
    expect(
      (await w.push("manager2", [await m.op("asset", w.assetId, "update", { name: "Filler 2" })]))
        .rejected,
    ).toEqual([]);
    // … and the same values written again (a form resend) pass
    expect(
      (
        await w.push("manager2", [
          await m.op("asset", w.assetId, "update", { check_procedure_id: site }),
        ])
      ).rejected,
    ).toEqual([]);
    // a delete likewise
    await w.system("procedure", site, "delete", { deleted_at: w.stand.clock.now() });
    expect(
      (await w.push("manager2", [await m.op("asset", w.assetId, "update", { name: "Filler 3" })]))
        .rejected,
    ).toEqual([]);
    // a move to the other site keeps an org-wide check but not a site-bound one
    const other = await w.procedure(SITE_1);
    expect(
      (
        await w.push("manager2", [
          await m.op("asset", w.assetId, "update", { check_procedure_id: other }),
        ])
      ).rejected,
    ).toEqual([]);
    const moved = await w.push("manager2", [
      await m.op("asset", w.assetId, "update", { site_id: SITE_2 }),
    ]);
    expect(moved.rejected).toEqual([CHECK_PROCEDURE_OUT_OF_SCOPE]);
    expect(
      (
        await w.push("manager2", [
          await m.op("asset", w.assetId, "update", { check_procedure_id: org }),
        ])
      ).rejected,
    ).toEqual([]);
    const movedOrg = await w.push("manager2", [
      await m.op("asset", w.assetId, "update", { site_id: SITE_2 }),
    ]);
    expect(movedOrg.rejected).toEqual([]);
  });

  it("a technician cannot name a machine's check: it is the asset's rule, a manager's", async () => {
    const w = await world(17104);
    const site = await w.procedure(SITE_1);
    const t = w.node("technician");
    const res = await w.push("technician", [
      await t.op("asset", w.assetId, "update", { check_procedure_id: site }),
    ]);
    expect(res.accepted).toBe(0);
    expect(res.rejected[0]).toMatch(/technician may not update asset/);
  });
});

// ----- an older build that does not know the entity -----

/** The registry of a build before `inspection`: every synced entity but that one (contracts §170, Old clients). */
function olderRegistry(): PolicyRegistry {
  return new PolicyRegistry(
    SYNCED_ENTITIES.filter((e) => e !== "inspection").map(schemaPolicy),
    SCHEMA_VERSION,
  );
}

describe("an older build skips `inspection` ops as an unknown entity (contracts §170, Old clients)", () => {
  it("EntityStore.apply answers unknown_entity and throws nothing; the store holds nothing", async () => {
    const w = await world(17201);
    const b = await w.check("operator");
    await w.push("operator", b.ops);
    const accepted = (await w.pulled("operator2")).find(
      (op) => op.entity === "inspection" && op.entity_id === b.id,
    );
    expect(accepted).toBeDefined();
    const old = new EntityStore(olderRegistry());
    expect(old.apply(accepted as NonNullable<typeof accepted>)).toEqual({
      applied: false,
      reason: "unknown_entity",
    });
    expect(old.get("inspection", b.id)).toBeUndefined();
    const current = new EntityStore(schemaPolicyRegistry());
    expect(current.apply(accepted as NonNullable<typeof accepted>)).toEqual({ applied: true });
  });

  it("a pull carrying a check applies nothing of it, moves the cursor and still applies the ops after it; a bootstrap keeps the row unseen", async () => {
    const w = await world(17202);
    const rng = mulberry32(17203);
    const operator = actor("older-operator", "operator", [SITE_1]);
    const client = new ClientNode({
      node_id: ulid(w.stand.clock.now(), rng.next),
      keys: await generateKeyPair(),
      policies: olderRegistry(),
      clock: w.stand.clock,
      random: rng.next,
    });
    const person = {
      ...(await createTestNode({ seed: 17204, actor: operator, clock: w.stand.clock })),
      node_id: client.node_id,
      keys: client.keys,
    };
    await enrol(w.stand, person);
    client.signIn(operator.actor_id);
    // first sync is a bootstrap of what is there: the machine, no check yet
    await syncOnce(client, w.stand.authority);
    expect(client.get("asset", w.assetId)).toBeDefined();

    // a check arrives by pull, then a work-order-less change of a known entity after it
    const b = await w.check("technician");
    await w.push("technician", b.ops);
    const after = w.stand.system.newId();
    await w.system("asset", after, "create", { site_id: SITE_1, name: "Capper" });
    const before = client.cursor;
    const outcome = await syncOnce(client, w.stand.authority);
    expect(outcome.pull?.ops.some((op) => op.entity === "inspection")).toBe(true);
    expect(client.cursor).toBeGreaterThan(before);
    expect(client.get("inspection", b.id)).toBeUndefined();
    expect(client.get("asset", after)).toBeDefined();
    expect(client.needsAttention).toEqual([]);

    // a bootstrap (a new sign-in, a restore) hands the row over as a state: `put` has no policy
    // check, so the older build holds it in its replica — and no screen of it reads `inspection`
    const boot = await w.stand.authority.bootstrap({ node_id: client.node_id });
    expect(boot.states.some((s) => s.entity === "inspection" && s.entity_id === b.id)).toBe(true);
    expect(client.applyBootstrap(boot).epochChanged).toBe(false);
    expect(client.get("inspection", b.id)).toBeDefined();
    expect(client.needsAttention).toEqual([]);
  });
});

function schemaPolicyRegistry(): PolicyRegistry {
  return new PolicyRegistry(SYNCED_ENTITIES.map(schemaPolicy), SCHEMA_VERSION);
}

// ----- the washdown list and its run (contracts §172) -----

const RUN_WORDS = {
  fromCheck: "From the washdown checklist «Washdown checklist»",
  stillNo: "Still no — 22 Oct 2026",
};
const T = NOW;
/** The guard is a No; everything else a Yes. */
const GUARD_NO: InspectionInput["answers"] = {
  guard: { pass: false },
  why: { pass: true },
  bar: { value: 6 },
  hours: { value: 5 },
};

async function runOf(extra: Partial<InspectionInput> = {}): Promise<InspectionInput> {
  return inputOf({
    title: "Washdown checklist",
    words: RUN_WORDS,
    kind: "washdown",
    at: T,
    washdown: { body: "Washdown done", byName: "Olga" },
    ...extra,
  });
}

describe("isMachineCheck and isWashdownList: a list is not the machine's check (contracts §172.2)", () => {
  const procedure = (extra: Record<string, unknown> = {}) => ({
    site_id: SITE_1,
    title: "Washdown checklist",
    checklist: { version: 1, items: [{ id: "g", label: "Covers closed?", kind: "pass_fail" }] },
    active: true,
    operator_check: true,
    ...extra,
  });

  it("check_kind washdown makes a list: isWashdownList true, isMachineCheck false; the others the other way round", () => {
    const list = procedure({ check_kind: "washdown" });
    expect(isWashdownList(list, SITE_1)).toBe(true);
    expect(isMachineCheck(list, SITE_1)).toBe(false);
    for (const kind of [undefined, null]) {
      const check = procedure({ check_kind: kind });
      expect(isMachineCheck(check, SITE_1)).toBe(true);
      expect(isWashdownList(check, SITE_1)).toBe(false);
    }
    // org-wide lists, as checks
    expect(isWashdownList(procedure({ check_kind: "washdown", site_id: null }), SITE_2)).toBe(true);
  });

  it("a list asks the rest of a check: live, active, the switch, the site, a Yes / No or number item", () => {
    const list = (extra: Record<string, unknown>) =>
      isWashdownList(procedure({ check_kind: "washdown", ...extra }), SITE_1);
    expect(list({})).toBe(true);
    expect(list({ operator_check: false })).toBe(false);
    expect(list({ active: false })).toBe(false);
    expect(list({ deleted_at: 5 })).toBe(false);
    expect(list({ site_id: SITE_2 })).toBe(false);
    expect(
      list({ checklist: { version: 1, items: [{ id: "t", label: "Note", kind: "text" }] } }),
    ).toBe(false);
    expect(isWashdownList(undefined, SITE_1)).toBe(false);
    // an unknown kind (a newer build's) is neither the machine's check's nor a list's mark
    expect(isMachineCheck(procedure({ check_kind: "rinse" }), SITE_1)).toBe(true);
    expect(isWashdownList(procedure({ check_kind: "rinse" }), SITE_1)).toBe(false);
  });
});

describe("a washdown run, the pure builder (contracts §172.1 d)", () => {
  it("the remark per No, the run at T, the §171 comment last at T + 1 ms", async () => {
    const input = await runOf({ answers: GUARD_NO });
    const writes = inspectionWrites(input);
    expect(writes.map((w) => `${w.entity}.${w.kind}`)).toEqual([
      "request.create",
      "inspection.append",
      "comment.append",
    ]);
    const [remark, run, comment] = writes;
    expect(remark).toMatchObject({
      entity_id: input.ids.items.guard?.remark,
      payload: {
        kind: "remark",
        title: "Guard intact?",
        description: RUN_WORDS.fromCheck,
        status: "new",
        reporter_id: RUNNER,
      },
    });
    expect(run?.entity_id).toBe(input.ids.inspection);
    expect(run?.payload).toMatchObject({
      site_id: SITE_1,
      asset_id: ASSET,
      title: "Washdown checklist",
      kind: "washdown",
      at: T,
      by_name: "Olga",
    });
    expect(comment).toEqual({
      entity: "comment",
      entity_id: input.ids.washdown,
      kind: "append",
      payload: {
        entity: "asset",
        entity_id: ASSET,
        body: "Washdown done",
        kind: "washdown",
        by_name: "Olga",
        at: T + 1,
      },
    });
    const answers = run?.payload.answers as { item_id: string; remark_id?: string }[];
    expect(answers.find((a) => a.item_id === "guard")?.remark_id).toBe(
      input.ids.items.guard?.remark,
    );
  });

  it("all Yes: the run and the comment, nothing else; the comment carries no name when the runner has none", async () => {
    const writes = inspectionWrites(await runOf());
    expect(writes.map((w) => `${w.entity}.${w.kind}`)).toEqual([
      "inspection.append",
      "comment.append",
    ]);
    const bare = inspectionWrites(
      await runOf({ byName: null, washdown: { body: "Washdown done", byName: null } }),
    );
    expect(bare[1]?.payload).not.toHaveProperty("by_name");
    expect(bare[0]?.payload).not.toHaveProperty("by_name");
  });

  it("a check writes no kind and no comment, and its payload stays the one an older server takes", async () => {
    const check = inspectionWrites(await inputOf());
    expect(check).toHaveLength(1);
    expect(check[0]?.payload).not.toHaveProperty("kind");
    expect(check[0]?.payload).not.toHaveProperty("at");
    // a kind of `check` is the same as none
    const named = inspectionWrites(await inputOf({ kind: "check" }));
    expect(named).toHaveLength(1);
    expect(named[0]?.payload).not.toHaveProperty("kind");
  });

  it("a run needs its time and the comment's words; the same seed builds the same batch", async () => {
    const ids = await inspectionIds("seed-1", NOW, ITEM_IDS);
    const input = await runOf({ answers: GUARD_NO });
    expect(() => inspectionWrites({ ...input, at: undefined })).toThrow(/needs its time/);
    expect(() => inspectionWrites({ ...input, washdown: undefined })).toThrow(/needs its time/);
    expect(inspectionWrites(input)).toEqual(inspectionWrites(await runOf({ answers: GUARD_NO })));
    // the comment's id is its own, distinct from the run's and the items'
    const all = Object.values(ids.items).flatMap((i) => [i.remark, i.comment, i.link]);
    expect(new Set([...all, ids.inspection, ids.washdown]).size).toBe(all.length + 2);
  });

  it("Still no on a run adds a comment to the open remark and makes no second one; the comment still ends the batch", async () => {
    const input = await runOf({ answers: GUARD_NO, still: { guard: "01OPENREMARK000000000000" } });
    const writes = inspectionWrites(input);
    expect(writes.map((w) => `${w.entity}.${w.kind}`)).toEqual([
      "comment.append",
      "inspection.append",
      "comment.append",
    ]);
    expect(writes[0]?.payload).toMatchObject({
      entity: "request",
      entity_id: "01OPENREMARK000000000000",
    });
    expect(writes[2]?.payload.kind).toBe("washdown");
  });
});

type World = Awaited<ReturnType<typeof world>>;

/** The batch the washdown screen builds, signed by `w`. */
async function washdownRun(
  w: World,
  who: Who,
  answers: InspectionInput["answers"] = GUARD_NO,
  extra: Partial<InspectionInput> = {},
) {
  const n = w.node(who);
  const at = w.stand.clock.now();
  const writes = inspectionWrites({
    ids: await inspectionIds(n.newId(), at, ITEM_IDS),
    siteId: SITE_1,
    assetId: w.assetId,
    procedureId: null,
    title: "Washdown checklist",
    version: 3,
    items: ITEMS,
    answers,
    personId: n.actor.actor_id,
    byName: `Name of ${who}`,
    words: RUN_WORDS,
    kind: "washdown",
    at,
    washdown: { body: "Washdown done", byName: `Name of ${who}` },
    ...extra,
  });
  const ops: Op[] = [];
  for (const write of writes) {
    ops.push(await n.op(write.entity, write.entity_id ?? n.newId(), write.kind, write.payload));
  }
  const find = (entity: string) => writes.find((x) => x.entity === entity);
  return {
    writes,
    ops,
    at,
    run: writes.find((x) => x.entity === "inspection")?.entity_id as string,
    find,
  };
}

describe("a washdown run through the authority (contracts §172.1, §172.3)", () => {
  it("an operator's whole batch — the remark, the run, the §171 comment — is accepted, as themselves, in that order", async () => {
    const w = await world(17501);
    const b = await washdownRun(w, "operator");
    const res = await w.push("operator", b.ops);
    expect(res).toEqual({ accepted: 3, rejected: [] });
    const operatorId = w.node("operator").actor.actor_id;
    expect(w.state("inspection", b.run)).toMatchObject({
      kind: "washdown",
      at: b.at,
      by: operatorId,
      by_name: "Name of operator",
      title: "Washdown checklist",
    });
    const comment = b.writes.at(-1);
    expect(w.state("comment", comment?.entity_id as string)).toMatchObject({
      entity: "asset",
      entity_id: w.assetId,
      kind: "washdown",
      body: "Washdown done",
      by: operatorId,
      by_name: "Name of operator",
      at: b.at + 1,
    });
    // the run sits 1 ms before the comment: before the moment's «from» (§171.3)
    const answers = w.state("inspection", b.run)?.answers as {
      item_id: string;
      remark_id?: string;
    }[];
    expect(answers.find((a) => a.item_id === "guard")?.remark_id).toBe(b.writes[0]?.entity_id);
    expect(w.state("request", b.writes[0]?.entity_id as string)).toMatchObject({
      kind: "remark",
      description: RUN_WORDS.fromCheck,
      status: "new",
    });
  });

  it("every role but a viewer may run it; a viewer's batch is refused whole; the technician receives the remark", async () => {
    const w = await world(17502);
    for (const who of ["technician", "manager", "admin"] as const) {
      expect((await w.push(who, (await washdownRun(w, who, ALL_YES)).ops)).rejected, who).toEqual(
        [],
      );
    }
    const viewer = await washdownRun(w, "viewer", ALL_YES);
    const refused = await w.push("viewer", viewer.ops);
    expect(refused.accepted).toBe(0);
    expect(refused.rejected[0]).toMatch(/viewer may not append/);

    const b = await washdownRun(w, "operator");
    await w.push("operator", b.ops);
    const remarkId = b.writes[0]?.entity_id;
    for (const who of ["technician", "operator2", "manager", "admin"] as const) {
      const ops = await w.pulled(who);
      expect(
        ops.some((op) => op.entity === "request" && op.entity_id === remarkId),
        who,
      ).toBe(true);
      expect(
        ops.some((op) => op.entity === "inspection" && op.entity_id === b.run),
        who,
      ).toBe(true);
    }
  });

  it("a replayed batch is never written twice: the run, the comment and the remark are each already_exists", async () => {
    const w = await world(17503);
    const b = await washdownRun(w, "operator");
    expect((await w.push("operator", b.ops)).accepted).toBe(3);
    const n = w.node("operator");
    const retry: Op[] = [];
    for (const write of b.writes) {
      retry.push(await n.op(write.entity, write.entity_id ?? n.newId(), write.kind, write.payload));
    }
    const again = await w.push("operator", retry);
    expect(again.accepted).toBe(0);
    expect(again.rejected).toEqual(["already_exists", "already_exists", "already_exists"]);
    expect(
      [...w.stand.authority.store.scan("comment")].filter((s) => s.fields.kind === "washdown"),
    ).toHaveLength(1);
  });

  it("a manager retracts a run; the comment and the remark stay", async () => {
    const w = await world(17504);
    const b = await washdownRun(w, "operator");
    await w.push("operator", b.ops);
    const m = w.node("manager");
    const { id: _id, ...original } = w.state("inspection", b.run) as Payload;
    const retract = await m.op("inspection", m.newId(), "retract", {
      ...original,
      retracts: b.run,
      by: m.actor.actor_id,
      at: w.stand.clock.now(),
    });
    expect((await w.push("manager", [retract])).rejected).toEqual([]);
    // the copy keeps the kind: a run retracted is still a run
    expect(
      [...w.stand.authority.store.scan("inspection")].find((s) => s.fields.retracts === b.run)
        ?.fields.kind,
    ).toBe("washdown");
    expect(
      [...w.stand.authority.store.scan("comment")].filter((s) => s.fields.kind === "washdown"),
    ).toHaveLength(1);
    expect(w.state("request", b.writes[0]?.entity_id as string)?.status).toBe("new");
  });
});

describe("washdown_procedure_out_of_scope: a machine's washdown checklist is a live list in scope (contracts §172.2)", () => {
  const LIST = { operator_check: true, check_kind: "washdown" };

  it("accepts a list of the site and an org-wide one, and none; a create names one too", async () => {
    const w = await world(17601);
    const site = await w.procedure(SITE_1, LIST);
    const org = await w.procedure(null, LIST);
    const m = w.node("manager");
    for (const id of [site, org]) {
      const res = await w.push("manager", [
        await m.op("asset", w.assetId, "update", { washdown_procedure_id: id }),
      ]);
      expect(res.rejected).toEqual([]);
      expect(w.state("asset", w.assetId)?.washdown_procedure_id).toBe(id);
    }
    expect(
      (
        await w.push("manager", [
          await m.op("asset", w.assetId, "update", { washdown_procedure_id: null }),
        ])
      ).rejected,
    ).toEqual([]);
    expect(
      (
        await w.push("manager", [
          await m.op("asset", m.newId(), "create", {
            site_id: SITE_1,
            name: "Capper",
            washdown_procedure_id: site,
          }),
        ])
      ).rejected,
    ).toEqual([]);
  });

  it("refuses another site's list, an unflagged one, a check, a deleted and an unknown procedure", async () => {
    const w = await world(17602);
    const m = w.node("manager");
    const name = async (id: string) =>
      (
        await w.push("manager", [
          await m.op("asset", w.assetId, "update", { washdown_procedure_id: id }),
        ])
      ).rejected;
    const otherSite = await w.procedure(SITE_2, LIST);
    const unflagged = await w.procedure(SITE_1, { operator_check: false, check_kind: "washdown" });
    const plainCheck = await w.procedure(SITE_1);
    const deleted = await w.procedure(SITE_1, LIST);
    await w.system("procedure", deleted, "delete", { deleted_at: w.stand.clock.now() });
    for (const id of [otherSite, unflagged, plainCheck, deleted, w.stand.system.newId()]) {
      expect(await name(id)).toEqual([WASHDOWN_PROCEDURE_OUT_OF_SCOPE]);
    }
    expect(w.state("asset", w.assetId)?.washdown_procedure_id ?? null).toBeNull();
    const created = await w.push("manager", [
      await m.op("asset", m.newId(), "create", {
        site_id: SITE_1,
        name: "Capper",
        washdown_procedure_id: plainCheck,
      }),
    ]);
    expect(created.rejected).toEqual([WASHDOWN_PROCEDURE_OUT_OF_SCOPE]);
  });

  it("check_procedure_out_of_scope now refuses a list: it is answered on Washdown done, not as the machine's check", async () => {
    const w = await world(17603);
    const m = w.node("manager");
    const list = await w.procedure(SITE_1, LIST);
    const check = await w.procedure(SITE_1);
    const asCheck = await w.push("manager", [
      await m.op("asset", w.assetId, "update", { check_procedure_id: list }),
    ]);
    expect(asCheck.rejected).toEqual([CHECK_PROCEDURE_OUT_OF_SCOPE]);
    expect(
      (
        await w.push("manager", [
          await m.op("asset", w.assetId, "update", { check_procedure_id: check }),
        ])
      ).rejected,
    ).toEqual([]);
    // both columns on one machine: the check and the list, each in its place
    expect(
      (
        await w.push("manager", [
          await m.op("asset", w.assetId, "update", { washdown_procedure_id: list }),
        ])
      ).rejected,
    ).toEqual([]);
    expect(w.state("asset", w.assetId)).toMatchObject({
      check_procedure_id: check,
      washdown_procedure_id: list,
    });
  });

  it("an unmark, a flip of its kind or a delete later refuses nothing; a move of the machine is judged again", async () => {
    const w = await world(17604);
    const m = w.node("manager2");
    const site = await w.procedure(SITE_1, LIST);
    const org = await w.procedure(null, LIST);
    const edit = async (patch: Payload) =>
      (await w.push("manager2", [await m.op("asset", w.assetId, "update", patch)])).rejected;
    expect(await edit({ washdown_procedure_id: site })).toEqual([]);
    // the list is unticked, then turned into a check: the entry hides, other edits pass …
    await w.system("procedure", site, "update", { operator_check: false });
    expect(await edit({ name: "Filler 2" })).toEqual([]);
    await w.system("procedure", site, "update", { operator_check: true, check_kind: null });
    expect(await edit({ name: "Filler 3" })).toEqual([]);
    // … and the same value written again (a form resend) passes
    expect(await edit({ washdown_procedure_id: site })).toEqual([]);
    await w.system("procedure", site, "delete", { deleted_at: w.stand.clock.now() });
    expect(await edit({ name: "Filler 4" })).toEqual([]);
    // a move keeps an org-wide list but not a site-bound one
    const other = await w.procedure(SITE_1, LIST);
    expect(await edit({ washdown_procedure_id: other })).toEqual([]);
    expect(await edit({ site_id: SITE_2 })).toEqual([WASHDOWN_PROCEDURE_OUT_OF_SCOPE]);
    expect(await edit({ washdown_procedure_id: org })).toEqual([]);
    expect(await edit({ site_id: SITE_2 })).toEqual([]);
  });

  it("a technician cannot name a machine's list: it is the asset's rule, a manager's", async () => {
    const w = await world(17605);
    const list = await w.procedure(SITE_1, LIST);
    const t = w.node("technician");
    const res = await w.push("technician", [
      await t.op("asset", w.assetId, "update", { washdown_procedure_id: list }),
    ]);
    expect(res.accepted).toBe(0);
    expect(res.rejected[0]).toMatch(/technician may not update asset/);
  });
});

describe("an older build applies a pulled washdown run (contracts §172, Old clients)", () => {
  /** A build of §170/§171: its `inspection` policy would refuse a payload with a `kind`. */
  function olderRunRegistry(): PolicyRegistry {
    const policies: EntityPolicy[] = SYNCED_ENTITIES.map((entity) => {
      const policy = schemaPolicy(entity);
      if (entity !== "inspection") return policy;
      return {
        ...policy,
        validatePayload: (op: Op) => ("kind" in op.payload ? "kind: unknown key" : null),
      };
    });
    return new PolicyRegistry(policies, SCHEMA_VERSION);
  }

  it("its own policy would refuse the kind — and a real client store applies the pulled run all the same", async () => {
    const w = await world(17701);
    const rng = mulberry32(17702);
    const operator = actor("older-operator", "operator", [SITE_1]);
    const client = new ClientNode({
      node_id: ulid(w.stand.clock.now(), rng.next),
      keys: await generateKeyPair(),
      policies: olderRunRegistry(),
      clock: w.stand.clock,
      random: rng.next,
    });
    const person = {
      ...(await createTestNode({ seed: 17703, actor: operator, clock: w.stand.clock })),
      node_id: client.node_id,
      keys: client.keys,
    };
    await enrol(w.stand, person);
    client.signIn(operator.actor_id);
    await syncOnce(client, w.stand.authority);

    const b = await washdownRun(w, "technician");
    expect((await w.push("technician", b.ops)).rejected).toEqual([]);
    const op = (await w.pulled("operator2")).find(
      (o) => o.entity === "inspection" && o.entity_id === b.run,
    ) as Op;
    expect(olderRunRegistry().require("inspection").validatePayload?.(op)).toMatch(/kind/);
    expect(schemaPolicy("inspection").validatePayload?.(op)).toBeNull();

    const before = client.cursor;
    await syncOnce(client, w.stand.authority);
    expect(client.cursor).toBeGreaterThan(before);
    // applying a pulled op never asks: the run is in the replica with its kind, the comment and the
    // remark with it, and Needs attention is empty — the older build reads it as a check
    expect(client.get("inspection", b.run)?.fields).toMatchObject({ kind: "washdown" });
    expect(client.get("comment", b.writes.at(-1)?.entity_id as string)?.fields).toMatchObject({
      kind: "washdown",
    });
    expect(client.get("request", b.writes[0]?.entity_id as string)).toBeDefined();
    expect(client.needsAttention).toEqual([]);
  });
});
