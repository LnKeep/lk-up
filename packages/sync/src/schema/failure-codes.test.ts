// Failure codes through the authority (contracts §55): `failure_code_duplicate` — one code per
// kind among live codes, any case, a deleted code frees it — and `failure_code_kind` — a work
// order's problem, cause and action codes are codes of that kind, and a code's kind never
// changes; units and properties (fast-check) over random sequences of ops.

import { FAILURE_CODE_KINDS, type FailureCodeKind, WO_CODE_FIELDS } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op } from "../op.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  SITE_1,
  type Stand,
  type TestNode,
} from "../testkit.ts";
import { codeKey } from "./failure-codes.ts";

interface World {
  stand: Stand;
  manager: TestNode;
  technician: TestNode;
  operator: TestNode;
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed });
  const mk = (name: string, role: "manager" | "technician" | "operator", offset: number) =>
    createTestNode({
      seed: seed + offset,
      actor: actor(`${name}${seed}`, role, [SITE_1]),
      clock: stand.clock,
    });
  const manager = await mk("fcmanager", "manager", 10);
  const technician = await mk("fctech", "technician", 20);
  const operator = await mk("fcoperator", "operator", 30);
  for (const n of [manager, technician, operator]) await enrol(stand, n);
  return { stand, manager, technician, operator };
}

async function push(stand: Stand, node: TestNode, op: Op) {
  const res = await stand.authority.push([op], { node_id: node.node_id });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
}

async function createCode(w: World, kind: FailureCodeKind, code: string) {
  const id = w.manager.newId();
  const r = await push(
    w.stand,
    w.manager,
    await w.manager.op("failure_code", id, "create", { kind, code, name: `${kind} ${code}` }),
  );
  return { id, ...r };
}

describe("failure_code_duplicate (contracts §55)", () => {
  it("one code per kind among live codes, in any case; another kind or a deleted code frees it", async () => {
    const w = await world(71);
    const brd = await createCode(w, "problem", "BRD");
    expect(brd.accepted).toBe(true);
    expect((await createCode(w, "problem", "BRD")).reason).toBe("failure_code_duplicate");
    expect((await createCode(w, "problem", " brd ")).reason).toMatch(
      /failure_code_duplicate|invalid/,
    );
    expect((await createCode(w, "problem", "brd")).reason).toBe("failure_code_duplicate");
    expect((await createCode(w, "cause", "BRD")).accepted).toBe(true);
    // Technicians keep no codes (the matrix).
    const tech = await push(
      w.stand,
      w.technician,
      await w.technician.op("failure_code", w.technician.newId(), "create", {
        kind: "action",
        code: "REP",
        name: "Replace",
      }),
    );
    expect(tech.reason).toBe("technician may not create failure codes");
    // A renamed code that another live one holds is refused; an inactive one still holds it.
    const noi = await createCode(w, "problem", "NOI");
    w.stand.clock.advance(1000);
    let r = await push(
      w.stand,
      w.manager,
      await w.manager.op("failure_code", brd.id, "update", { active: false }),
    );
    expect(r.accepted).toBe(true);
    w.stand.clock.advance(1000);
    r = await push(
      w.stand,
      w.manager,
      await w.manager.op("failure_code", noi.id, "update", { code: "BRD" }),
    );
    expect(r.reason).toBe("failure_code_duplicate");
    r = await push(w.stand, w.manager, await w.manager.op("failure_code", brd.id, "delete", {}));
    expect(r.accepted).toBe(true);
    w.stand.clock.advance(1000);
    r = await push(
      w.stand,
      w.manager,
      await w.manager.op("failure_code", noi.id, "update", { code: "BRD" }),
    );
    expect(r.accepted).toBe(true);
  });

  it("a code's kind never changes", async () => {
    const w = await world(72);
    const code = await createCode(w, "problem", "VIB");
    w.stand.clock.advance(1000);
    const r = await push(
      w.stand,
      w.manager,
      await w.manager.op("failure_code", code.id, "update", { kind: "cause" }),
    );
    expect(r.reason).toBe("failure_code_kind");
  });
});

