// Contracts §108 through the authority: `reason_required` on changes of a done, closed or signed
// work order with electronic records mode on (examples of 108.2 a–d), the closing step and creates
// exempt, the server's own ops exempt; a signature's password proof (`signature_password_required`,
// `signature_proof_expired`, `signature_proof_used`); a reopen's reason kept by Needs attention's
// retry; and two properties — a model-based one over random histories (mode switches, status
// moves, answers, signatures with and without a proof, retracts, labour, edits, by people whose
// rights come from `roleAt(actor, row.site_id)`): an op is refused `reason_required` exactly when
// the model says the mode asks a reason and the op carries none, and the device's prediction over
// its synced replica equals the authority's; and a proof property (accepted iff live, the same
// person, item and meaning, within the TTL, unused).

import { roleAt, SIGNATURE_PROOF_TTL_MS, SYSTEM_ACTOR_ID, WO_TRANSITIONS } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op, Payload } from "../op.ts";
import type { ActorCtx } from "../policy.ts";
import {
  actor,
  createClient,
  createStand,
  createTestNode,
  enrol,
  ORG_ID,
  pushAccepted,
  SITE_1,
  SITE_2,
  syncOnce,
  type TestNode,
} from "../testkit.ts";
import { woStatusWrites } from "./auto-start.ts";
import {
  CHANGE_REASON_KEY,
  changeReasonNeed,
  REASON_REQUIRED,
  REASON_REQUIRED_TEXT,
  SIGNATURE_PASSWORD_REQUIRED,
  SIGNATURE_PROOF_EXPIRED,
  SIGNATURE_PROOF_USED,
  withChangeReason,
} from "./electronic-records.ts";
import { transitionAttentionPairing } from "./invariants.ts";

const CHECKLIST = {
  version: 1,
  items: [
    { id: "p1", label: "Guard intact?", kind: "pass_fail" },
    { id: "sig", label: "Technician", kind: "signature" },
    { id: "rev", label: "Supervisor", kind: "signature", meaning: "reviewed" },
  ],
};
const SHA = "a".repeat(64);

async function world(seed: number) {
  const stand = await createStand({ seed, systemWrites: true });
  const { authority, clock, system } = stand;
  const mk = async (name: string, role: ActorCtx["role"], sites: string[], offset: number) => {
    const node = await createTestNode({
      seed: seed + offset,
      actor: actor(`${name}${seed}`, role, sites),
      clock,
    });
    await enrol(stand, node);
    return node;
  };
  const manager = await mk("manager", "manager", [SITE_1], 10);
  const technician = await mk("tech", "technician", [SITE_1], 20);
  const outsider = await mk("outsider", "technician", [SITE_2], 30);
  // The server's instance actor (`SYSTEM_ACTOR_ID`): its ops bypass the matrix (systemWrites).
  const instance = await createTestNode({
    seed: seed + 40,
    actor: { actor_id: SYSTEM_ACTOR_ID, role: "admin", site_ids: [SITE_1, SITE_2] },
    clock,
  });
  authority.setActor(instance.actor);
  await authority.registerNode({
    node_id: instance.node_id,
    actor_id: SYSTEM_ACTOR_ID,
    public_key: instance.keys.publicKeyB64,
    revoked: false,
  });
  const tick = (ms = 1000) => clock.advance(ms);
  const push = async (node: TestNode, ops: Op[]) => {
    tick();
    const res = await authority.push(ops, { node_id: node.node_id });
    return {
      accepted: res.rejected.length === 0,
      reasons: res.rejected.map((r) => r.reason),
      reason: res.rejected[0]?.reason ?? null,
    };
  };
  const mode = async (on: boolean) => {
    tick();
    await pushAccepted(authority, system, [
      await system.op("org", ORG_ID, "update", {
        settings: on ? { electronic_records: true } : { electronic_records: false },
      }),
    ]);
  };
  const tech = technician.actor.actor_id;
  const workOrder = async () => {
    const id = manager.newId();
    tick();
    await pushAccepted(authority, manager, [
      await manager.op("work_order", id, "create", {
        site_id: SITE_1,
        title: "Press 4 guard",
        assignee_id: tech,
        checklist_snapshot: CHECKLIST,
      }),
    ]);
    return id;
  };
  const statusOf = (id: string) =>
    (authority.store.get("work_order", id)?.fields.status as string | undefined) ?? "open";
  /** The status change and its transition (one push), with a reason when given. */
  const move = async (node: TestNode, id: string, to: string, reason?: string) => {
    const from = statusOf(id);
    let writes = woStatusWrites({
      workOrderId: id,
      from: from as never,
      to: to as never,
      reason: to === "on_hold" ? "waiting_parts" : null,
      personId: node.actor.actor_id,
      now: clock.now(),
    });
    if (reason !== undefined) {
      // As the device stamps it: `_reason` on both, the row's reason on a reopen.
      const reopen = (from === "done" || from === "closed") && to !== "closed";
      writes = withChangeReason(writes, ["locked", reopen ? "reopen" : "locked"], reason);
    }
    const ops: Op[] = [];
    for (const w of writes) {
      ops.push(await node.op(w.entity, w.entity_id ?? node.newId(), w.kind, w.payload));
    }
    return push(node, ops);
  };
  /** The server's proof that `node` typed their password for `item` (an instance-signed op). */
  const proof = async (
    id: string,
    item: string,
    person = tech,
    meaning = item === "rev" ? "reviewed" : "performed",
  ) => {
    const proofId = instance.newId();
    tick();
    await pushAccepted(authority, instance, [
      await instance.op("signature_proof", proofId, "append", {
        site_id: SITE_1,
        work_order_id: id,
        person_id: person,
        item_id: item,
        meaning,
      }),
    ]);
    return proofId;
  };
  const answer = (node: TestNode, id: string, payload: Payload) =>
    node.op("checklist_result", node.newId(), "append", { work_order_id: id, ...payload });
  const sign = (node: TestNode, id: string, item: string, extra: Payload = {}) =>
    answer(node, id, { item_id: item, blob_sha: SHA, text: "Tom Tech", ...extra });
  return {
    stand,
    authority,
    clock,
    system,
    manager,
    technician,
    outsider,
    instance,
    tick,
    push,
    mode,
    workOrder,
    statusOf,
    move,
    proof,
    answer,
    sign,
  };
}

