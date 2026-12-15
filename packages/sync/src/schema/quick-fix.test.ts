// Contracts §166.3, §166.4 through the authority: the quick fix a mechanic records with «Fixed» on a
// remark — a work order born `done` and marked `quick_fix`, its `open → done` transition, one labour
// entry, the remark `accepted`, the writer's `fixed` comment and the stop ended — is accepted whole
// by an organization with approvals over 0, required close fields and electronic records on. The
// three gates it passes are narrow (a non-quick-fix create into `done` is still refused; the
// transition pairs only with the same person's quick-fix create; only the first labour row of a
// quick fix, written by its assignee for the assignee, needs no reason); a floor-only remark's words
// never reach the work order; and a batch whose work order create is refused tells the writer
// nothing: no `fixed` comment without a work order on the remark (`fixed_needs_work_order`).
// The pure builder (`quickFixWrites`) is tested first: shapes, order, derived ids.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op, Payload } from "../op.ts";
import type { Role } from "../policy.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  pushAccepted,
  SITE_1,
  type TestNode,
} from "../testkit.ts";
import { CHANGE_REASON_KEY, REASON_REQUIRED } from "./electronic-records.ts";
import { FIXED_NEEDS_WORK_ORDER, TRANSITION_NOT_APPLIED } from "./invariants.ts";
import {
  QUICK_FIX_TITLE_MAX,
  type QuickFixInput,
  quickFixIds,
  quickFixOnTitle,
  quickFixTitle,
  quickFixWrites,
} from "./quick-fix.ts";
import { IMPORT_STATUS_NEEDS_REF } from "./wo-import.ts";

const WORDS = {
  quickFix: "Quick fix",
  quickFixOn: "Quick fix on Press",
  voiceNote: "Voice note",
  fixed: "Fixed",
};
const SHA = "b".repeat(64);
const MECHANIC = "01MECHANICPERSONFIXTURE000";
const REMARK = "01REMARKFIXTUREROWID000000";
const ASSET = "01ASSETFIXTUREROWID0000000";
const NOW = 1_750_000_000_000;

async function inputOf(extra: Partial<QuickFixInput> = {}): Promise<QuickFixInput> {
  return {
    ids: await quickFixIds("seed-1", NOW),
    siteId: SITE_1,
    assetId: ASSET,
    personId: MECHANIC,
    byName: "Tom",
    now: NOW,
    workedOn: NOW - 3_600_000,
    rateAt: 31.5,
    minutes: 15,
    text: "belt tightened",
    takeSha: null,
    remark: {
      id: REMARK,
      floorOnly: false,
      title: "Belt squeaks",
      description: "Belt squeaks at start",
    },
    words: WORDS,
    stops: [],
    ...extra,
  };
}

