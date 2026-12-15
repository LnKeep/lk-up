// Contracts §107 through the authority: the invariants of the requester's answer
// (`survey_not_open`, `survey_site_mismatch`, `survey_answered`) and of a follow-up request
// (`follow_up_site_mismatch`), the matrix's refusals (someone else answering, a retract), a survey
// actor through the `nodeActor` hook (its own request's answer only), the readers, and a
// model-based property: random status changes and answers — an answer is accepted iff an
// independent oracle says so, and there is never more than one live answer per pair.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { LocalWrite } from "../client.ts";
import type { Op } from "../op.ts";
import type { ActorCtx, Role } from "../policy.ts";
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
import { woStatusWrites } from "./auto-start.ts";
import {
  FOLLOW_UP_SITE_MISMATCH,
  followUpRequestsOf,
  SURVEY_ANSWERED,
  SURVEY_NOT_OPEN,
  SURVEY_SITE_MISMATCH,
  surveyAnswers,
  surveyPair,
} from "./request-survey.ts";

type Status = "open" | "in_progress" | "on_hold" | "done" | "closed";

async function world(seed: number) {
  // The survey node's actor, set once the node exists (the hook reads it per op).
  let survey: { node_id: string; actor: ActorCtx } | null = null;
  const stand = await createStand({
    seed,
    systemWrites: true,
    hooks: {
      nodeActor: (node, actorId) =>
        survey && node.node_id === survey.node_id
          ? actorId === survey.actor.actor_id
            ? survey.actor
            : "survey_link_inactive"
          : undefined,
    },
  });
  const mk = async (name: string, role: Role, sites: string[], offset: number) => {
    const node = await createTestNode({
      seed: seed + offset,
      actor: actor(`${name}${seed}`, role, sites),
      clock: stand.clock,
    });
    await enrol(stand, node);
    return node;
  };
  const manager = await mk("manager", "manager", [SITE_1, SITE_2], 10);
  const technician = await mk("tech", "technician", [SITE_1], 20);
  const operator = await mk("operator", "operator", [SITE_1], 30);
  const tick = () => stand.clock.advance(1000);
  const push = async (node: TestNode, ops: Op[]) => {
    tick();
    const res = await stand.authority.push(ops, { node_id: node.node_id });
    return {
      accepted: res.accepted.length === ops.length,
      reason: res.rejected[0]?.reason ?? null,
    };
  };
  const writeMany = async (node: TestNode, writes: readonly LocalWrite[]) => {
    const ops: Op[] = [];
    for (const w of writes) {
      ops.push(await node.op(w.entity, w.entity_id ?? node.newId(), w.kind, w.payload));
    }
    return push(node, ops);
  };
  const lookup = (e: string, id: string) => stand.authority.store.get(e, id);
  const statusOf = (wo: string) => String(lookup("work_order", wo)?.fields.status ?? "open");
  /** A request by `reporter` (anonymous through the system when null), accepted into a work order. */
  const acceptedRequest = async (reporter: TestNode | null, site = SITE_1) => {
    const req = manager.newId();
    const wo = manager.newId();
    const by = reporter ?? stand.system;
    tick();
    await pushAccepted(stand.authority, by, [
      await by.op("request", req, "create", {
        site_id: site,
        title: "Belt noise",
        reporter_id: reporter ? reporter.actor.actor_id : null,
      }),
    ]);
    tick();
    await pushAccepted(stand.authority, manager, [
      await manager.op("work_order", wo, "create", {
        site_id: site,
        title: "Belt noise",
        source_request_id: req,
      }),
      await manager.op("request", req, "update", { status: "accepted", work_order_id: wo }),
    ]);
    return { req, wo };
  };
  const move = async (wo: string, to: Status) => {
    const from = statusOf(wo) as Status;
    return writeMany(
      manager,
      woStatusWrites({
        workOrderId: wo,
        from,
        to,
        personId: manager.actor.actor_id,
        now: stand.clock.now(),
        ...(to === "on_hold" ? { reason: "parts" } : {}),
      }),
    );
  };
  const finish = async (wo: string) => {
    await move(wo, "in_progress");
    return move(wo, "done");
  };
  const answer = async (
    node: TestNode,
    pair: { req: string; wo: string },
    extra: Record<string, unknown> = {},
  ) => {
    const id = node.newId();
    const res = await push(node, [
      await node.op("request_feedback", id, "append", {
        request_id: pair.req,
        work_order_id: pair.wo,
        site_id: SITE_1,
        helped: false,
        note: "Still noisy",
        via: "app",
        ...extra,
      }),
    ]);
    return { ...res, id };
  };
  const answers = () => surveyAnswers(stand.authority.store.scan("request_feedback"));
  /** A node the hook treats as the survey link of `req` (contracts §107.4). */
  const surveyNode = async (req: string, offset = 90) => {
    const linkId = manager.newId();
    const actorCtx: ActorCtx = {
      actor_id: linkId,
      role: "operator",
      site_ids: [SITE_1],
      site_roles: { [SITE_1]: "operator" },
      survey_of: req,
    };
    const node = await createTestNode({ seed: seed + offset, actor: actorCtx, clock: stand.clock });
    await stand.authority.registerNode({
      node_id: node.node_id,
      actor_id: node.node_id,
      public_key: node.keys.publicKeyB64,
      revoked: false,
    });
    survey = { node_id: node.node_id, actor: actorCtx };
    return node;
  };
  return {
    stand,
    manager,
    technician,
    operator,
    push,
    writeMany,
    acceptedRequest,
    move,
    finish,
    answer,
    answers,
    surveyNode,
    lookup,
  };
}

