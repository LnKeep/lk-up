// Contracts §97 through the authority: the invariants of a work order link (`wo_link_self`,
// `wo_link_site_mismatch`, `wo_link_other_site`, `wo_link_taken`, `wo_link_two_parents`,
// `wo_link_one_original`, `wo_link_cycle`), Unlink (a retract) freeing the pair, the matrix's
// refusal of an operator, Close as duplicate in one push from every open status, the readers the
// screens share, and a model-based property: random links and unlinks — a link is accepted iff an
// independent oracle says so, and the accepted state never holds a cycle, a second parent, a second
// original or a repeated link.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { LocalWrite } from "../client.ts";
import type { Op } from "../op.ts";
import type { Role } from "../policy.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  pushAccepted,
  SITE_1,
  SITE_2,
  type TestNode,
} from "../testkit.ts";
import {
  closeAsDuplicateWrites,
  followUpLinks,
  linkRefusal,
  linksIn,
  linksOfWorkOrder,
  originalOf,
  parentOf,
  unlinkPayload,
  WO_LINK_CYCLE,
  WO_LINK_ONE_ORIGINAL,
  WO_LINK_OTHER_SITE,
  WO_LINK_SELF,
  WO_LINK_SITE_MISMATCH,
  WO_LINK_TAKEN,
  WO_LINK_TWO_PARENTS,
  type WoLinkLine,
} from "./wo-links.ts";

type Kind = "duplicate_of" | "parent_of" | "related";

async function world(seed: number) {
  const stand = await createStand({ seed, systemWrites: true });
  const mk = async (name: string, role: Role, sites: string[], offset: number) => {
    const node = await createTestNode({
      seed: seed + offset,
      actor: actor(`${name}${seed}`, role, sites),
      clock: stand.clock,
    });
    await enrol(stand, node);
    return node;
  };
  const manager = await mk("manager", "manager", [SITE_1], 10);
  const technician = await mk("tech", "technician", [SITE_1], 20);
  const operator = await mk("operator", "operator", [SITE_1], 30);
  const both = await mk("both", "manager", [SITE_1, SITE_2], 40);
  const tick = () => stand.clock.advance(1000);
  const push = async (node: TestNode, ops: Op[]) => {
    tick();
    const res = await stand.authority.push(ops, { node_id: node.node_id });
    return {
      accepted: res.accepted.length === ops.length,
      reason: res.rejected[0]?.reason ?? null,
    };
  };
  /** A work order of `site` (site 1 by default) made by the manager who has both sites. */
  const workOrder = async (extra: Record<string, unknown> = {}) => {
    const id = both.newId();
    tick();
    await pushAccepted(stand.authority, both, [
      await both.op("work_order", id, "create", {
        site_id: SITE_1,
        title: "Gearbox",
        assignee_id: operator.actor.actor_id,
        ...extra,
      }),
    ]);
    return id;
  };
  const link = async (
    node: TestNode,
    from: string,
    to: string,
    kind: Kind,
    site = SITE_1,
  ): Promise<{ accepted: boolean; reason: string | null; id: string }> => {
    const id = node.newId();
    const res = await push(node, [
      await node.op("wo_link", id, "append", { from_id: from, to_id: to, kind, site_id: site }),
    ]);
    return { ...res, id };
  };
  const lines = () => linksIn((e) => stand.authority.store.scan(e));
  const unlink = async (node: TestNode, line: WoLinkLine, site = SITE_1) =>
    push(node, [await node.op("wo_link", node.newId(), "retract", unlinkPayload(line, site))]);
  /** Local writes as one push from `node` (like `writeMany`). */
  const writeMany = async (node: TestNode, writes: readonly LocalWrite[]) => {
    const ops: Op[] = [];
    for (const w of writes) {
      ops.push(await node.op(w.entity, w.entity_id ?? node.newId(), w.kind, w.payload));
    }
    return push(node, ops);
  };
  const fields = (id: string) => stand.authority.store.get("work_order", id)?.fields ?? {};
  return {
    stand,
    manager,
    technician,
    operator,
    both,
    push,
    workOrder,
    link,
    unlink,
    lines,
    writeMany,
    fields,
  };
}