describe("failure_code_kind on work orders (contracts §55)", () => {
  it("takes codes of the column's kind only; a missing code is fk_missing", async () => {
    const w = await world(73);
    const brd = await createCode(w, "problem", "BRD");
    const wea = await createCode(w, "cause", "WEA");
    const rep = await createCode(w, "action", "REP");
    const woId = w.manager.newId();
    let r = await push(
      w.stand,
      w.manager,
      await w.manager.op("work_order", woId, "create", {
        site_id: SITE_1,
        title: "Pump",
        assignee_id: w.operator.actor.actor_id,
        problem_code_id: wea.id,
      }),
    );
    expect(r.reason).toBe("failure_code_kind");
    r = await push(
      w.stand,
      w.manager,
      await w.manager.op("work_order", woId, "create", {
        site_id: SITE_1,
        title: "Pump",
        assignee_id: w.operator.actor.actor_id,
        problem_code_id: brd.id,
      }),
    );
    expect(r.accepted).toBe(true);
    // The operator the work order is assigned to writes the codes with Done.
    w.stand.clock.advance(1000);
    r = await push(
      w.stand,
      w.operator,
      await w.operator.op("work_order", woId, "update", { cause_code_id: rep.id }),
    );
    expect(r.reason).toBe("failure_code_kind");
    r = await push(
      w.stand,
      w.operator,
      await w.operator.op("work_order", woId, "update", {
        cause_code_id: wea.id,
        action_code_id: rep.id,
      }),
    );
    expect(r.accepted).toBe(true);
    r = await push(
      w.stand,
      w.operator,
      await w.operator.op("work_order", woId, "update", { action_code_id: w.operator.newId() }),
    );
    expect(r.reason).toBe("fk_missing: action_code_id");
    // The five whys are not the operator's.
    r = await push(
      w.stand,
      w.operator,
      await w.operator.op("work_order", woId, "update", { rca: { whys: ["why"] } }),
    );
    expect(r.reason).toMatch(/operator may not change rca/);
    r = await push(
      w.stand,
      w.technician,
      await w.technician.op("work_order", woId, "update", {
        rca: { whys: ["Belt slipped", "Tension low"], root_cause: "No tension check in PM" },
      }),
    );
    expect(r.accepted).toBe(true);
  });
});

describe("failure-code invariants, properties", () => {
  it("whatever creates, renames and deletes arrive, no two live codes of a kind share a code", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            what: fc.constantFrom("create", "create", "rename", "delete"),
            kind: fc.constantFrom(...FAILURE_CODE_KINDS),
            code: fc.constantFrom("A", "a", "B", "C"),
            pick: fc.nat(),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        async (steps) => {
          const w = await world(80);
          const ids: string[] = [];
          for (const s of steps) {
            w.stand.clock.advance(1000);
            if (s.what === "create" || ids.length === 0) {
              const c = await createCode(w, s.kind, s.code);
              if (c.accepted) ids.push(c.id);
              continue;
            }
            const id = ids[s.pick % ids.length] as string;
            const op =
              s.what === "rename"
                ? await w.manager.op("failure_code", id, "update", { code: s.code })
                : await w.manager.op("failure_code", id, "delete", {});
            await push(w.stand, w.manager, op);
          }
          const seen = new Set<string>();
          for (const st of w.stand.authority.store.scan("failure_code")) {
            if (st.cls !== "editable" || st.fields.deleted_at != null) continue;
            const key = `${String(st.fields.kind)}|${codeKey(st.fields.code)}`;
            if (seen.has(key)) return false;
            seen.add(key);
          }
          return true;
        },
      ),
      { numRuns: 25 },
    );
  });

  it("a work order's code in a column is accepted exactly when the code is of that column's kind", async () => {
    const w = await world(81);
    const codes = {
      problem: (await createCode(w, "problem", "BRD")).id,
      cause: (await createCode(w, "cause", "WEA")).id,
      action: (await createCode(w, "action", "REP")).id,
    };
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          problem: fc.option(fc.constantFrom(...FAILURE_CODE_KINDS), { nil: undefined }),
          cause: fc.option(fc.constantFrom(...FAILURE_CODE_KINDS), { nil: undefined }),
          action: fc.option(fc.constantFrom(...FAILURE_CODE_KINDS), { nil: undefined }),
        }),
        async (pick) => {
          const payload: Record<string, unknown> = { site_id: SITE_1, title: "Fan" };
          let fits = true;
          for (const column of FAILURE_CODE_KINDS) {
            const given = pick[column];
            if (given === undefined) continue;
            payload[WO_CODE_FIELDS[column]] = codes[given];
            if (given !== column) fits = false;
          }
          w.stand.clock.advance(1000);
          const r = await push(
            w.stand,
            w.manager,
            await w.manager.op("work_order", w.manager.newId(), "create", payload),
          );
          return r.accepted === fits && (fits || r.reason === "failure_code_kind");
        },
      ),
      { numRuns: 40 },
    );
  });
});
