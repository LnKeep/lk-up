// Contracts §165 through the authority: an operator's remark is a `request` of kind `remark`.
// Every role of the site may make one as themselves, a manager no floor-only one; `kind` and
// `floor_only` are set once (an update naming either is an invalid payload, an administrator's
// included); a technician answers any remark within the answer fields under the request status
// machine; and the feed carries a floor-only remark to operators, technicians and administrators
// only — a manager's or a viewer's pull never holds it.

import { describe, expect, it } from "vitest";
import type { Op } from "../op.ts";
import type { Role } from "../policy.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  SITE_1,
  type Stand,
  type TestNode,
} from "../testkit.ts";

type Who = "admin" | "manager" | "technician" | "operator" | "operator2" | "viewer";
const WHO: readonly Who[] = ["admin", "manager", "technician", "operator", "operator2", "viewer"];
const ROLE_OF: Record<Who, Role> = {
  admin: "admin",
  manager: "manager",
  technician: "technician",
  operator: "operator",
  operator2: "operator",
  viewer: "viewer",
};

async function world(seed: number) {
  const stand: Stand = await createStand({ seed, systemWrites: true });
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
  const push = async (w: Who, op: Op) => {
    tick();
    const res = await stand.authority.push([op], { node_id: node(w).node_id });
    return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
  };
  /** A remark by `w`, as themselves. */
  const send = async (w: Who, extra: Record<string, unknown> = {}) => {
    const id = node(w).newId();
    const res = await push(
      w,
      await node(w).op("request", id, "create", {
        site_id: SITE_1,
        kind: "remark",
        title: "Belt squeaks",
        reporter_id: node(w).actor.actor_id,
        ...extra,
      }),
    );
    return { id, ...res };
  };
  const update = async (w: Who, id: string, patch: Record<string, unknown>) =>
    push(w, await node(w).op("request", id, "update", patch));
  const field = (id: string, key: string): unknown => {
    const state = stand.authority.store.get("request", id);
    return state?.cls === "editable" ? state.fields[key] : "no such request";
  };
  /** The request ids a node's pull from the beginning carries. */
  const pulled = async (w: Who): Promise<string[]> => {
    const res = await stand.authority.pull(0, { node_id: node(w).node_id });
    return res.ops.filter((o) => o.entity === "request").map((o) => o.entity_id);
  };
  return { stand, node, send, update, field, pulled, tick };
}

describe("making a remark through the authority (contracts §165.1, §165.3)", () => {
  it("every role that may report sends one as themselves; a viewer none; kind and floor_only are stored", async () => {
    const w = await world(16501);
    for (const who of ["admin", "manager", "technician", "operator"] as const) {
      const r = await w.send(who);
      expect(r, who).toMatchObject({ accepted: true, reason: null });
      expect(w.field(r.id, "kind")).toBe("remark");
    }
    const viewer = await w.send("viewer");
    expect(viewer.accepted).toBe(false);
    expect(viewer.reason ?? "").toMatch(/viewer may not create request/);
    // as someone else: refused for an operator and for a manager alike
    const other = w.node("technician").actor.actor_id;
    for (const who of ["operator", "manager"] as const) {
      const r = await w.send(who, { reporter_id: other });
      expect(r.accepted, who).toBe(false);
      expect(r.reason ?? "", who).toMatch(/only as themselves/);
    }
    // a request has no kind and no floor_only; the mark is a remark's
    const plain = await w.send("operator", { kind: undefined, floor_only: true });
    expect(plain.accepted).toBe(false);
  });

  it("floor_only: operators, technicians and administrators send one; a manager's is refused", async () => {
    const w = await world(16502);
    for (const who of ["operator", "technician", "admin"] as const) {
      const r = await w.send(who, { floor_only: true });
      expect(r, who).toMatchObject({ accepted: true });
      expect(w.field(r.id, "floor_only")).toBe(true);
    }
    const refused = await w.send("manager", { floor_only: true });
    expect(refused.accepted).toBe(false);
    expect(refused.reason ?? "").toMatch(/manager may not create a remark they cannot read/);
    // the manager's plain remark is fine
    expect((await w.send("manager")).accepted).toBe(true);
  });

  it("kind and floor_only are set once: an update naming either is an invalid payload for every role", async () => {
    const w = await world(16503);
    const { id } = await w.send("operator", { floor_only: true });
    for (const who of WHO) {
      for (const patch of [{ floor_only: false }, { kind: "request" }, { floor_only: true }]) {
        const r = await w.update(who, id, patch);
        expect(r.accepted, `${who} ${JSON.stringify(patch)}`).toBe(false);
        expect(r.reason ?? "", who).toMatch(/invalid update payload/);
      }
    }
    expect(w.field(id, "floor_only")).toBe(true);
    expect(w.field(id, "kind")).toBe("remark");
  });
});