const why = (reason: string | null) => (reason === null ? null : reason.split(":")[0]);

describe("reasons for changes of finished records (contracts §108.2–108.3)", () => {
  it("off: nothing asks a reason; on: a done work order's edit, reopen, answer, labour need one", async () => {
    const w = await world(1);
    const id = await w.workOrder();
    expect((await w.move(w.technician, id, "in_progress")).accepted).toBe(true);
    expect((await w.move(w.technician, id, "done")).accepted).toBe(true);
    // mode off: an edit of a done work order goes through as before
    const edit = async (extra: Payload = {}) =>
      w.push(w.manager, [await w.manager.op("work_order", id, "update", { title: "x", ...extra })]);
    expect((await edit()).accepted).toBe(true);
    await w.mode(true);
    const refused = await edit();
    expect(refused.reason).toBe(REASON_REQUIRED_TEXT);
    expect(why(refused.reason)).toBe(REASON_REQUIRED);
    expect((await edit({ [CHANGE_REASON_KEY]: "  " })).accepted).toBe(false);
    expect((await edit({ [CHANGE_REASON_KEY]: "x".repeat(201) })).accepted).toBe(false);
    expect((await edit({ [CHANGE_REASON_KEY]: "Typo in the title" })).accepted).toBe(true);
    // an answer, a labour entry on the done work order
    const ans = await w.answer(w.technician, id, { item_id: "p1", pass: true });
    expect(why((await w.push(w.technician, [ans])).reason)).toBe(REASON_REQUIRED);
    const labor = (extra: Payload = {}) =>
      w.technician.op("labor_entry", w.technician.newId(), "append", {
        site_id: SITE_1,
        work_order_id: id,
        person_id: w.technician.actor.actor_id,
        minutes: 30,
        worked_on: 0,
        ...extra,
      });
    expect(why((await w.push(w.technician, [await labor()])).reason)).toBe(REASON_REQUIRED);
    expect(
      (await w.push(w.technician, [await labor({ [CHANGE_REASON_KEY]: "Forgot the time" })]))
        .accepted,
    ).toBe(true);
    // the closing step needs none; a reopen of the closed one does, the transition too
    expect((await w.move(w.manager, id, "closed")).accepted).toBe(true);
    const reopen = await w.move(w.manager, id, "open");
    expect(why(reopen.reasons[0] ?? null)).toBe(REASON_REQUIRED);
    expect(reopen.reasons[1]).toBe("transition_not_applied");
    expect((await w.move(w.manager, id, "open", "Wrong machine")).accepted).toBe(true);
    const transition = [...w.authority.store.scan("wo_status_transition")].find(
      (t) => t.fields.work_order_id === id && t.fields.from_status === "closed",
    );
    expect(transition?.fields.reason).toBe("Wrong machine");
    // open again: edits need nothing
    expect((await edit()).accepted).toBe(true);
    // a create never needs one
    expect((await w.workOrder()).length).toBe(26);
  });

  it("a reopen transition alone needs its own reason; the server's own ops never need one", async () => {
    const w = await world(2);
    await w.mode(true);
    const id = await w.workOrder();
    await w.move(w.technician, id, "in_progress");
    await w.move(w.technician, id, "done");
    const tr = (reason: string | null) =>
      w.manager.op("wo_status_transition", w.manager.newId(), "append", {
        work_order_id: id,
        from_status: "done",
        to_status: "open",
        reason,
      });
    expect(
      changeReasonNeed(
        { ...(await tr(null)), entity_id: undefined },
        w.authority.store.lookup,
        w.authority.store.scan,
      ),
    ).toBe("reopen");
    // the instance edits a done work order without a reason (a server rule)
    expect(
      (
        await w.push(w.instance, [
          await w.instance.op("work_order", id, "update", { description: "from a rule" }),
        ])
      ).accepted,
    ).toBe(true);
    // an admin is a person: asked like everyone
    expect(
      why(
        (await w.push(w.system, [await w.system.op("work_order", id, "update", { title: "y" })]))
          .reason,
      ),
    ).toBe(REASON_REQUIRED);
    // a delete of a done work order needs one too
    expect(
      why((await w.push(w.manager, [await w.manager.op("work_order", id, "delete", {})])).reason),
    ).toBe(REASON_REQUIRED);
  });

  it("a signed work order: the next signature is free, a change of the answers is not", async () => {
    const w = await world(3);
    await w.mode(true);
    const id = await w.workOrder();
    await w.move(w.technician, id, "in_progress");
    expect(
      (
        await w.push(w.technician, [
          await w.answer(w.technician, id, { item_id: "p1", pass: true }),
        ])
      ).accepted,
    ).toBe(true);
    const p1 = await w.proof(id, "sig");
    expect(
      (await w.push(w.technician, [await w.sign(w.technician, id, "sig", { proof_id: p1 })]))
        .accepted,
    ).toBe(true);
    // a changed answer after the signature needs a reason
    const change = await w.answer(w.technician, id, { item_id: "p1", pass: false });
    expect(why((await w.push(w.technician, [change])).reason)).toBe(REASON_REQUIRED);
    // the supervisor's signature (another item) is the next one: no reason
    const p2 = await w.proof(id, "rev", w.manager.actor.actor_id);
    expect(
      (await w.push(w.manager, [await w.sign(w.manager, id, "rev", { proof_id: p2 })])).accepted,
    ).toBe(true);
    // signing the same item again needs a reason (and a fresh proof)
    const p3 = await w.proof(id, "sig");
    const again = await w.sign(w.technician, id, "sig", { proof_id: p3 });
    expect(why((await w.push(w.technician, [again])).reason)).toBe(REASON_REQUIRED);
    const p4 = await w.proof(id, "sig");
    expect(
      (
        await w.push(w.technician, [
          await w.sign(w.technician, id, "sig", { proof_id: p4, [CHANGE_REASON_KEY]: "Smudged" }),
        ])
      ).accepted,
    ).toBe(true);
    // Done itself is no change of the answers
    expect((await w.move(w.technician, id, "done")).accepted).toBe(true);
  });

  it("Needs attention's retry of a refused reopen keeps the reason on its transition", async () => {
    const w = await world(4);
    const id = await w.workOrder();
    const op = await w.manager.op("wo_status_transition", w.manager.newId(), "append", {
      work_order_id: id,
      from_status: "done",
      to_status: "open",
      reason: null,
    });
    const retried = await w.manager.op("work_order", id, "update", {
      status: "open",
      [CHANGE_REASON_KEY]: "Wrong machine",
    });
    const before = { ...w.authority.store.get("work_order", id) } as never;
    const fixed = transitionAttentionPairing.retryPayload?.(op, retried, {
      ...(before as object),
      fields: { status: "done" },
    } as never);
    expect(fixed?.reason).toBe("Wrong machine");
  });
});

