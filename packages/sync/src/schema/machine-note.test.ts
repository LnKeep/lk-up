// Contracts §153 through the authority: `asset.machine_note`, the machine's pinned note. A
// technician, a manager and an administrator write it (a technician only that: the note alone, with
// the stamp), an operator and a viewer are refused, the payload schema keeps it a non-empty text of
// at most 2 000 characters or null, the later write wins whole, and every role that reads the asset
// pulls it. A property over random runs ends with the stored note equal to the model of the matrix.

import { MACHINE_NOTE_MAX } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op } from "../op.ts";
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

type Who = "admin" | "manager" | "technician" | "operator" | "viewer";
const WHO: readonly Who[] = ["admin", "manager", "technician", "operator", "viewer"];
const WRITES_NOTE = new Set<Who>(["admin", "manager", "technician"]);

async function world(seed: number) {
  const stand = await createStand({ seed, systemWrites: true });
  const nodes = new Map<Who, TestNode>();
  let offset = 10;
  for (const role of WHO) {
    const node = await createTestNode({
      seed: seed + offset,
      actor: actor(`${role}${seed}`, role as Role, [SITE_1]),
      clock: stand.clock,
    });
    offset += 10;
    await enrol(stand, node);
    nodes.set(role, node);
  }
  const who = (w: Who): TestNode => nodes.get(w) as TestNode;
  const tick = () => stand.clock.advance(1000);
  const assetId = stand.system.newId();
  tick();
  await pushAccepted(stand.authority, stand.system, [
    await stand.system.op("asset", assetId, "create", { site_id: SITE_1, name: "Press" }),
  ]);
  const push = async (node: TestNode, ops: Op[]) => {
    tick();
    const res = await stand.authority.push(ops, { node_id: node.node_id });
    return {
      accepted: res.accepted.length === ops.length,
      reason: res.rejected[0]?.reason ?? null,
    };
  };
  /** An update of the asset by `w`. */
  const update = async (w: Who, patch: Record<string, unknown>) =>
    push(who(w), [await who(w).op("asset", assetId, "update", patch)]);
  const noteOf = (): unknown => {
    const state = stand.authority.store.get("asset", assetId);
    return state?.cls === "editable" ? (state.fields.machine_note ?? null) : "no such asset";
  };
  return { stand, who, update, noteOf, assetId };
}

describe("the machine note through the authority (contracts §153)", () => {
  it("a technician, a manager and an administrator write it; an operator and a viewer are refused", async () => {
    const w = await world(15301);
    for (const role of WHO) {
      const text = `Note by ${role}`;
      const res = await w.update(role, { machine_note: text });
      if (WRITES_NOTE.has(role)) {
        expect(res, role).toEqual({ accepted: true, reason: null });
        expect(w.noteOf()).toBe(text);
      } else {
        expect(res.accepted, role).toBe(false);
        expect(res.reason ?? "", role).toMatch(/may not update asset/);
      }
    }
    // the last accepted writer was the technician; the operator and the viewer moved nothing
    expect(w.noteOf()).toBe("Note by technician");
  });

  it("a technician writes the note alone: another field, or the note mixed with one, is refused", async () => {
    const w = await world(15302);
    expect((await w.update("technician", { machine_note: "Belt slips cold" })).accepted).toBe(true);
    for (const patch of [
      { name: "Press 2" },
      { status: "down" },
      { machine_note: "Changed", name: "Press 2" },
    ]) {
      const res = await w.update("technician", patch);
      expect(res.accepted, JSON.stringify(patch)).toBe(false);
      expect(res.reason ?? "").toMatch(/may not update asset/);
    }
    expect(w.noteOf()).toBe("Belt slips cold");
    // a manager still edits the other columns
    expect((await w.update("manager", { name: "Press 2" })).accepted).toBe(true);
  });

  it("the payload: cleared with null, never empty, at most the limit (the web trims what it writes)", async () => {
    const w = await world(15303);
    expect((await w.update("technician", { machine_note: "Run it empty first" })).accepted).toBe(
      true,
    );
    expect(w.noteOf()).toBe("Run it empty first");
    expect((await w.update("technician", { machine_note: null })).accepted).toBe(true);
    expect(w.noteOf()).toBeNull();
    for (const bad of ["", "   ", "x".repeat(MACHINE_NOTE_MAX + 1), 5]) {
      const res = await w.update("technician", { machine_note: bad });
      expect(res.accepted, String(bad).slice(0, 12)).toBe(false);
    }
    expect(
      (await w.update("technician", { machine_note: "x".repeat(MACHINE_NOTE_MAX) })).accepted,
    ).toBe(true);
  });

  it("two writers: the later write wins whole", async () => {
    const w = await world(15304);
    await w.update("technician", { machine_note: "First" });
    await w.update("manager", { machine_note: "Second" });
    expect(w.noteOf()).toBe("Second");
    await w.update("technician", { machine_note: "Third" });
    expect(w.noteOf()).toBe("Third");
  });

  it("everyone who reads the asset pulls the note, an operator and a viewer too", async () => {
    const w = await world(15305);
    await w.update("technician", { machine_note: "Belt slips cold" });
    for (const role of WHO) {
      const node = w.who(role);
      const pulled = await w.stand.authority.pull(0, { node_id: node.node_id });
      const notes = pulled.ops
        .filter((o) => o.entity === "asset" && o.entity_id === w.assetId)
        .map((o) => o.payload.machine_note)
        .filter((n) => n !== undefined);
      expect(notes, role).toEqual(["Belt slips cold"]);
    }
  });

  it("property: after any run of writes the note is what the matrix let through, last write wins", async () => {
    type Step = { who: Who; patch: "note" | "clear" | "name" | "mixed"; n: number };
    const arbStep: fc.Arbitrary<Step> = fc.record({
      who: fc.constantFrom(...WHO),
      patch: fc.constantFrom("note", "clear", "name", "mixed"),
      n: fc.integer({ min: 0, max: 99 }),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.array(arbStep, { minLength: 1, maxLength: 12 }),
        async (seed, steps) => {
          const w = await world(seed);
          let model: string | null = null;
          for (const step of steps) {
            const note = `Note ${step.n}`;
            const patch =
              step.patch === "note"
                ? { machine_note: note }
                : step.patch === "clear"
                  ? { machine_note: null }
                  : step.patch === "name"
                    ? { name: `Press ${step.n}` }
                    : { machine_note: note, name: `Press ${step.n}` };
            const res = await w.update(step.who, patch);
            const names = "machine_note" in patch;
            const noteOnly = names && !("name" in patch);
            const managers = step.who === "manager" || step.who === "admin";
            const allowed = managers || (step.who === "technician" && noteOnly);
            expect(res.accepted, `${step.who} ${step.patch}`).toBe(allowed);
            if (allowed && names) model = (patch as { machine_note: string | null }).machine_note;
          }
          expect(w.noteOf()).toBe(model);
        },
      ),
      { numRuns: 25 },
    );
  }, 120_000);
});