describe("the requester's answer on the authority (contracts §107.1)", () => {
  it("is accepted once the work order is done, once per pair; refused before, on a wrong site, twice, by someone else and as a retract", async () => {
    const w = await world(1);
    const pair = await w.acceptedRequest(w.operator);
    // not done yet
    expect((await w.answer(w.operator, pair)).reason).toBe(SURVEY_NOT_OPEN);
    expect(surveyPair(w.lookup, pair.req)).toBeNull();
    expect((await w.finish(pair.wo)).accepted).toBe(true);
    expect(surveyPair(w.lookup, pair.req)).toEqual({
      request_id: pair.req,
      work_order_id: pair.wo,
      site_id: SITE_1,
    });
    // a wrong site copy, and a work order that is not the request's
    expect((await w.answer(w.operator, pair, { site_id: SITE_2 })).reason).toBe(
      "request_feedback row is outside the actor's sites",
    );
    const other = await w.acceptedRequest(w.operator);
    await w.finish(other.wo);
    expect((await w.answer(w.operator, { req: pair.req, wo: other.wo })).reason).toBe(
      SURVEY_NOT_OPEN,
    );
    // the technician did the work: not theirs to answer; nor the manager's
    expect((await w.answer(w.technician, pair)).reason).toContain("reporter");
    expect((await w.answer(w.manager, pair)).reason).toContain("reporter");
    // the reporter answers once
    const first = await w.answer(w.operator, pair);
    expect(first.accepted).toBe(true);
    expect((await w.answer(w.operator, pair, { helped: true })).reason).toBe(SURVEY_ANSWERED);
    expect(w.answers().map((a) => [a.request_id, a.helped, a.note, a.via])).toEqual([
      [pair.req, false, "Still noisy", "app"],
    ]);
    // nobody retracts it
    const retract = await w.push(w.manager, [
      await w.manager.op("request_feedback", w.manager.newId(), "retract", {
        request_id: pair.req,
        work_order_id: pair.wo,
        site_id: SITE_1,
        helped: false,
        via: "app",
        retracts: first.id,
      }),
    ]);
    expect(retract.reason).toContain("nobody may retract request_feedback");
    // a closed work order still takes its (first) answer
    await w.move(other.wo, "closed");
    expect((await w.answer(w.operator, other, { helped: true, note: null })).accepted).toBe(true);
  });

  it("a site copy that is not the request's is survey_site_mismatch (for someone at both sites)", async () => {
    const w = await world(2);
    // the manager of both sites reports themselves (a manager reporting is a reporter too)
    const pair = await w.acceptedRequest(w.manager);
    await w.finish(pair.wo);
    expect((await w.answer(w.manager, pair, { site_id: SITE_2 })).reason).toBe(
      SURVEY_SITE_MISMATCH,
    );
    expect((await w.answer(w.manager, pair)).accepted).toBe(true);
  });

  it("a survey actor answers its own request by email through the hook, and nothing else", async () => {
    const w = await world(3);
    const pair = await w.acceptedRequest(null);
    const mine = await w.acceptedRequest(w.operator);
    await w.finish(pair.wo);
    await w.finish(mine.wo);
    const link = await w.surveyNode(pair.req);
    expect((await w.answer(link, mine, { via: "email" })).reason).toBe(
      "a survey link writes only its own answer",
    );
    expect((await w.answer(link, pair)).reason).toBe("a survey link answers by email, as itself");
    const comment = await w.push(link, [
      await link.op("comment", link.newId(), "append", {
        entity: "request",
        entity_id: pair.req,
        body: "hi",
      }),
    ]);
    expect(comment.reason).toBe("a survey link may not append comment");
    const ok = await w.answer(link, pair, { via: "email", helped: true });
    expect(ok.accepted).toBe(true);
    expect(w.answers()[0]?.by).toBe(link.actor.actor_id);
    expect((await w.answer(link, pair, { via: "email" })).reason).toBe(SURVEY_ANSWERED);
  });

  it("a follow-up request names a work order of its own site; only managers (or the server) set it", async () => {
    const w = await world(4);
    const pair = await w.acceptedRequest(w.operator);
    const create = async (node: TestNode, site: string, extra: Record<string, unknown> = {}) => {
      const id = node.newId();
      const res = await w.push(node, [
        await node.op("request", id, "create", {
          site_id: site,
          title: "Belt noise again",
          reporter_id: w.operator.actor.actor_id,
          source_work_order_id: pair.wo,
          ...extra,
        }),
      ]);
      return { ...res, id };
    };
    expect((await create(w.manager, SITE_2)).reason).toBe(FOLLOW_UP_SITE_MISMATCH);
    expect((await create(w.operator, SITE_1)).reason).toContain("source_work_order_id");
    const made = await create(w.manager, SITE_1);
    expect(made.accepted).toBe(true);
    expect(followUpRequestsOf((e) => w.stand.authority.store.scan(e), pair.wo)).toEqual([made.id]);
  });
});