describe("answering a remark (contracts §165.3)", () => {
  it("a technician rejects any remark with a reason and reopens it, floor-only too; accepting needs a work order", async () => {
    const w = await world(16504);
    for (const floor of [false, true]) {
      const { id } = await w.send("operator", { floor_only: floor });
      expect(
        (await w.update("technician", id, { status: "rejected", reject_reason: "Fixed it" }))
          .accepted,
        `rejected, floor ${floor}`,
      ).toBe(true);
      expect(w.field(id, "status")).toBe("rejected");
      expect((await w.update("technician", id, { status: "new" })).accepted).toBe(true);
      // the status machine and what a decision carries still hold
      const bare = await w.update("technician", id, { status: "accepted" });
      expect(bare.accepted).toBe(false);
      expect((await w.update("technician", id, { status: "merged" })).accepted).toBe(false);
    }
  });

  it("a technician changes nothing else of someone's remark; the reporter fixes what and where while it is new", async () => {
    const w = await world(16505);
    const { id } = await w.send("operator");
    for (const patch of [
      { title: "Changed" },
      { priority: "critical" },
      { category_id: null },
      { status: "rejected", reject_reason: "x", title: "mixed" },
    ]) {
      const r = await w.update("technician", id, patch);
      expect(r.accepted, JSON.stringify(patch)).toBe(false);
    }
    // the reporter: text and machine, not the priority or the fate
    expect(
      (await w.update("operator", id, { title: "Belt squeals", description: "At start" })).accepted,
    ).toBe(true);
    expect(w.field(id, "title")).toBe("Belt squeals");
    expect((await w.update("operator", id, { priority: "high" })).accepted).toBe(false);
    expect(
      (await w.update("operator", id, { status: "rejected", reject_reason: "x" })).accepted,
    ).toBe(false);
    // another operator edits and answers nothing
    expect((await w.update("operator2", id, { title: "Mine now" })).accepted).toBe(false);
    expect(
      (await w.update("operator2", id, { status: "rejected", reject_reason: "x" })).accepted,
    ).toBe(false);
    // once the technician has answered, the reporter's edit is over
    await w.update("technician", id, { status: "rejected", reject_reason: "Done" });
    expect((await w.update("operator", id, { title: "Too late" })).accepted).toBe(false);
  });

  it("a manager answers a remark they read, never a floor-only one; an administrator answers both", async () => {
    const w = await world(16506);
    const open = await w.send("operator");
    const floor = await w.send("operator", { floor_only: true });
    const answer = { status: "rejected", reject_reason: "ok" };
    expect((await w.update("manager", open.id, answer)).accepted).toBe(true);
    const refused = await w.update("manager", floor.id, answer);
    expect(refused.accepted).toBe(false);
    expect(w.field(floor.id, "status") ?? "new").toBe("new");
    expect((await w.update("admin", floor.id, answer)).accepted).toBe(true);
    expect(w.field(floor.id, "status")).toBe("rejected");
  });
});