describe("quickFixWrites (contracts §166.3), the pure builder", () => {
  it("a remark everyone reads: the eight writes in the order the authority needs them", async () => {
    const input = await inputOf({
      takeSha: SHA,
      stops: [{ id: "STOP1", patch: { ended_at: NOW } }],
    });
    const writes = quickFixWrites(input);
    expect(writes.map((w) => `${w.entity}.${w.kind}`)).toEqual([
      "work_order.create",
      "wo_status_transition.append",
      "labor_entry.append",
      "attachment_link.append",
      "request.update",
      "comment.append",
      "attachment_link.append",
      "downtime_event.update",
    ]);
    const [wo, transition, labor, onWo, remark, comment, onRemark, stop] = writes;
    expect(wo).toMatchObject({
      entity_id: input.ids.workOrder,
      payload: {
        site_id: SITE_1,
        asset_id: ASSET,
        type: "corrective",
        title: "Quick fix: Belt squeaks",
        description: "Belt squeaks at start",
        status: "done",
        quick_fix: true,
        assignee_id: MECHANIC,
        closed_by: MECHANIC,
        closed_at: NOW,
        source_request_id: REMARK,
        action: "belt tightened",
      },
    });
    expect(transition?.payload).toEqual({
      work_order_id: input.ids.workOrder,
      from_status: "open",
      to_status: "done",
      reason: null,
    });
    expect(labor?.payload).toEqual({
      site_id: SITE_1,
      work_order_id: input.ids.workOrder,
      person_id: MECHANIC,
      minutes: 15,
      rate_at: 31.5,
      worked_on: NOW - 3_600_000,
    });
    // one blob, the mechanic's own voice, on the work order and (after the answer) on the remark
    expect(onWo?.payload).toEqual({
      blob_sha: SHA,
      entity: "work_order",
      entity_id: input.ids.workOrder,
      kind: "audio",
    });
    expect(onRemark?.payload).toEqual({
      blob_sha: SHA,
      entity: "request",
      entity_id: REMARK,
      kind: "audio",
    });
    expect(remark).toMatchObject({
      entity_id: REMARK,
      payload: {
        status: "accepted",
        work_order_id: input.ids.workOrder,
        triaged_by: MECHANIC,
        triaged_at: NOW,
      },
    });
    expect(comment?.payload).toEqual({
      entity: "request",
      entity_id: REMARK,
      body: "belt tightened",
      kind: "fixed",
      by_name: "Tom",
    });
    expect(stop).toEqual({
      entity: "downtime_event",
      entity_id: "STOP1",
      kind: "update",
      payload: { ended_at: NOW },
    });
  });

  it("a floor-only remark lends nothing: «Quick fix on <machine>», no description, none of its words", async () => {
    const writes = quickFixWrites(await inputOf({ remark: { id: REMARK, floorOnly: true } }));
    const wo = writes[0]?.payload;
    expect(wo?.title).toBe("Quick fix on Press");
    expect(wo).not.toHaveProperty("description");
    expect(wo?.source_request_id).toBe(REMARK);
    expect(wo?.action).toBe("belt tightened");
  });

  it("property: a floor-only remark's words appear nowhere in the batch, whatever they are", async () => {
    const base = await inputOf({ takeSha: SHA });
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[A-Za-z0-9 ]{8,30}$/).map((s) => `ZQ${s.trim()}QZ`),
        async (secret) => {
          // The builder is never given a floor-only remark's words; this is the type's promise, and
          // the property is that nothing else carries them either.
          const writes = quickFixWrites({ ...base, remark: { id: REMARK, floorOnly: true } });
          expect(JSON.stringify(writes)).not.toContain(secret);
          // …whereas a remark everyone reads lends its title and text
          const open = quickFixWrites({
            ...base,
            remark: { id: REMARK, floorOnly: false, title: secret, description: `${secret}!` },
          });
          expect(JSON.stringify(open[0])).toContain(secret.slice(0, QUICK_FIX_TITLE_MAX - 2));
        },
      ),
      { numRuns: 100 },
    );
  });

  it("without a remark (the Quick fix tile, §166.8): a work order, its transition and its labour only — no request, no comment, no remark link", async () => {
    const writes = quickFixWrites(await inputOf({ remark: null, text: "" }));
    expect(writes.map((w) => `${w.entity}.${w.kind}`)).toEqual([
      "work_order.create",
      "wo_status_transition.append",
      "labor_entry.append",
    ]);
    expect(writes[0]?.payload).toMatchObject({
      title: "Quick fix on Press",
      type: "corrective",
      status: "done",
      quick_fix: true,
      assignee_id: MECHANIC,
      closed_by: MECHANIC,
    });
    expect(writes[0]?.payload).not.toHaveProperty("source_request_id");
    expect(writes[0]?.payload).not.toHaveProperty("description");
    expect(writes[0]?.payload).not.toHaveProperty("action");
    // a take rides on the work order alone; the stops the switch ends follow; nothing names a remark
    const full = quickFixWrites(
      await inputOf({
        remark: null,
        takeSha: SHA,
        stops: [{ id: "STOP1", patch: { ended_at: NOW } }],
      }),
    );
    expect(full.map((w) => `${w.entity}.${w.kind}`)).toEqual([
      "work_order.create",
      "wo_status_transition.append",
      "labor_entry.append",
      "attachment_link.append",
      "downtime_event.update",
    ]);
    expect(full[3]?.payload).toMatchObject({ entity: "work_order", kind: "audio", blob_sha: SHA });
    expect(full.some((w) => w.entity === "request" || w.entity === "comment")).toBe(false);
  });

  it("without a remark the mechanic's line follows the machine in the title, cut at 60 on a word; the line itself is the action", async () => {
    const titleOf = async (text: string) =>
      quickFixWrites(await inputOf({ remark: null, text }))[0]?.payload;
    expect((await titleOf("belt tightened"))?.title).toBe("Quick fix on Press: belt tightened");
    expect((await titleOf("belt tightened"))?.action).toBe("belt tightened");
    // whitespace and line breaks fold, the ends are trimmed
    expect((await titleOf("  belt\n\ntightened \t and oiled  "))?.title).toBe(
      "Quick fix on Press: belt tightened and oiled",
    );
    expect((await titleOf("   "))?.title).toBe("Quick fix on Press");
    expect((await titleOf("   "))?.action ?? null).toBeNull();
    const long = `${"word ".repeat(20)}tail`;
    expect((await titleOf(long))?.title).toBe(
      `Quick fix on Press: ${"word ".repeat(12).trimEnd()}…`,
    );
    expect((await titleOf(long))?.action).toBe(long.trim());
    expect((await titleOf("a".repeat(100)))?.title).toBe(`Quick fix on Press: ${"a".repeat(60)}…`);
    // a remark still lends its title, not the line
    const withRemark = quickFixWrites(await inputOf({ text: "belt tightened" }))[0]?.payload;
    expect(withRemark?.title).toBe("Quick fix: Belt squeaks");
  });

  it("the title never passes what a work order holds, even on a machine with a very long name", async () => {
    const name = "M".repeat(180);
    const payload = quickFixWrites(
      await inputOf({
        remark: null,
        text: "belt tightened and oiled",
        words: { ...WORDS, quickFixOn: `Quick fix on ${name}` },
      }),
    )[0]?.payload;
    expect(String(payload?.title).length).toBeLessThanOrEqual(200);
    expect(String(payload?.title).startsWith(`Quick fix on ${name}`)).toBe(true);
    expect(quickFixOnTitle("Quick fix on Press", "")).toBe("Quick fix on Press");
  });

  it("the comment says the line, else «Voice note» with a take, else «Fixed»; by_name only when there is one", async () => {
    const body = async (extra: Partial<QuickFixInput>) =>
      quickFixWrites(await inputOf(extra)).find((w) => w.entity === "comment")?.payload;
    expect((await body({ text: "  belt tightened \n" }))?.body).toBe("belt tightened");
    expect((await body({ text: "", takeSha: SHA }))?.body).toBe("Voice note");
    expect((await body({ text: "   " }))?.body).toBe("Fixed");
    expect(await body({ byName: null })).not.toHaveProperty("by_name");
  });

  it("the title cuts the remark's title at 60 on a word boundary", () => {
    expect(quickFixTitle("Quick fix", "Quick fix on Press", "Belt squeaks")).toBe(
      "Quick fix: Belt squeaks",
    );
    expect(quickFixTitle("Quick fix", "Quick fix on Press", null)).toBe("Quick fix on Press");
    expect(quickFixTitle("Quick fix", "Quick fix on Press", "   ")).toBe("Quick fix on Press");
    const long = `${"word ".repeat(20)}tail`;
    const cut = quickFixTitle("Quick fix", "x", long);
    expect(cut).toBe(`Quick fix: ${"word ".repeat(12).trimEnd()}…`);
    expect(cut.slice("Quick fix: ".length).length).toBeLessThanOrEqual(QUICK_FIX_TITLE_MAX + 1);
    expect(quickFixTitle("Quick fix", "x", "a".repeat(100))).toBe(`Quick fix: ${"a".repeat(60)}…`);
  });

  it("refuses minutes outside 1–1440 and a line over 2 000 characters", async () => {
    for (const minutes of [0, -5, 1441, 2.5, Number.NaN]) {
      const input = await inputOf({ minutes });
      expect(() => quickFixWrites(input), String(minutes)).toThrow();
    }
    const long = await inputOf({ text: "x".repeat(2001) });
    expect(() => quickFixWrites(long)).toThrow();
    const edge = await inputOf({ minutes: 1440, text: "x".repeat(2000) });
    expect(quickFixWrites(edge)).toHaveLength(5);
  });

  it("ids come from one seed: the same seed gives the same batch, another seed other ids", async () => {
    const a = await quickFixIds("seed-1", NOW);
    expect(await quickFixIds("seed-1", NOW)).toEqual(a);
    const b = await quickFixIds("seed-2", NOW);
    expect(new Set(Object.values(a)).size).toBe(Object.keys(a).length);
    for (const key of Object.keys(a) as Array<keyof typeof a>) expect(b[key]).not.toBe(a[key]);
    const one = quickFixWrites(await inputOf({ takeSha: SHA }));
    const two = quickFixWrites(await inputOf({ takeSha: SHA }));
    expect(two).toEqual(one);
  });
});