describe("signatures re-ask the password (contracts §108.4)", () => {
  it("off: a signature without a proof; on: refused without one, expired, used, someone else's", async () => {
    const w = await world(11);
    const id = await w.workOrder();
    await w.move(w.technician, id, "in_progress");
    expect((await w.push(w.technician, [await w.sign(w.technician, id, "sig")])).accepted).toBe(
      true,
    );
    const id2 = await w.workOrder();
    await w.move(w.technician, id2, "in_progress");
    await w.mode(true);
    const signs = async (extra: Payload) =>
      w.push(w.technician, [await w.sign(w.technician, id2, "sig", extra)]);
    expect(why((await signs({})).reason)).toBe(SIGNATURE_PASSWORD_REQUIRED);
    expect(why((await signs({ proof_id: w.technician.newId() })).reason)).toBe(
      SIGNATURE_PASSWORD_REQUIRED,
    );
    // someone else's proof, another item's, another meaning's
    const other = await w.proof(id2, "sig", w.manager.actor.actor_id);
    expect(why((await signs({ proof_id: other })).reason)).toBe(SIGNATURE_PASSWORD_REQUIRED);
    const otherItem = await w.proof(id2, "rev");
    expect(why((await signs({ proof_id: otherItem })).reason)).toBe(SIGNATURE_PASSWORD_REQUIRED);
    const otherMeaning = await w.proof(id2, "sig", undefined, "approved");
    expect(why((await signs({ proof_id: otherMeaning })).reason)).toBe(SIGNATURE_PASSWORD_REQUIRED);
    // too late
    const old = await w.proof(id2, "sig");
    w.tick(SIGNATURE_PROOF_TTL_MS + 1000);
    expect((await signs({ proof_id: old })).reason).toBe(SIGNATURE_PROOF_EXPIRED);
    // fresh: accepted once, then used
    const fresh = await w.proof(id2, "sig");
    expect((await signs({ proof_id: fresh })).accepted).toBe(true);
    expect((await signs({ proof_id: fresh, [CHANGE_REASON_KEY]: "Again" })).reason).toBe(
      SIGNATURE_PROOF_USED,
    );
    // a pass/fail answer never needs a proof
    expect(
      (
        await w.push(w.technician, [
          await w.answer(w.technician, id2, {
            item_id: "p1",
            pass: true,
            [CHANGE_REASON_KEY]: "after the signature",
          }),
        ])
      ).accepted,
    ).toBe(true);
    // nobody writes a proof through sync, not even an admin
    expect(
      (
        await w.push(w.system, [
          await w.system.op("signature_proof", w.system.newId(), "append", {
            site_id: SITE_1,
            work_order_id: id2,
            person_id: w.technician.actor.actor_id,
            item_id: "sig",
            meaning: "performed",
          }),
        ])
      ).accepted,
    ).toBe(true); // the stand's "system" admin stands in for the instance (systemWrites)
    expect(
      (
        await w.push(w.manager, [
          await w.manager.op("signature_proof", w.manager.newId(), "append", {
            site_id: SITE_1,
            work_order_id: id2,
            person_id: w.manager.actor.actor_id,
            item_id: "rev",
            meaning: "reviewed",
          }),
        ])
      ).reason,
    ).toBe("signature proofs are written by the server only");
  });

  it("property: a signature is accepted iff its proof is live, the signer's, the item's and meaning's, fresh and unused", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 100, max: 10_000 }),
        fc.constantFrom("sig", "rev"),
        fc.record({
          person: fc.constantFrom("tech", "manager"),
          item: fc.constantFrom("sig", "rev"),
          meaning: fc.constantFrom("performed", "reviewed", "approved"),
          late: fc.boolean(),
          reuse: fc.boolean(),
          none: fc.boolean(),
        }),
        async (seed, item, p) => {
          const w = await world(seed);
          await w.mode(true);
          const id = await w.workOrder();
          await w.move(w.technician, id, "in_progress");
          const person =
            p.person === "tech" ? w.technician.actor.actor_id : w.manager.actor.actor_id;
          const proofId = p.none ? null : await w.proof(id, p.item, person, p.meaning);
          if (p.late) w.tick(SIGNATURE_PROOF_TTL_MS + 5000);
          if (p.reuse && proofId) {
            // a first use by another answer on the same proof (a different slot when it differs)
            await w.push(w.technician, [
              await w.sign(w.technician, id, p.item, {
                proof_id: proofId,
                [CHANGE_REASON_KEY]: "first",
              }),
            ]);
          }
          const reusedOk =
            p.reuse &&
            proofId !== null &&
            p.person === "tech" &&
            p.meaning === (p.item === "rev" ? "reviewed" : "performed") &&
            !p.late;
          const res = await w.push(w.technician, [
            await w.sign(w.technician, id, item, {
              ...(proofId ? { proof_id: proofId } : {}),
              [CHANGE_REASON_KEY]: "second",
            }),
          ]);
          const meaningOk = p.meaning === (item === "rev" ? "reviewed" : "performed");
          const matches = proofId !== null && p.person === "tech" && p.item === item && meaningOk;
          const expected = matches ? (p.late ? "expired" : reusedOk ? "used" : "ok") : "missing";
          const got =
            res.reason === null
              ? "ok"
              : res.reason === SIGNATURE_PROOF_EXPIRED
                ? "expired"
                : res.reason === SIGNATURE_PROOF_USED
                  ? "used"
                  : why(res.reason) === SIGNATURE_PASSWORD_REQUIRED
                    ? "missing"
                    : res.reason;
          return got === expected;
        },
      ),
      { numRuns: 60 },
    );
  }, 120_000);
});