describe("«Did it help?» on a floor-only remark (contracts §165.8, §107)", () => {
  it("its writer cannot answer it: a manager-readable answer and the server's follow-up request (the remark's title) never exist", async () => {
    const w = await world(16509);
    const { id } = await w.send("operator", { floor_only: true, title: "Guard is loose" });
    // a technician answers the remark with a work order (the matrix allows it, room for I.2), done
    const mgr = w.node("manager");
    const wo = mgr.newId();
    w.tick();
    await w.stand.authority.push(
      [await mgr.op("work_order", wo, "create", { site_id: SITE_1, title: "Check the guard" })],
      { node_id: mgr.node_id },
    );
    expect(
      (await w.update("technician", id, { status: "accepted", work_order_id: wo })).accepted,
    ).toBe(true);
    for (const status of ["in_progress", "done"]) {
      w.tick();
      const res = await w.stand.authority.push(
        [
          await mgr.op("work_order", wo, "update", {
            status,
            ...(status === "done" ? { closed_at: w.stand.clock.now() } : {}),
          }),
        ],
        { node_id: mgr.node_id },
      );
      expect(res.rejected, status).toEqual([]);
    }
    // the writer's «No» would be read by every manager of the site and turned by the server into a
    // plain request carrying the floor-only remark's title (§107.5)
    const op = w.node("operator");
    w.tick();
    const res = await w.stand.authority.push(
      [
        await op.op("request_feedback", op.newId(), "append", {
          request_id: id,
          work_order_id: wo,
          site_id: SITE_1,
          helped: false,
          note: "Still loose",
          via: "app",
          by: op.actor.actor_id,
          at: w.stand.clock.now(),
        }),
      ],
      { node_id: op.node_id },
    );
    expect(res.accepted).toEqual([]);
    expect(res.rejected[0]?.reason ?? "").toMatch(/floor-only remark/);
  });
});

describe("who the feed carries a remark to (contracts §165.2)", () => {
  it("a floor-only remark is in no manager's or viewer's pull; a remark that is not floor-only is in everyone's", async () => {
    const w = await world(16507);
    const open = await w.send("operator");
    const floor = await w.send("operator", { floor_only: true });
    for (const who of ["admin", "technician", "operator", "operator2"] as const) {
      const ids = await w.pulled(who);
      expect(ids, who).toContain(open.id);
      expect(ids, who).toContain(floor.id);
    }
    for (const who of ["manager", "viewer"] as const) {
      const ids = await w.pulled(who);
      expect(ids, who).toContain(open.id);
      expect(ids, who).not.toContain(floor.id);
    }
  });

  it("an operator holds the site's remarks, besides their own requests — never a colleague's plain request", async () => {
    const w = await world(16508);
    const plain = w.node("technician").newId();
    await w.stand.authority.push(
      [
        await w.node("technician").op("request", plain, "create", {
          site_id: SITE_1,
          title: "Pump leaks",
          reporter_id: w.node("technician").actor.actor_id,
        }),
      ],
      { node_id: w.node("technician").node_id },
    );
    const remark = await w.send("technician");
    const ids = await w.pulled("operator2");
    expect(ids).toContain(remark.id);
    expect(ids).not.toContain(plain);
  });
});