// ----- through the authority -----

type Who = "admin" | "manager" | "technician" | "technician2" | "operator" | "viewer";
const WHO: readonly Who[] = ["admin", "manager", "technician", "technician2", "operator", "viewer"];
const ROLE_OF: Record<Who, Role> = {
  admin: "admin",
  manager: "manager",
  technician: "technician",
  technician2: "technician",
  operator: "operator",
  viewer: "viewer",
};

async function world(seed: number) {
  const stand = await createStand({ seed, systemWrites: true });
  const nodes = new Map<Who, TestNode>();
  let offset = 10;
  for (const who of WHO) {
    const node = await createTestNode({
      seed: seed + offset,
      actor: actor(`${who}${seed}`, ROLE_OF[who], [SITE_1]),
      clock: stand.clock,
    });
    offset += 10;
    await enrol(stand, node);
    nodes.set(who, node);
  }
  const node = (w: Who): TestNode => nodes.get(w) as TestNode;
  const tick = () => stand.clock.advance(1000);
  const assetId = stand.system.newId();
  tick();
  await pushAccepted(stand.authority, stand.system, [
    await stand.system.op("asset", assetId, "create", { site_id: SITE_1, name: "Press" }),
  ]);
  const push = async (w: Who, ops: Op[]) => {
    tick();
    const res = await stand.authority.push(ops, { node_id: node(w).node_id });
    return {
      accepted: res.accepted.length,
      rejected: res.rejected.map((r) => r.reason),
      reasons: res.rejected.map((r) => r.reason),
    };
  };
  const state = (entity: string, id: string): Payload | null => {
    const s = stand.authority.store.get(entity, id);
    return s ? (s.fields as Payload) : null;
  };
  /** An operator's remark. */
  const remark = async (extra: Record<string, unknown> = {}, by: Who = "operator") => {
    const id = node(by).newId();
    tick();
    await pushAccepted(stand.authority, node(by), [
      await node(by).op("request", id, "create", {
        site_id: SITE_1,
        asset_id: assetId,
        kind: "remark",
        title: "Belt squeaks",
        description: "Belt squeaks at start",
        reporter_id: node(by).actor.actor_id,
        ...extra,
      }),
    ]);
    return id;
  };
  /** The org's settings, merged. */
  const settings = async (patch: Record<string, unknown>) => {
    const org = [...stand.authority.store.scan("org")][0];
    if (!org) throw new Error("no org");
    tick();
    await pushAccepted(stand.authority, stand.system, [
      await stand.system.op("org", org.entity_id, "update", {
        settings: { ...((org.fields.settings as Record<string, unknown> | null) ?? {}), ...patch },
      }),
    ]);
  };
  /** The batch `quickFixWrites` builds, signed by `w` in order (what `writeMany` pushes). */
  const batch = async (
    w: Who,
    remarkId: string | null,
    extra: Partial<Omit<QuickFixInput, "stops">> & {
      stops?: (woId: string) => QuickFixInput["stops"];
    } = {},
  ) => {
    const n = node(w);
    const ids = await quickFixIds(n.newId(), stand.clock.now());
    const floor = remarkId !== null && state("request", remarkId)?.floor_only === true;
    const { stops, ...rest } = extra;
    const writes = quickFixWrites({
      ids,
      siteId: SITE_1,
      assetId,
      personId: n.actor.actor_id,
      byName: `Name of ${w}`,
      now: stand.clock.now(),
      workedOn: stand.clock.now() - (stand.clock.now() % 86_400_000),
      rateAt: 20,
      minutes: 15,
      text: "belt tightened",
      takeSha: null,
      remark:
        remarkId === null
          ? null
          : floor
            ? { id: remarkId, floorOnly: true }
            : {
                id: remarkId,
                floorOnly: false,
                title: String(state("request", remarkId)?.title),
                description: (state("request", remarkId)?.description as string | null) ?? null,
              },
      words: WORDS,
      ...rest,
      stops: stops ? stops(ids.workOrder) : [],
    });
    const ops: Op[] = [];
    for (const write of writes) {
      ops.push(await n.op(write.entity, write.entity_id ?? n.newId(), write.kind, write.payload));
    }
    return { writes, ops, woId: writes[0]?.entity_id as string };
  };
  const rows = (entity: string, pred: (f: Payload) => boolean): string[] =>
    [...stand.authority.store.scan(entity)]
      .filter((s) => pred(s.fields as Payload))
      .map((s) => s.entity_id);
  /** What a node's pull from the beginning carries. */
  const pulled = async (w: Who) => {
    const res = await stand.authority.pull(0, { node_id: node(w).node_id });
    return res.ops;
  };
  return { stand, node, tick, push, state, remark, settings, batch, rows, pulled, assetId };
}