describe("work order links on the authority (contracts §97.1)", () => {
  it("refuses a self-link, a wrong site, a repeated link (a related pair either way), a second parent, a second original, a cross-site duplicate and a cycle", async () => {
    const w = await world(1);
    const [a, b, c] = [await w.workOrder(), await w.workOrder(), await w.workOrder()];
    const other = await w.workOrder({ site_id: SITE_2 });
    expect((await w.link(w.technician, a, a, "related")).reason).toBe(WO_LINK_SELF);
    expect((await w.link(w.both, a, b, "related", SITE_2)).reason).toBe(WO_LINK_SITE_MISMATCH);
    expect((await w.link(w.technician, a, b, "related")).accepted).toBe(true);
    expect((await w.link(w.technician, a, b, "related")).reason).toBe(WO_LINK_TAKEN);
    expect((await w.link(w.manager, b, a, "related")).reason).toBe(WO_LINK_TAKEN);
    // a parent and a related link between the same two: different kinds, both fine
    expect((await w.link(w.technician, a, b, "parent_of")).accepted).toBe(true);
    expect((await w.link(w.technician, c, b, "parent_of")).reason).toBe(WO_LINK_TWO_PARENTS);
    expect((await w.link(w.technician, b, a, "parent_of")).reason).toBe(WO_LINK_CYCLE);
    expect((await w.link(w.technician, b, c, "parent_of")).accepted).toBe(true);
    expect((await w.link(w.technician, c, a, "parent_of")).reason).toBe(WO_LINK_CYCLE);
    // duplicates: one original each, never a loop, never across sites
    expect((await w.link(w.technician, c, a, "duplicate_of")).accepted).toBe(true);
    expect((await w.link(w.technician, c, b, "duplicate_of")).reason).toBe(WO_LINK_ONE_ORIGINAL);
    expect((await w.link(w.technician, a, c, "duplicate_of")).reason).toBe(WO_LINK_CYCLE);
    expect((await w.link(w.both, other, a, "duplicate_of", SITE_2)).reason).toBe(
      WO_LINK_OTHER_SITE,
    );
    // related across sites is fine for someone who reads both
    expect((await w.link(w.both, a, other, "related")).accepted).toBe(true);
    // a link to a work order that is not in state is refused by the matrix (never guessed)
    expect((await w.link(w.technician, a, w.manager.newId(), "related")).reason).toContain(
      "wo_link work order not found",
    );
  });

  it("Unlink retracts the link and frees the pair; an operator neither links nor unlinks; a technician unlinks only their own", async () => {
    const w = await world(2);
    const [a, b] = [await w.workOrder(), await w.workOrder()];
    const made = await w.link(w.technician, a, b, "parent_of");
    expect(made.accepted).toBe(true);
    const op = await w.link(w.operator, b, a, "related");
    expect(op.accepted).toBe(false);
    expect(op.reason).toContain("operator may not link work orders");
    const line = w.lines().find((l) => l.id === made.id) as WoLinkLine;
    expect(parentOf(w.lines(), b)).toBe(a);
    // the manager made none of it but may unlink; the operator may not
    expect((await w.unlink(w.operator, line)).accepted).toBe(false);
    expect((await w.unlink(w.manager, line)).accepted).toBe(true);
    expect(w.lines()).toEqual([]);
    expect(parentOf(w.lines(), b)).toBeNull();
    // the pair is free again, the other way round too
    const again = await w.link(w.technician, b, a, "parent_of");
    expect(again.accepted).toBe(true);
    const mine = w.lines()[0] as WoLinkLine;
    const stranger = await createTestNode({
      seed: 77,
      actor: actor("stranger2", "technician", [SITE_1]),
      clock: w.stand.clock,
    });
    await enrol(w.stand, stranger);
    expect((await w.unlink(stranger, mine)).accepted).toBe(false);
    expect((await w.unlink(w.technician, mine)).accepted).toBe(true);
  });

  it("Close as duplicate: one push from open, on hold and in progress ends done with the action; nothing from done", async () => {
    const w = await world(3);
    const original = await w.workOrder();
    for (const start of ["open", "on_hold", "in_progress"] as const) {
      const id = await w.workOrder();
      if (start !== "open") {
        expect(
          (
            await w.writeMany(
              w.technician,
              closeAsDuplicateWrites({
                workOrderId: id,
                status: "open",
                action: "x",
                personId: null,
                now: 0,
              }).slice(0, 2),
            )
          ).accepted,
        ).toBe(true);
        if (start === "on_hold") {
          const hold = await w.writeMany(w.technician, [
            {
              entity: "work_order",
              entity_id: id,
              kind: "update",
              payload: { status: "on_hold", hold_reason: "waiting_parts" },
            },
            {
              entity: "wo_status_transition",
              kind: "append",
              payload: {
                work_order_id: id,
                from_status: "in_progress",
                to_status: "on_hold",
                reason: "waiting_parts",
              },
            },
          ]);
          expect(hold.accepted).toBe(true);
        }
      }
      expect(w.fields(id).status ?? "open").toBe(start);
      expect((await w.link(w.technician, id, original, "duplicate_of")).accepted).toBe(true);
      const writes = closeAsDuplicateWrites({
        workOrderId: id,
        status: start,
        action: "Duplicate of WO-1",
        personId: w.technician.actor.actor_id,
        now: w.stand.clock.now(),
      });
      expect(writes).toHaveLength(start === "in_progress" ? 2 : 4);
      const res = await w.writeMany(w.technician, writes);
      expect(res).toEqual({ accepted: true, reason: null });
      expect(w.fields(id)).toMatchObject({ status: "done", action: "Duplicate of WO-1" });
      if (start === "on_hold") expect(w.fields(id).hold_reason).toBeNull();
      expect(originalOf(w.lines(), id)).toBe(original);
    }
    expect(
      closeAsDuplicateWrites({
        workOrderId: original,
        status: "done",
        action: "x",
        personId: null,
        now: 0,
      }),
    ).toEqual([]);
  });
});

