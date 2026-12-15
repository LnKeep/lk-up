// Contracts §168 through the authority: Take it on a work order and the race for it. The marked update
// `{ assignee_id: <self>, _take: "free" }` lands only on a work order nobody else holds
// (`already_taken`), judged on the state the op lands on — the first op in the server's order wins at
// either stamp order; the owner's retry is idempotent; an update without the marker stays LWW; Take and
// start refuses its Start with its Take; a team's work order keeps its team. A technician's Take of a
// request is Accept's batch narrowed by the matrix (§168.3).

import { describe, expect, it } from "vitest";
import type { LocalWrite } from "../client.ts";
import type { Op } from "../op.ts";
import type { Role } from "../policy.ts";
import {
  actor,
  createStand,
  createTestNode,
  createWo,
  enrol,
  SITE_1,
  type Stand,
  type TestNode,
} from "../testkit.ts";
import { woStatusWrites } from "./auto-start.ts";
import { ALREADY_TAKEN, TAKE_FREE, TAKE_KEY, takeWrite } from "./free-tasks.ts";
import { TRANSITION_NOT_APPLIED } from "./invariants.ts";

type Who = "manager" | "tom" | "tess" | "olga" | "viewer";
const ROLE_OF: Record<Who, Role> = {
  manager: "manager",
  tom: "technician",
  tess: "technician",
  olga: "operator",
  viewer: "viewer",
};