describe("marking a remark Seen through the authority (contracts §166.2)", () => {
  /** A «Seen» comment by `w` on `entity_id`, as the app writes it. */
  const seen = async (
    wd: Awaited<ReturnType<typeof world>>,
    w: Who,
    entityId: string,
    extra: Record<string, unknown> = {},
    entity = "request",
  ) => {
    const node = wd.node(w);
    const id = node.newId();
    wd.tick();
    const res = await wd.stand.authority.push(
      [
        await node.op("comment", id, "append", {
          entity,
          entity_id: entityId,
          body: "Seen",
          kind: "seen",
          by_name: `Name of ${w}`,
          by: node.actor.actor_id,
          at: wd.stand.clock.now(),
          ...extra,
        }),
      ],
      { node_id: node.node_id },
    );
    return { id, accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
  };
  const stored = (wd: Awaited<ReturnType<typeof world>>, id: string): Record<string, unknown> => {
    const row = wd.stand.authority.store.get("comment", id);
    return row?.cls === "row" ? row.fields : {};
  };

  it("a technician, a manager and an administrator mark a remark; an operator and a viewer cannot; the kind and the name snapshot are stored", async () => {
    const w = await world(16601);
    const { id: remark } = await w.send("operator");
    for (const who of ["technician", "manager", "admin"] as const) {
      const r = await seen(w, who, remark);
      expect(r, who).toMatchObject({ accepted: true, reason: null });
      expect(stored(w, r.id)).toMatchObject({
        kind: "seen",
        by_name: `Name of ${who}`,
        body: "Seen",
      });
    }
    for (const who of ["operator2", "viewer"] as const) {
      const r = await seen(w, who, remark);
      expect(r.accepted, who).toBe(false);
    }
  });

  it("the writer never marks their own remark, a mechanic's own included", async () => {
    const w = await world(16602);
    const own = await w.send("operator");
    const refused = await seen(w, "operator", own.id);
    expect(refused.accepted).toBe(false);
    expect(refused.reason ?? "").toMatch(/writer of a remark does not answer it|may not answer/);
    const tech = await w.send("technician");
    expect((await seen(w, "technician", tech.id)).accepted).toBe(false);
    expect((await seen(w, "manager", tech.id)).accepted).toBe(true);
  });

  it("a floor-only remark is marked by a technician or an administrator, never by a manager", async () => {
    const w = await world(16603);
    const { id } = await w.send("operator", { floor_only: true });
    expect((await seen(w, "technician", id)).accepted).toBe(true);
    expect((await seen(w, "admin", id)).accepted).toBe(true);
    const refused = await seen(w, "manager", id);
    expect(refused.accepted).toBe(false);
    expect(refused.reason ?? "").toMatch(/cannot read/);
  });

  it("a kind sits on a remark only, and only the kinds the schema names", async () => {
    const w = await world(16604);
    // a plain request of the operator's, and a work order
    const reqId = w.node("operator").newId();
    w.tick();
    await w.stand.authority.push(
      [
        await w.node("operator").op("request", reqId, "create", {
          site_id: SITE_1,
          title: "Caps jam",
          reporter_id: w.node("operator").actor.actor_id,
        }),
      ],
      { node_id: w.node("operator").node_id },
    );
    const onRequest = await seen(w, "technician", reqId);
    expect(onRequest.accepted).toBe(false);
    expect(onRequest.reason ?? "").toMatch(/only on a remark/);
    const { id: remark } = await w.send("operator");
    const unknown = await seen(w, "technician", remark, { kind: "bogus" });
    expect(unknown.accepted).toBe(false);
    expect(unknown.reason ?? "").toMatch(/invalid/);
    // `fixed` is a kind since I.2b (contracts §166.3): a mechanic's answer on a remark, nowhere else;
    // the schema and the matrix let it through and the authority holds it to the remark's work order
    // (`fixed_needs_work_order`, review of I.2b: `quick-fix.test.ts` has the accepted side)
    const fixed = await seen(w, "technician", remark, { kind: "fixed", body: "belt tightened" });
    expect(fixed.accepted).toBe(false);
    expect(fixed.reason).toBe("fixed_needs_work_order");
    expect((await seen(w, "technician", reqId, { kind: "fixed" })).accepted).toBe(false);
    // a plain comment on the remark is still the usual one, by anyone who reads it
    expect(
      (await seen(w, "operator2", remark, { kind: undefined, by_name: undefined })).accepted,
    ).toBe(true);
  });

  it("a second press by the same mechanic is accepted, not refused: an offline double tap must not land in Needs attention (the notice and the reading count a person once)", async () => {
    const w = await world(16605);
    const { id: remark } = await w.send("operator");
    const first = await seen(w, "technician", remark);
    const second = await seen(w, "technician", remark);
    expect(first.accepted).toBe(true);
    expect(second.accepted).toBe(true);
    expect(w.stand.authority.store.get("comment", first.id)).toBeDefined();
    expect(w.stand.authority.store.get("comment", second.id)).toBeDefined();
  });

  it("the feed carries a «Seen» with its remark: the writer's pull holds it, and a floor-only one reaches no manager", async () => {
    const w = await world(16606);
    const open = await w.send("operator");
    const floor = await w.send("operator", { floor_only: true });
    const a = await seen(w, "technician", open.id);
    const b = await seen(w, "technician", floor.id);
    const ids = async (who: Who): Promise<string[]> => {
      const res = await w.stand.authority.pull(0, { node_id: w.node(who).node_id });
      return res.ops.filter((o) => o.entity === "comment").map((o) => o.entity_id);
    };
    expect(await ids("operator")).toEqual(expect.arrayContaining([a.id, b.id]));
    expect(await ids("manager")).toContain(a.id);
    expect(await ids("manager")).not.toContain(b.id);
    expect(await ids("viewer")).not.toContain(b.id);
  });
});