type Step =
  | { t: "mode"; on: boolean }
  | { t: "move"; pick: number; reason: boolean }
  | { t: "answer"; reason: boolean }
  | { t: "sign"; item: "sig" | "rev"; proof: boolean; reason: boolean }
  | { t: "retract"; pick: number; reason: boolean }
  | { t: "labor"; reason: boolean }
  | { t: "edit"; reason: boolean; who: "manager" | "outsider" };

const arbStep: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ t: fc.constant("mode" as const), on: fc.boolean() }),
  fc.record({ t: fc.constant("move" as const), pick: fc.nat(5), reason: fc.boolean() }),
  fc.record({ t: fc.constant("answer" as const), reason: fc.boolean() }),
  fc.record({
    t: fc.constant("sign" as const),
    item: fc.constantFrom("sig" as const, "rev" as const),
    proof: fc.boolean(),
    reason: fc.boolean(),
  }),
  fc.record({ t: fc.constant("retract" as const), pick: fc.nat(10), reason: fc.boolean() }),
  fc.record({ t: fc.constant("labor" as const), reason: fc.boolean() }),
  fc.record({
    t: fc.constant("edit" as const),
    reason: fc.boolean(),
    who: fc.constantFrom("manager" as const, "outsider" as const),
  }),
);

describe("the model of contracts §108.2 against the authority and the device", () => {
  it("property: refused `reason_required` iff the mode is on, the model asks a reason and none rides along; the device predicts the same over its replica", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 100_000 }),
        fc.array(arbStep, { minLength: 4, maxLength: 18 }),
        async (seed, steps) => {
          const w = await world(seed);
          const id = await w.workOrder();
          // The technician's phone: its replica predicts what the authority will say.
          const phone = await createClient(w.stand, {
            seed: seed + 77,
            actor: w.technician.actor,
          });
          const model = {
            mode: false,
            status: "open",
            signed: new Set<string>(),
            live: [] as Array<{ id: string; item: string; payload: Payload }>,
          };
          const finished = () => model.status === "done" || model.status === "closed";
          const REASON = { [CHANGE_REASON_KEY]: "Because" };
          /** The device's prediction equals the authority's for the technician's op. */
          const predictsLikeServer = async (op: Op) => {
            await syncOnce(phone, w.authority, { skipPush: true });
            const onPhone = changeReasonNeed(op, phone.replica.lookup, phone.replica.scan);
            const onServer = changeReasonNeed(op, w.authority.store.lookup, w.authority.store.scan);
            return onPhone === onServer;
          };
          for (const step of steps) {
            switch (step.t) {
              case "mode":
                await w.mode(step.on);
                model.mode = step.on;
                break;
              case "move": {
                const targets = WO_TRANSITIONS[model.status as keyof typeof WO_TRANSITIONS];
                const to = targets[step.pick % targets.length];
                if (!to) break;
                const node = w.manager;
                const from = model.status;
                const need =
                  model.mode &&
                  (from === "done" || from === "closed") &&
                  !(from === "done" && to === "closed");
                const res = await w.move(node, id, to, step.reason ? "Because" : undefined);
                const expectRefused = need && !step.reason;
                if (expectRefused) {
                  if (why(res.reasons[0] ?? null) !== REASON_REQUIRED) return false;
                } else {
                  if (!res.accepted) return false;
                  model.status = to;
                }
                break;
              }
              case "answer":
              case "sign":
              case "labor": {
                const node = w.technician;
                let op: Op;
                let proofNeeded = false;
                let item = "p1";
                if (step.t === "labor") {
                  op = await node.op("labor_entry", node.newId(), "append", {
                    site_id: SITE_1,
                    work_order_id: id,
                    person_id: node.actor.actor_id,
                    minutes: 10,
                    worked_on: 0,
                    ...(step.reason ? REASON : {}),
                  });
                } else if (step.t === "answer") {
                  op = await w.answer(node, id, {
                    item_id: "p1",
                    pass: true,
                    ...(step.reason ? REASON : {}),
                  });
                } else {
                  item = step.item;
                  const proofId = step.proof ? await w.proof(id, item) : null;
                  proofNeeded = model.mode && !step.proof;
                  op = await w.sign(node, id, item, {
                    ...(proofId ? { proof_id: proofId } : {}),
                    ...(step.reason ? REASON : {}),
                  });
                }
                const signedAny = model.signed.size > 0;
                const need =
                  model.mode &&
                  (finished() ||
                    (step.t !== "labor" &&
                      signedAny &&
                      !(step.t === "sign" && !model.signed.has(item))));
                if (!(await predictsLikeServer(op))) return false;
                const res = await w.push(node, [op]);
                if (need && !step.reason) {
                  if (why(res.reason) !== REASON_REQUIRED) return false;
                } else if (proofNeeded) {
                  if (why(res.reason) !== SIGNATURE_PASSWORD_REQUIRED) return false;
                } else {
                  if (!res.accepted) return false;
                  if (step.t !== "labor") {
                    model.live.push({ id: op.entity_id, item, payload: op.payload });
                    if (step.t === "sign") model.signed.add(item);
                  }
                }
                break;
              }
              case "retract": {
                const target = model.live[step.pick % Math.max(1, model.live.length)];
                if (!target) break;
                const need = model.mode && (finished() || model.signed.size > 0);
                const { [CHANGE_REASON_KEY]: _old, proof_id: _p, ...copy } = target.payload;
                const op = await w.manager.op("checklist_result", w.manager.newId(), "retract", {
                  ...copy,
                  retracts: target.id,
                  ...(step.reason ? REASON : {}),
                });
                const res = await w.push(w.manager, [op]);
                if (need && !step.reason) {
                  if (why(res.reason) !== REASON_REQUIRED) return false;
                } else {
                  if (!res.accepted) return false;
                  model.live = model.live.filter((l) => l.id !== target.id);
                  model.signed = new Set(
                    model.live.filter((l) => l.item !== "p1").map((l) => l.item),
                  );
                }
                break;
              }
              case "edit": {
                const node = step.who === "manager" ? w.manager : w.outsider;
                const op = await node.op("work_order", id, "update", {
                  description: `edit ${node.newId()}`,
                  ...(step.reason ? REASON : {}),
                });
                const res = await w.push(node, [op]);
                // the matrix first, by the role at the work order's site (never `actor.role`)
                const role = roleAt(
                  {
                    person_id: node.actor.actor_id,
                    role: node.actor.role,
                    site_ids: node.actor.site_ids,
                  },
                  SITE_1,
                );
                if (role === null) {
                  if (res.accepted || why(res.reason) === REASON_REQUIRED) return false;
                  break;
                }
                const need = model.mode && finished();
                if (need && !step.reason) {
                  if (why(res.reason) !== REASON_REQUIRED) return false;
                } else if (!res.accepted) return false;
                break;
              }
            }
          }
          return true;
        },
      ),
      { numRuns: 40 },
    );
  }, 120_000);
});