describe("the readers the screens share (contracts §97.2)", () => {
  const line = (id: string, from: string, to: string, kind: Kind, at = 0): WoLinkLine => ({
    id,
    from,
    to,
    kind,
    by: null,
    at,
  });

  it("each link reads from both work orders; the §45 follow-ups read as related without a row, once", () => {
    const lines = [
      line("l1", "A", "B", "parent_of", 1),
      line("l2", "C", "A", "duplicate_of", 2),
      line("l3", "D", "A", "related", 3),
    ];
    expect(linksOfWorkOrder(lines, "A").map((e) => [e.role, e.other])).toEqual([
      ["child", "B"],
      ["duplicate", "C"],
      ["related", "D"],
    ]);
    expect(linksOfWorkOrder(lines, "B").map((e) => [e.role, e.other])).toEqual([["parent", "A"]]);
    expect(linksOfWorkOrder(lines, "C").map((e) => [e.role, e.other])).toEqual([
      ["duplicate_of", "A"],
    ]);
    const wo = (id: string, source: string | null, deleted = false) => ({
      cls: "editable" as const,
      entity: "work_order",
      entity_id: id,
      fields: { source_work_order_id: source, deleted_at: deleted ? 1 : null },
      clocks: {},
      hlc: "",
    });
    const all = [wo("A", "S"), wo("F1", "A"), wo("F2", "A", true), wo("D", "A")];
    const linked = linksOfWorkOrder(lines, "A");
    // D is already linked as related: not repeated; the deleted follow-up is left out
    expect(
      followUpLinks(all as never, all[0] as never, linked).map((e) => [e.role, e.other]),
    ).toEqual([
      ["source", "S"],
      ["follow_up", "F1"],
    ]);
  });

  it("linkRefusal is the invariant's judgement over the live links", () => {
    const lines = [line("l1", "A", "B", "parent_of"), line("l2", "B", "C", "parent_of")];
    expect(linkRefusal(lines, { from: "C", to: "A", kind: "parent_of" })).toBe(WO_LINK_CYCLE);
    expect(linkRefusal(lines, { from: "C", to: "A", kind: "related" })).toBeNull();
    expect(linkRefusal(lines, { from: "D", to: "C", kind: "parent_of" })).toBe(WO_LINK_TWO_PARENTS);
    expect(
      linkRefusal([], { from: "A", to: "B", kind: "duplicate_of", fromSite: "s1", toSite: "s2" }),
    ).toBe(WO_LINK_OTHER_SITE);
    // a site not known is not judged
    expect(
      linkRefusal([], { from: "A", to: "B", kind: "duplicate_of", fromSite: "s1" }),
    ).toBeNull();
  });
});