describe("a quick fix through the authority (contracts §166.3, §166.4)", () => {
  it("with approvals over 0, required close fields and electronic records, every op is accepted and the stop ends", async () => {
    const w = await world(16601);
    const permit = w.stand.system.newId();
    w.tick();
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("custom_field_def", permit, "create", {
        entity: "work_order",
        key: "safety_permit",
        label: "Safety permit",
        kind: "boolean",
        required_on_close: true,
      }),
    ]);
    await w.settings({
      approval_over: 0,
      electronic_records: true,
      required_close_fields: ["cause", `cf:${permit}`],
    });
    const stop = w.stand.system.newId();
    w.tick();
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("downtime_event", stop, "create", {
        site_id: SITE_1,
        asset_id: w.assetId,
        started_at: w.stand.clock.now() - 3_600_000,
        reported_by: null,
      }),
    ]);
    const remark = await w.remark();
    const b = await w.batch("technician", remark, {
      stops: (woId) => [
        { id: stop, patch: { ended_at: w.stand.clock.now(), work_order_id: woId } },
      ],
    });
    const res = await w.push("technician", b.ops);
    expect(res.rejected).toEqual([]);
    expect(res.accepted).toBe(b.ops.length);
    const tech = w.node("technician").actor.actor_id;
    expect(w.state("work_order", b.woId)).toMatchObject({
      status: "done",
      quick_fix: true,
      type: "corrective",
      assignee_id: tech,
      closed_by: tech,
      source_request_id: remark,
      title: "Quick fix: Belt squeaks",
      action: "belt tightened",
    });
    // the transition, the labour, the remark's fate and the writer's line
    expect(w.rows("wo_status_transition", (f) => f.work_order_id === b.woId)).toHaveLength(1);
    expect(
      w.rows("labor_entry", (f) => f.work_order_id === b.woId && f.minutes === 15),
    ).toHaveLength(1);
    expect(w.state("request", remark)).toMatchObject({
      status: "accepted",
      work_order_id: b.woId,
      triaged_by: tech,
    });
    expect(w.rows("comment", (f) => f.entity_id === remark && f.kind === "fixed")).toHaveLength(1);
    expect(w.state("downtime_event", stop)).toMatchObject({ work_order_id: b.woId });
    expect(w.state("downtime_event", stop)?.ended_at).toBeTypeOf("number");
    // no approval was asked, no checklist copy, and the required close fields stayed empty
    expect(w.rows("approval", () => true)).toEqual([]);
    expect(w.state("work_order", b.woId)?.checklist_snapshot ?? null).toBeNull();
    expect(w.state("work_order", b.woId)?.cause ?? null).toBeNull();
    expect(w.state("work_order", b.woId)?.require_scan ?? "none").toBe("none");
  });

  it("a text-less batch with a take is accepted too: the comment says «Voice note»", async () => {
    const w = await world(16602);
    const remark = await w.remark();
    const b = await w.batch("technician", remark, { text: "", takeSha: SHA });
    const res = await w.push("technician", b.ops);
    expect(res.rejected).toEqual([]);
    const comment = w.rows("comment", (f) => f.kind === "fixed");
    expect(comment).toHaveLength(1);
    expect(w.state("comment", comment[0] as string)?.body).toBe("Voice note");
    expect(w.rows("attachment_link", (f) => f.blob_sha === SHA)).toHaveLength(2);
  });

  it("who may record one: technicians, managers and administrators; never an operator or a viewer", async () => {
    const w = await world(16603);
    for (const who of ["technician", "manager", "admin"] as const) {
      const remark = await w.remark();
      const b = await w.batch(who, remark);
      const res = await w.push(who, b.ops);
      expect(res.rejected, who).toEqual([]);
      expect(w.state("request", remark)?.status, who).toBe("accepted");
    }
    for (const who of ["operator", "viewer"] as const) {
      const remark = await w.remark();
      const b = await w.batch(who, remark);
      const res = await w.push(who, b.ops);
      expect(res.accepted, who).toBe(0);
      expect(w.state("work_order", b.woId), who).toBeNull();
      expect(w.state("request", remark)?.status ?? "new", who).toBe("new");
    }
  });

  it("the writer never answers their own remark: a technician's own quick fix is refused at the comment", async () => {
    const w = await world(16604);
    const remark = await w.remark({}, "technician");
    const b = await w.batch("technician", remark);
    const res = await w.push("technician", b.ops);
    expect(res.rejected.length).toBeGreaterThan(0);
    const comment = b.writes.find((x) => x.entity === "comment");
    expect(comment).toBeDefined();
    expect(w.state("comment", comment?.entity_id as string)).toBeNull();
  });

  it("a floor-only remark is fixed by a technician or an administrator; its words never reach the work order managers read", async () => {
    const w = await world(16605);
    const secret = "ZQ-guard-loose-QZ";
    const remark = await w.remark({
      floor_only: true,
      title: secret,
      description: `${secret} again`,
    });
    const b = await w.batch("technician", remark);
    expect(JSON.stringify(b.writes)).not.toContain(secret);
    const res = await w.push("technician", b.ops);
    expect(res.rejected).toEqual([]);
    expect(w.state("work_order", b.woId)).toMatchObject({
      title: "Quick fix on Press",
      source_request_id: remark,
    });
    expect(w.state("work_order", b.woId)).not.toHaveProperty("description");
    // the manager's feed holds the quick fix and its labour, not the remark, its comment or its link
    const ops = await w.pulled("manager");
    const woOps = ops.filter((o) => o.entity === "work_order" && o.entity_id === b.woId);
    expect(woOps.length).toBeGreaterThan(0);
    expect(JSON.stringify(ops)).not.toContain(secret);
    expect(ops.some((o) => o.entity === "request" && o.entity_id === remark)).toBe(false);
    expect(ops.some((o) => o.entity === "comment" && o.payload.kind === "fixed")).toBe(false);
    expect(ops.some((o) => o.entity === "labor_entry")).toBe(true);
    // the writer reads the answer
    const writer = await w.pulled("operator");
    expect(writer.some((o) => o.entity === "comment" && o.payload.kind === "fixed")).toBe(true);
    // and an administrator can fix one as well; a manager's attempt is refused at the comment
    const second = await w.remark({ floor_only: true });
    const refused = await w.push("manager", (await w.batch("manager", second)).ops);
    expect(refused.rejected.length).toBeGreaterThan(0);
    expect(w.state("request", second)?.status ?? "new").toBe("new");
    const byAdmin = await w.push("admin", (await w.batch("admin", second)).ops);
    expect(byAdmin.rejected).toEqual([]);
  });

  it("two mechanics fixing one remark offline: both work orders and both labour rows stand, the second's remark update is refused", async () => {
    const w = await world(16606);
    const remark = await w.remark();
    const first = await w.batch("technician", remark);
    const second = await w.batch("technician2", remark);
    expect((await w.push("technician", first.ops)).rejected).toEqual([]);
    const res = await w.push("technician2", second.ops);
    expect(res.rejected).toHaveLength(1);
    expect(w.state("work_order", first.woId)?.status).toBe("done");
    expect(w.state("work_order", second.woId)?.status).toBe("done");
    expect(w.rows("labor_entry", () => true)).toHaveLength(2);
    expect(w.rows("comment", (f) => f.kind === "fixed")).toHaveLength(2);
    // the remark names the first one
    expect(w.state("request", remark)).toMatchObject({
      status: "accepted",
      work_order_id: first.woId,
      triaged_by: w.node("technician").actor.actor_id,
    });
  });

  it("a quick fix without a remark (§166.8) passes the same gates under approvals, required close fields and electronic records, ends the stop and touches no remark", async () => {
    const w = await world(16607);
    const permit = w.stand.system.newId();
    w.tick();
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("custom_field_def", permit, "create", {
        entity: "work_order",
        key: "safety_permit",
        label: "Safety permit",
        kind: "boolean",
        required_on_close: true,
      }),
    ]);
    await w.settings({
      approval_over: 0,
      electronic_records: true,
      required_close_fields: ["cause", `cf:${permit}`],
    });
    const stop = w.stand.system.newId();
    w.tick();
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("downtime_event", stop, "create", {
        site_id: SITE_1,
        asset_id: w.assetId,
        started_at: w.stand.clock.now() - 3_600_000,
        reported_by: null,
      }),
    ]);
    const someRemark = await w.remark();
    const b = await w.batch("technician", null, {
      text: "belt tightened",
      takeSha: SHA,
      stops: (woId) => [
        { id: stop, patch: { ended_at: w.stand.clock.now(), work_order_id: woId } },
      ],
    });
    const res = await w.push("technician", b.ops);
    expect(res.rejected).toEqual([]);
    expect(res.accepted).toBe(b.ops.length);
    const tech = w.node("technician").actor.actor_id;
    expect(w.state("work_order", b.woId)).toMatchObject({
      status: "done",
      quick_fix: true,
      type: "corrective",
      assignee_id: tech,
      closed_by: tech,
      title: "Quick fix on Press: belt tightened",
      action: "belt tightened",
    });
    expect(w.state("work_order", b.woId)).not.toHaveProperty("source_request_id");
    expect(w.rows("wo_status_transition", (f) => f.work_order_id === b.woId)).toHaveLength(1);
    expect(
      w.rows("labor_entry", (f) => f.work_order_id === b.woId && f.minutes === 15),
    ).toHaveLength(1);
    // the take is linked to the work order alone
    expect(w.rows("attachment_link", (f) => f.blob_sha === SHA)).toHaveLength(1);
    expect(w.rows("attachment_link", (f) => f.entity === "work_order")).toHaveLength(1);
    // the stop ended and names the work order
    expect(w.state("downtime_event", stop)).toMatchObject({ work_order_id: b.woId });
    expect(w.state("downtime_event", stop)?.ended_at).toBeTypeOf("number");
    // no comment of any kind, no approval, no checklist, and the other remark is untouched
    expect(w.rows("comment", () => true)).toEqual([]);
    expect(w.rows("approval", () => true)).toEqual([]);
    expect(w.state("work_order", b.woId)?.checklist_snapshot ?? null).toBeNull();
    expect(w.state("request", someRemark)?.status ?? "new").toBe("new");
  });

  it("without a remark: technicians, managers and administrators may; an operator and a viewer are refused whole", async () => {
    const w = await world(16608);
    for (const who of ["technician", "manager", "admin"] as const) {
      const b = await w.batch(who, null);
      const res = await w.push(who, b.ops);
      expect(res.rejected, who).toEqual([]);
      expect(w.state("work_order", b.woId), who).toMatchObject({ quick_fix: true });
    }
    for (const who of ["operator", "viewer"] as const) {
      const b = await w.batch(who, null);
      const res = await w.push(who, b.ops);
      expect(res.accepted, who).toBe(0);
      expect(w.state("work_order", b.woId), who).toBeNull();
    }
    // nothing but the three mechanics' work orders and their labour exists
    expect(w.rows("work_order", () => true)).toHaveLength(3);
    expect(w.rows("labor_entry", () => true)).toHaveLength(3);
  });

  it("without a remark a retry of the same sheet proposes the same rows: the second push writes nothing twice", async () => {
    const w = await world(16609);
    const n = w.node("technician");
    const ids = await quickFixIds(n.newId(), w.stand.clock.now());
    const first = await w.batch("technician", null, { ids });
    const again = await w.batch("technician", null, { ids });
    expect(again.writes).toEqual(first.writes);
    expect((await w.push("technician", first.ops)).rejected).toEqual([]);
    const second = await w.push("technician", again.ops);
    expect(second.accepted).toBe(0);
    expect(w.rows("work_order", () => true)).toEqual([first.woId]);
    expect(w.rows("labor_entry", () => true)).toHaveLength(1);
    expect(w.rows("wo_status_transition", () => true)).toHaveLength(1);
    // another sheet (another mechanic, or the same on a second phone) is another quick fix
    const other = await w.batch("technician2", null);
    expect((await w.push("technician2", other.ops)).rejected).toEqual([]);
    expect(w.rows("work_order", () => true)).toHaveLength(2);
  });
});