async function world(seed: number) {
  const stand: Stand = await createStand({ seed, systemWrites: true });
  const nodes = new Map<Who, TestNode>();
  let offset = 10;
  for (const who of Object.keys(ROLE_OF) as Who[]) {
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
  const me = (w: Who): string => node(w).actor.actor_id;
  const tick = () => stand.clock.advance(1000);
  /** One push of `ops` from `w`; the verdict of each, in order. */
  const pushAll = async (w: Who, ops: readonly Op[]) => {
    tick();
    const res = await stand.authority.push([...ops], { node_id: node(w).node_id });
    return ops.map((op) => {
      const bad = res.rejected.find((r) => r.op_id === op.op_id);
      return bad ? (bad.reason ?? "rejected") : "accepted";
    });
  };
  /** A signed op for a `LocalWrite` (the batch builders' output) from `w`. */
  const opOf = async (w: Who, write: LocalWrite): Promise<Op> =>
    node(w).op(write.entity, write.entity_id ?? node(w).newId(), write.kind, write.payload);
  const fields = (entity: string, id: string): Record<string, unknown> => {
    const state = stand.authority.store.get(entity, id);
    return state?.cls === "editable" ? state.fields : {};
  };
  /** A free work order made by the manager. */
  const freeWo = async (extra: Record<string, unknown> = {}) => {
    const { id } = await createWo(stand, node("manager"), extra);
    return id;
  };
  return { stand, node, me, tick, pushAll, opOf, fields, freeWo };
}

describe("takeWrite (contracts §168.2), the builder", () => {
  it("the assignee and the marker, nothing else", () => {
    expect(takeWrite("WO1", "P1")).toEqual({
      entity: "work_order",
      entity_id: "WO1",
      kind: "update",
      payload: { assignee_id: "P1", [TAKE_KEY]: TAKE_FREE },
    });
  });
});

describe("Take it through the authority (contracts §168.2)", () => {
  it("a technician takes a free work order: the assignee is theirs, the rest untouched", async () => {
    const w = await world(16801);
    const id = await w.freeWo({ priority: "high" });
    const before = w.fields("work_order", id);
    const [verdict] = await w.pushAll("tom", [await w.opOf("tom", takeWrite(id, w.me("tom")))]);
    expect(verdict).toBe("accepted");
    const after = w.fields("work_order", id);
    expect(after.assignee_id).toBe(w.me("tom"));
    expect({ ...after, assignee_id: null, updated_at: null, updated_by: null }).toMatchObject({
      status: "open",
      priority: "high",
      title: before.title,
    });
    // the marker is metadata: it never becomes a column
    expect(after).not.toHaveProperty("_take");
  });

  it("the second taker is refused already_taken, at either stamp order", async () => {
    for (const stampsFirstLater of [true, false]) {
      const w = await world(stampsFirstLater ? 16802 : 16803);
      const id = await w.freeWo();
      // both Takes are signed before either is pushed; the one pushed first holds the earlier or the later stamp
      const earlier = await w.opOf("tess", takeWrite(id, w.me("tess")));
      w.tick();
      const later = await w.opOf("tom", takeWrite(id, w.me("tom")));
      const first = stampsFirstLater
        ? { who: "tom" as const, op: later }
        : { who: "tess" as const, op: earlier };
      const second = stampsFirstLater
        ? { who: "tess" as const, op: earlier }
        : { who: "tom" as const, op: later };
      expect(await w.pushAll(first.who, [first.op])).toEqual(["accepted"]);
      expect(await w.pushAll(second.who, [second.op])).toEqual([ALREADY_TAKEN]);
      expect(w.fields("work_order", id).assignee_id).toBe(w.me(first.who));
    }
  });

  it("the owner's retry, or a second device of the same person, is accepted", async () => {
    const w = await world(16804);
    const id = await w.freeWo();
    const op = await w.opOf("tom", takeWrite(id, w.me("tom")));
    expect(await w.pushAll("tom", [op])).toEqual(["accepted"]);
    const again = await w.opOf("tom", takeWrite(id, w.me("tom")));
    expect(await w.pushAll("tom", [again])).toEqual(["accepted"]);
    expect(w.fields("work_order", id).assignee_id).toBe(w.me("tom"));
  });

  it("an update without the marker is plain LWW: a deliberate reassignment still overrides", async () => {
    const w = await world(16805);
    const id = await w.freeWo({ assignee_id: w.me("tom") });
    const plain = await w
      .node("tess")
      .op("work_order", id, "update", { assignee_id: w.me("tess") });
    expect(await w.pushAll("tess", [plain])).toEqual(["accepted"]);
    expect(w.fields("work_order", id).assignee_id).toBe(w.me("tess"));
    // a manager's Take of what a mechanic holds is refused too: the marker is the Take's, whoever writes it
    const managerTake = await w.opOf("manager", takeWrite(id, w.me("manager")));
    expect(await w.pushAll("manager", [managerTake])).toEqual([ALREADY_TAKEN]);
  });

  it("an operator and a viewer cannot take; the matrix answers before the invariant", async () => {
    const w = await world(16806);
    const id = await w.freeWo();
    for (const who of ["olga", "viewer"] as const) {
      const [verdict] = await w.pushAll(who, [await w.opOf(who, takeWrite(id, w.me(who)))]);
      expect(verdict, who).not.toBe("accepted");
      expect(verdict, who).not.toBe(ALREADY_TAKEN);
    }
    expect(w.fields("work_order", id).assignee_id ?? null).toBeNull();
  });

  it("Take and start: both writes land together, and a refused Take refuses its Start with it", async () => {
    const w = await world(16807);
    const startOf = (who: Who, id: string, now: number) =>
      woStatusWrites({
        workOrderId: id,
        from: "open",
        to: "in_progress",
        extra: { [TAKE_KEY]: TAKE_FREE },
        personId: w.me(who),
        now,
      });
    // free: the Take, the marked Start update and its transition are accepted in one push
    const free = await w.freeWo();
    const batch = [takeWrite(free, w.me("tom")), ...startOf("tom", free, w.stand.clock.now())];
    const ops: Op[] = [];
    for (const write of batch) ops.push(await w.opOf("tom", write));
    expect(await w.pushAll("tom", ops)).toEqual(["accepted", "accepted", "accepted"]);
    expect(w.fields("work_order", free)).toMatchObject({
      assignee_id: w.me("tom"),
      status: "in_progress",
    });
    // taken meanwhile: Tess's Take, her Start and its transition are all refused; nothing started
    const taken = await w.freeWo();
    expect(await w.pushAll("tom", [await w.opOf("tom", takeWrite(taken, w.me("tom")))])).toEqual([
      "accepted",
    ]);
    const lost: Op[] = [];
    for (const write of [
      takeWrite(taken, w.me("tess")),
      ...startOf("tess", taken, w.stand.clock.now()),
    ])
      lost.push(await w.opOf("tess", write));
    expect(await w.pushAll("tess", lost)).toEqual([
      ALREADY_TAKEN,
      ALREADY_TAKEN,
      TRANSITION_NOT_APPLIED,
    ]);
    expect(w.fields("work_order", taken)).toMatchObject({
      assignee_id: w.me("tom"),
      status: "open",
    });
  });

  it("a team's work order keeps its team when it is taken", async () => {
    const w = await world(16808);
    const team = w.node("manager").newId();
    expect(
      await w.pushAll("manager", [
        await w.node("manager").op("team", team, "create", {
          site_id: SITE_1,
          name: "Mechanics",
          member_ids: [w.me("tom")],
          lead_id: null,
        }),
      ]),
    ).toEqual(["accepted"]);
    const id = await w.freeWo({ team_id: team });
    expect(await w.pushAll("tom", [await w.opOf("tom", takeWrite(id, w.me("tom")))])).toEqual([
      "accepted",
    ]);
    expect(w.fields("work_order", id)).toMatchObject({ assignee_id: w.me("tom"), team_id: team });
  });
});

describe("Take it on a request (contracts §168.3)", () => {
  /** What Accept writes for a Take: the work order assigned to `who`, then the request accepted. */
  async function takeBatch(
    w: Awaited<ReturnType<typeof world>>,
    who: Who,
    requestId: string,
    over: { assignee?: string; patch?: Record<string, unknown> } = {},
  ): Promise<Op[]> {
    const woId = w.node(who).newId();
    return [
      await w.node(who).op("work_order", woId, "create", {
        site_id: SITE_1,
        title: "Belt noise",
        type: "corrective",
        status: "open",
        priority: "medium",
        source_request_id: requestId,
        assignee_id: over.assignee ?? w.me(who),
      }),
      await w.node(who).op("request", requestId, "update", {
        status: "accepted",
        work_order_id: woId,
        triaged_by: w.me(who),
        triaged_at: w.stand.clock.now(),
        ...over.patch,
      }),
    ];
  }
  const report = async (w: Awaited<ReturnType<typeof world>>) => {
    const id = w.node("olga").newId();
    await w.pushAll("olga", [
      await w.node("olga").op("request", id, "create", {
        site_id: SITE_1,
        title: "Belt noise",
        reporter_id: w.me("olga"),
      }),
    ]);
    return id;
  };

  it("a technician's Take is accepted: the request is accepted into a work order of their own", async () => {
    const w = await world(16811);
    const id = await report(w);
    const verdicts = await w.pushAll("tom", await takeBatch(w, "tom", id));
    expect(verdicts).toEqual(["accepted", "accepted"]);
    expect(w.fields("request", id)).toMatchObject({ status: "accepted", triaged_by: w.me("tom") });
  });

  it("the same into a work order of someone else, or with another field, is refused", async () => {
    const w = await world(16812);
    const id = await report(w);
    const foreign = await w.pushAll(
      "tom",
      await takeBatch(w, "tom", id, { assignee: w.me("tess") }),
    );
    expect(foreign[0]).toBe("accepted"); // a technician makes a work order for a colleague
    expect(foreign[1]).toMatch(/technician may only edit requests they reported/);
    const extra = await w.pushAll(
      "tom",
      await takeBatch(w, "tom", id, { patch: { priority: "critical" } }),
    );
    expect(extra[1]).toMatch(/technician may only edit requests they reported/);
    expect(w.fields("request", id).status ?? "new").toBe("new");
  });

  it("Reject and Merge stay the manager's, an operator and a viewer cannot take", async () => {
    const w = await world(16813);
    const id = await report(w);
    const reject = await w.node("tom").op("request", id, "update", {
      status: "rejected",
      reject_reason: "no",
      triaged_by: w.me("tom"),
      triaged_at: w.stand.clock.now(),
    });
    expect((await w.pushAll("tom", [reject]))[0]).toMatch(/may only edit requests they reported/);
    for (const who of ["olga", "viewer"] as const) {
      const ops = await takeBatch(w, who, id);
      const verdicts = await w.pushAll(who, ops);
      expect(verdicts[1], who).not.toBe("accepted");
    }
    expect(w.fields("request", id).status ?? "new").toBe("new");
    // the manager's Accept is as it was
    expect(await w.pushAll("manager", await takeBatch(w, "manager", id))).toEqual([
      "accepted",
      "accepted",
    ]);
  });
});