describe("the answer under random histories (contracts §107.1, model-based)", () => {
  type Step =
    | { kind: "move"; to: Status }
    | { kind: "answer"; who: "operator" | "technician" | "manager"; helped: boolean };
  const arbStep: fc.Arbitrary<Step> = fc.oneof(
    fc.record({
      kind: fc.constant("move" as const),
      to: fc.constantFrom<Status>("open", "in_progress", "on_hold", "done", "closed"),
    }),
    fc.record({
      kind: fc.constant("answer" as const),
      who: fc.constantFrom("operator" as const, "technician" as const, "manager" as const),
      helped: fc.boolean(),
    }),
  );

  it("an answer is accepted iff the reporter answers a done or closed work order not answered yet; never two", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(arbStep, { minLength: 1, maxLength: 12 }), async (steps) => {
        const w = await world(100);
        const pair = await w.acceptedRequest(w.operator);
        let answered = false;
        for (const step of steps) {
          if (step.kind === "move") {
            await w.move(pair.wo, step.to);
            continue;
          }
          const status = String(w.lookup("work_order", pair.wo)?.fields.status ?? "open");
          const expected =
            step.who === "operator" && !answered && (status === "done" || status === "closed");
          const res = await w.answer(w[step.who], pair, { helped: step.helped });
          if (res.accepted !== expected) return false;
          if (res.accepted) answered = true;
        }
        const live = w.answers().filter((a) => a.request_id === pair.req);
        return live.length === (answered ? 1 : 0);
      }),
      { numRuns: 25 },
    );
  });
});