describe("a refused quick fix tells the writer nothing (contracts §166.4, review of I.2b)", () => {
  /** A machine that existed when the sheet opened and was deleted while the phone was offline. */
  async function deletedMachine(w: Awaited<ReturnType<typeof world>>): Promise<string> {
    const id = w.stand.system.newId();
    w.tick();
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("asset", id, "create", { site_id: SITE_1, name: "Gone" }),
    ]);
    w.tick();
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("asset", id, "delete", { deleted_at: w.stand.clock.now() }),
    ]);
    return id;
  }

  it("the work order create is refused (its machine was deleted): no work order, no `fixed` comment, the remark stays new, the writer pulls no «Fixed by»", async () => {
    for (const takeSha of [null, SHA]) {
      const w = await world(takeSha === null ? 16620 : 16621);
      const remark = await w.remark();
      const b = await w.batch("technician", remark, { assetId: await deletedMachine(w), takeSha });
      const res = await w.push("technician", b.ops);
      expect(w.state("work_order", b.woId)).toBeNull();
      // the transition and the labour fail as orphans, the remark update on its missing work order …
      expect(res.rejected).toContain("parent_deleted: asset");
      expect(res.rejected.some((r) => r.startsWith("fk_missing"))).toBe(true);
      // … and now the comment is refused with a reason of its own
      expect(res.rejected).toContain(FIXED_NEEDS_WORK_ORDER);
      expect(w.rows("comment", (f) => f.kind === "fixed")).toEqual([]);
      expect(w.state("request", remark)?.status ?? "new").toBe("new");
      expect(w.state("request", remark)?.work_order_id ?? null).toBeNull();
      const writer = await w.pulled("operator");
      expect(writer.some((o) => o.entity === "comment" && o.payload.kind === "fixed")).toBe(false);
    }
  });

  it("the invariant itself: a `fixed` comment is accepted only once the remark names a work order, in the state the op lands on", async () => {
    const w = await world(16622);
    const tech = w.node("technician");
    const remark = await w.remark();
    const fixed = (id = tech.newId()) =>
      tech.op("comment", id, "append", {
        entity: "request",
        entity_id: remark,
        body: "Fixed",
        kind: "fixed",
        by_name: "Tom",
      });
    // alone, with no work order on the remark: refused
    const alone = await w.push("technician", [await fixed()]);
    expect(alone.rejected).toEqual([FIXED_NEEDS_WORK_ORDER]);
    // a `seen` comment (the other kind) and a plain comment need no work order
    const seen = await w.push("technician", [
      await tech.op("comment", tech.newId(), "append", {
        entity: "request",
        entity_id: remark,
        body: "Seen",
        kind: "seen",
        by_name: "Tom",
      }),
    ]);
    expect(seen.rejected).toEqual([]);
    // the whole batch: the remark update before the comment makes it accepted
    const b = await w.batch("technician", remark);
    expect((await w.push("technician", b.ops)).rejected).toEqual([]);
    expect(w.rows("comment", (f) => f.kind === "fixed")).toHaveLength(1);
    // a later `fixed` on the answered remark (another mechanic's batch) is kept: it names a work order
    const later = await w.push("technician2", [
      await w.node("technician2").op("comment", w.node("technician2").newId(), "append", {
        entity: "request",
        entity_id: remark,
        body: "Fixed too",
        kind: "fixed",
      }),
    ]);
    expect(later.rejected).toEqual([]);
  });
});