/** An independent oracle: does the graph of `kind` hold a cycle (depth-first, colours)? */
function hasCycle(edges: ReadonlyArray<{ from: string; to: string }>): boolean {
  const next = new Map<string, string[]>();
  for (const e of edges) next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
  const colour = new Map<string, 1 | 2>();
  const visit = (n: string): boolean => {
    colour.set(n, 1);
    for (const m of next.get(n) ?? []) {
      const c = colour.get(m);
      if (c === 1) return true;
      if (c === undefined && visit(m)) return true;
    }
    colour.set(n, 2);
    return false;
  };
  for (const n of next.keys()) if (!colour.has(n) && visit(n)) return true;
  return false;
}

interface ModelLink {
  id: string;
  from: number;
  to: number;
  kind: Kind;
}

/** Whether the authority should take `c` given the live `model` (the contract's words, plainly). */
function oracleAccepts(model: readonly ModelLink[], c: Omit<ModelLink, "id">, sites: string[]) {
  if (c.from === c.to) return false;
  if (c.kind === "duplicate_of" && sites[c.from] !== sites[c.to]) return false;
  for (const l of model) {
    if (l.kind !== c.kind) continue;
    if (l.from === c.from && l.to === c.to) return false;
    if (c.kind === "related" && l.from === c.to && l.to === c.from) return false;
    if (c.kind === "parent_of" && l.to === c.to) return false;
    if (c.kind === "duplicate_of" && l.from === c.from) return false;
  }
  if (c.kind === "related") return true;
  const edges = [...model.filter((l) => l.kind === c.kind), c].map((l) => ({
    from: String(l.from),
    to: String(l.to),
  }));
  return !hasCycle(edges);
}

describe("a model-based property of links and unlinks (contracts §97.1)", () => {
  const arbStep = fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record({
        t: fc.constant("link" as const),
        from: fc.nat(5),
        to: fc.nat(5),
        kind: fc.constantFrom<Kind>("duplicate_of", "parent_of", "related"),
      }),
    },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("unlink" as const), pick: fc.nat(20) }) },
  );

  it("a link is accepted iff the oracle says so; the state never holds a cycle, two parents, two originals or a repeat", async () => {
    let run = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(arbStep, { minLength: 1, maxLength: 25 }), async (steps) => {
        run += 1;
        const w = await world(100 + run);
        // six work orders: four of site 1, two of site 2 (a duplicate across sites is refused)
        const sites = [SITE_1, SITE_1, SITE_1, SITE_1, SITE_2, SITE_2];
        const ids: string[] = [];
        for (const site of sites) ids.push(await w.workOrder({ site_id: site }));
        let model: ModelLink[] = [];
        for (const step of steps) {
          if (step.t === "unlink") {
            const target = model[step.pick % Math.max(1, model.length)];
            if (!target) continue;
            const line = w.lines().find((l) => l.id === target.id);
            expect(line).toBeDefined();
            const res = await w.unlink(w.both, line as WoLinkLine, sites[target.from]);
            expect(res.accepted).toBe(true);
            model = model.filter((l) => l.id !== target.id);
            continue;
          }
          const expected = oracleAccepts(model, step, sites);
          const from = ids[step.from] as string;
          const to = ids[step.to] as string;
          const res = await w.link(w.both, from, to, step.kind, sites[step.from]);
          expect(res.accepted, `${step.kind} ${step.from}→${step.to}: ${res.reason}`).toBe(
            expected,
          );
          if (res.accepted)
            model.push({ id: res.id, from: step.from, to: step.to, kind: step.kind });
        }
        const live = w.lines();
        expect(live.map((l) => l.id).sort()).toEqual(model.map((l) => l.id).sort());
        for (const kind of ["parent_of", "duplicate_of"] as const) {
          expect(hasCycle(live.filter((l) => l.kind === kind))).toBe(false);
        }
        const children = live.filter((l) => l.kind === "parent_of").map((l) => l.to);
        expect(new Set(children).size).toBe(children.length);
        const dups = live.filter((l) => l.kind === "duplicate_of").map((l) => l.from);
        expect(new Set(dups).size).toBe(dups.length);
      }),
      { numRuns: 40 },
    );
  }, 60_000);
});