describe("the three gates are narrow (contracts §166.4)", () => {
  it("1. a create into done without quick_fix is still refused; closed needs a ref even as a quick fix", async () => {
    const w = await world(16611);
    const tech = w.node("technician");
    const create = async (payload: Record<string, unknown>) =>
      w.push("technician", [
        await tech.op("work_order", tech.newId(), "create", {
          site_id: SITE_1,
          title: "Pump",
          assignee_id: tech.actor.actor_id,
          ...payload,
        }),
      ]);
    const plain = await create({ status: "done" });
    expect(plain.rejected[0]).toBe(IMPORT_STATUS_NEEDS_REF);
    const inProgress = await create({ status: "in_progress", quick_fix: false });
    expect(inProgress.accepted).toBe(0);
    // quick_fix with another status is an invalid payload, with `closed` too
    for (const status of ["open", "closed", "in_progress"]) {
      const r = await create({ status, quick_fix: true });
      expect(r.accepted, status).toBe(0);
      expect(r.rejected[0] ?? "", status).toMatch(/invalid create payload|quick_fix/);
    }
    // a quick fix is corrective, with no checklist copy and no PM: the checklist gates and the PM's
    // checklist never judge it, so a done create carrying one would skip them
    const required = { id: "i1", kind: "check", label: "Lockout applied", required: true };
    for (const extra of [
      { type: "preventive" },
      { checklist_snapshot: { version: 1, items: [required] } },
      { source_pm_id: tech.newId() },
    ]) {
      const r = await create({ status: "done", quick_fix: true, ...extra });
      const what = Object.keys(extra)[0] as string;
      expect(r.accepted, what).toBe(0);
      expect(r.rejected[0] ?? "", what).toMatch(/quick_fix is only for a corrective work order/);
    }
    // the quick fix itself: only as one's own assignment
    const other = await create({
      status: "done",
      quick_fix: true,
      assignee_id: w.node("manager").actor.actor_id,
    });
    expect(other.accepted).toBe(0);
    expect(other.rejected[0] ?? "").toMatch(/assigned to the person who made it/);
    expect((await create({ status: "done", quick_fix: true })).rejected).toEqual([]);
  });

  it("an update never names quick_fix: invalid payload for every role, and a plain work order cannot be turned into one", async () => {
    const w = await world(16612);
    const b = await w.batch("technician", null);
    await w.push("technician", b.ops);
    for (const who of ["technician", "manager", "admin"] as const) {
      for (const quick_fix of [true, false]) {
        const r = await w.push(who, [
          await w.node(who).op("work_order", b.woId, "update", { quick_fix }),
        ]);
        expect(r.accepted, `${who} ${quick_fix}`).toBe(0);
        expect(r.rejected[0] ?? "", who).toMatch(/invalid update payload/);
      }
    }
    expect(w.state("work_order", b.woId)?.quick_fix).toBe(true);
  });

  it("2. the open → done transition pairs only with the same person's quick-fix create", async () => {
    const w = await world(16613);
    const tech = w.node("technician");
    const other = w.node("technician2");
    const transition = (n: TestNode, wo: string, from: string, to: string) =>
      n.op("wo_status_transition", n.newId(), "append", {
        work_order_id: wo,
        from_status: from,
        to_status: to,
        reason: null,
      });
    // a transition written alone on someone's quick fix: not the paired change
    const b = await w.batch("technician", null);
    await w.push("technician", b.ops);
    const stray = await w.push("technician2", [await transition(other, b.woId, "open", "done")]);
    expect(stray.rejected[0]).toBe(TRANSITION_NOT_APPLIED);
    // a plain work order, even one created by the same person, has nothing to pair with
    const plainId = tech.newId();
    const open = await w.push("technician", [
      await tech.op("work_order", plainId, "create", {
        site_id: SITE_1,
        title: "Plain",
        assignee_id: tech.actor.actor_id,
      }),
      await transition(tech, plainId, "open", "done"),
    ]);
    expect(open.rejected).toEqual([TRANSITION_NOT_APPLIED]);
    // a quick-fix create paired with any transition but open → done
    const qf = tech.newId();
    const wrong = await w.push("technician", [
      await tech.op("work_order", qf, "create", {
        site_id: SITE_1,
        title: "QF",
        status: "done",
        quick_fix: true,
        assignee_id: tech.actor.actor_id,
      }),
      await transition(tech, qf, "in_progress", "done"),
    ]);
    expect(wrong.rejected).toEqual([TRANSITION_NOT_APPLIED]);
  });

  it("3. electronic records: the first labour row of a quick fix by its assignee needs no reason, nothing else does", async () => {
    const w = await world(16614);
    await w.settings({ electronic_records: true });
    const tech = w.node("technician");
    const other = w.node("manager");
    // A quick fix whose labour row is not written yet (the creation without it).
    const b = await w.batch("technician", null);
    const without = b.ops.filter((o) => o.entity !== "labor_entry");
    expect((await w.push("technician", without)).rejected).toEqual([]);
    const labor = (n: TestNode, extra: Record<string, unknown> = {}) =>
      n.op("labor_entry", n.newId(), "append", {
        site_id: SITE_1,
        work_order_id: b.woId,
        person_id: n.actor.actor_id,
        minutes: 10,
        rate_at: null,
        worked_on: 0,
        ...extra,
      });
    // another person's first row is a change of a done record
    const stranger = await w.push("manager", [await labor(other)]);
    expect(stranger.rejected[0]).toContain(REASON_REQUIRED);
    // the assignee's first row passes without one …
    expect((await w.push("technician", [await labor(tech)])).rejected).toEqual([]);
    // … the second and any after it need a reason, as on any done work order
    const second = await w.push("technician", [await labor(tech)]);
    expect(second.rejected[0]).toContain(REASON_REQUIRED);
    expect(
      (
        await w.push("technician", [
          await labor(tech, { [CHANGE_REASON_KEY]: "forgot the second visit" }),
        ])
      ).rejected,
    ).toEqual([]);
    // a retract of the first row needs a reason too
    const first = w.rows(
      "labor_entry",
      (f) => f.person_id === tech.actor.actor_id && f.minutes === 10,
    )[0] as string;
    const retract = await w.push("manager", [
      await other.op("labor_entry", other.newId(), "retract", {
        site_id: SITE_1,
        work_order_id: b.woId,
        person_id: tech.actor.actor_id,
        minutes: 10,
        worked_on: 0,
        retracts: first,
      }),
    ]);
    expect(retract.rejected[0]).toContain(REASON_REQUIRED);
    // and a plain done work order's first labour row is not waived
    const plain = tech.newId();
    await pushAccepted(w.stand.authority, w.stand.system, [
      await w.stand.system.op("work_order", plain, "create", {
        site_id: SITE_1,
        title: "Imported",
        status: "done",
        external_ref: "OLD-1",
        assignee_id: tech.actor.actor_id,
      }),
    ]);
    const imported = await w.push("technician", [
      await tech.op("labor_entry", tech.newId(), "append", {
        site_id: SITE_1,
        work_order_id: plain,
        person_id: tech.actor.actor_id,
        minutes: 10,
        rate_at: null,
        worked_on: 0,
      }),
    ]);
    expect(imported.rejected[0]).toContain(REASON_REQUIRED);
  });

  it("3b. the waiver is for the assignee's own time: a first row for another person needs a reason, whoever writes it (review of I.2b)", async () => {
    const w = await world(16616);
    await w.settings({ electronic_records: true });
    const boss = w.node("manager");
    const tech = w.node("technician");
    // A manager's quick fix whose labour row is not written yet.
    const b = await w.batch("manager", null);
    const without = b.ops.filter((o) => o.entity !== "labor_entry");
    expect((await w.push("manager", without)).rejected).toEqual([]);
    const labor = (person: TestNode) =>
      boss.op("labor_entry", boss.newId(), "append", {
        site_id: SITE_1,
        work_order_id: b.woId,
        person_id: person.actor.actor_id,
        minutes: 10,
        rate_at: null,
        worked_on: 0,
      });
    // the assignee writes the first row for someone else: a change of a done record, a reason is asked
    const forOther = await w.push("manager", [await labor(tech)]);
    expect(forOther.rejected[0]).toContain(REASON_REQUIRED);
    expect(w.rows("labor_entry", () => true)).toEqual([]);
    // … and the row for the assignee themselves is still the waived first one
    expect((await w.push("manager", [await labor(boss)])).rejected).toEqual([]);
  });

  it("a later edit of a quick fix is an edit of a done work order: required fields are not asked, electronic records ask a reason", async () => {
    const w = await world(16615);
    await w.settings({ required_close_fields: ["cause"] });
    const b = await w.batch("technician", null);
    expect((await w.push("technician", b.ops)).rejected).toEqual([]);
    const tech = w.node("technician");
    // filled later, like any edit of a done work order: no status move, nothing required
    expect(
      (
        await w.push("technician", [
          await tech.op("work_order", b.woId, "update", { cause: "Worn belt" }),
        ])
      ).rejected,
    ).toEqual([]);
    await w.settings({ electronic_records: true });
    const edit = await w.push("technician", [
      await tech.op("work_order", b.woId, "update", { action: "Belt replaced" }),
    ]);
    expect(edit.rejected[0]).toContain(REASON_REQUIRED);
  });
});
