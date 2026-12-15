// The pool of free tasks (contracts §168.1) and who may Take what (§168.2, §168.3): membership of each
// kind, the team rule, the sites where the person is a mechanic, the order, and the predicates against
// the real matrix.

import type { Actor } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  compareFree,
  type FreeInput,
  freeTasks,
  isMechanic,
  isMechanicAt,
  mayTakeRequest,
  mayTakeWorkOrder,
  priorityRank,
} from "./free-tasks.ts";

const A = "01SITEAAAAAAAAAAAAAAAAAAAA";
const B = "01SITEBBBBBBBBBBBBBBBBBBBB";
const ME = "01PERSONMEMEMEMEMEMEMEMEM";
const T0 = 1_750_000_000_000;

function rec(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} };
}

const wo = (id: string, fields: Record<string, unknown> = {}) =>
  rec("work_order", id, {
    site_id: A,
    title: `Title ${id}`,
    status: "open",
    priority: "medium",
    created_at: T0,
    ...fields,
  });

const request = (id: string, fields: Record<string, unknown> = {}) =>
  rec("request", id, {
    site_id: A,
    title: `Request ${id}`,
    status: "new",
    priority: "medium",
    created_at: T0,
    ...fields,
  });

const remark = (id: string, fields: Record<string, unknown> = {}) =>
  request(id, { kind: "remark", floor_only: false, ...fields });

function actor(roles: Record<string, "operator" | "viewer" | "technician" | "manager">): Actor {
  const order = ["viewer", "operator", "technician", "manager"] as const;
  let role: (typeof order)[number] = "viewer";
  for (const r of Object.values(roles)) if (order.indexOf(r) > order.indexOf(role)) role = r;
  return { person_id: ME, role, site_ids: Object.keys(roles), site_roles: roles };
}

const TECH = actor({ [A]: "technician" });

function input(over: Partial<FreeInput>): FreeInput {
  return {
    workOrders: [],
    requests: [],
    actor: TECH,
    liveTeams: new Set(),
    myTeams: new Set(),
    stoppedAssets: new Set(),
    ...over,
  };
}

const ids = (over: Partial<FreeInput>) => freeTasks(input(over)).map((t) => t.id);

describe("who is in the pool (contracts §168.1)", () => {
  it("a work order is free when it is open and nobody holds it", () => {
    expect(
      ids({
        workOrders: [
          wo("free"),
          wo("held", { assignee_id: "X" }),
          wo("started", { status: "in_progress" }),
          wo("hold", { status: "on_hold" }),
          wo("done", { status: "done" }),
          wo("gone", { deleted_at: T0 }),
          wo("noStatus", { status: undefined }),
        ],
      }),
    ).toEqual(["free", "noStatus"]);
  });

  it("a request is free when it is plain and new; a remark when it is new", () => {
    expect(
      ids({
        requests: [
          request("r1"),
          request("r2", { status: "accepted" }),
          request("r3", { status: "rejected" }),
          request("r4", { deleted_at: T0 }),
          remark("m1"),
          remark("m2", { status: "accepted" }),
          remark("m3", { floor_only: true }),
          request("noStatus", { status: undefined }),
        ],
      }).sort(),
    ).toEqual(["m1", "m3", "noStatus", "r1"]);
    const kinds = freeTasks(input({ requests: [request("r1"), remark("m1")] })).map((t) => t.kind);
    expect(kinds.sort()).toEqual(["remark", "request"]);
  });

  it("a team's work order is free for the team: its members list it, other mechanics do not", () => {
    const teams = { liveTeams: new Set(["T1", "T2"]), myTeams: new Set(["T1"]) };
    expect(
      ids({
        ...teams,
        workOrders: [wo("mine", { team_id: "T1" }), wo("theirs", { team_id: "T2" }), wo("none")],
      }).sort(),
    ).toEqual(["mine", "none"]);
    // the team is gone (deleted, or unknown to the device): no team, so free for everyone
    expect(ids({ workOrders: [wo("orphan", { team_id: "T9" })], ...teams })).toEqual(["orphan"]);
    expect(
      freeTasks(input({ ...teams, workOrders: [wo("mine", { team_id: "T1" })] }))[0]?.teamId,
    ).toBe("T1");
  });

  it("only the sites where the person is a mechanic: a technician on A, a viewer on B", () => {
    const person = actor({ [A]: "technician", [B]: "viewer" });
    expect(
      ids({
        actor: person,
        workOrders: [wo("a"), wo("b", { site_id: B })],
        requests: [request("ra"), request("rb", { site_id: B }), remark("mb", { site_id: B })],
      }).sort(),
    ).toEqual(["a", "ra"]);
    expect(isMechanicAt(person, A)).toBe(true);
    expect(isMechanicAt(person, B)).toBe(false);
    expect(isMechanicAt(person, "elsewhere")).toBe(false);
    expect(isMechanic(person)).toBe(true);
    expect(isMechanic(actor({ [B]: "operator" }))).toBe(false);
    expect(isMechanic(actor({ [B]: "viewer" }))).toBe(false);
    expect(isMechanic(null)).toBe(false);
    expect(ids({ actor: null, workOrders: [wo("a")] })).toEqual([]);
    // a manager is a mechanic too: the page is theirs as well
    expect(ids({ actor: actor({ [A]: "manager" }), workOrders: [wo("a")] })).toEqual(["a"]);
  });
});

describe("the order (contracts §168.1)", () => {
  it("a stopped machine first, then critical → low, then the oldest, then the id", () => {
    const list = freeTasks(
      input({
        stoppedAssets: new Set(["M1"]),
        workOrders: [
          wo("lowOld", { priority: "low", created_at: T0 }),
          wo("critNew", { priority: "critical", created_at: T0 + 5 }),
          wo("critOld", { priority: "critical", created_at: T0 }),
          wo("highStopped", { priority: "high", asset_id: "M1", created_at: T0 + 9 }),
          wo("lowStopped", { priority: "low", asset_id: "M1", created_at: T0 + 1 }),
          wo("tieB", { priority: "medium", created_at: T0 + 7 }),
          wo("tieA", { priority: "medium", created_at: T0 + 7 }),
          wo("medium", { priority: "medium", created_at: T0 + 2 }),
        ],
        requests: [remark("remarkMedium", { created_at: T0 + 3 })],
      }),
    );
    expect(list.map((t) => t.id)).toEqual([
      "highStopped",
      "lowStopped",
      "critOld",
      "critNew",
      "medium",
      "remarkMedium",
      "tieA",
      "tieB",
      "lowOld",
    ]);
    expect(list.filter((t) => t.stopped).map((t) => t.id)).toEqual(["highStopped", "lowStopped"]);
    expect(list.every((t, i) => i === 0 || compareFree(list[i - 1] as never, t) <= 0)).toBe(true);
  });

  it("an unknown priority reads as medium, and the ranks run critical → low", () => {
    expect(
      ids({ workOrders: [wo("odd", { priority: "urgent" }), wo("high", { priority: "high" })] }),
    ).toEqual(["high", "odd"]);
    expect([
      priorityRank("critical"),
      priorityRank("high"),
      priorityRank("medium"),
      priorityRank("low"),
    ]).toEqual([0, 1, 2, 3]);
  });
});

describe("who may Take what (contracts §168.2, §168.3)", () => {
  const free = wo("w1", { id: "w1" });

  it("a work order: a mechanic of its site, when it is open and nobody holds it", () => {
    expect(mayTakeWorkOrder(TECH, free)).toBe(true);
    expect(mayTakeWorkOrder(actor({ [A]: "manager" }), free)).toBe(true);
    expect(mayTakeWorkOrder(actor({ [A]: "operator" }), free)).toBe(false);
    expect(mayTakeWorkOrder(actor({ [A]: "viewer" }), free)).toBe(false);
    expect(mayTakeWorkOrder(actor({ [B]: "technician" }), free)).toBe(false);
    expect(mayTakeWorkOrder(null, free)).toBe(false);
    expect(mayTakeWorkOrder(TECH, wo("w2", { assignee_id: "X" }))).toBe(false);
    expect(mayTakeWorkOrder(TECH, wo("w3", { status: "in_progress" }))).toBe(false);
    expect(mayTakeWorkOrder(TECH, wo("w4", { deleted_at: T0 }))).toBe(false);
  });

  it("a request: a technician (Accept's batch), never a remark, never an old one", () => {
    expect(mayTakeRequest(TECH, request("r1"))).toBe(true);
    expect(mayTakeRequest(actor({ [A]: "manager" }), request("r1"))).toBe(true);
    expect(mayTakeRequest(actor({ [A]: "operator" }), request("r1"))).toBe(false);
    expect(mayTakeRequest(actor({ [A]: "viewer" }), request("r1"))).toBe(false);
    expect(mayTakeRequest(actor({ [B]: "technician" }), request("r1"))).toBe(false);
    expect(mayTakeRequest(null, request("r1"))).toBe(false);
    expect(mayTakeRequest(TECH, remark("m1"))).toBe(false);
    expect(mayTakeRequest(TECH, request("r2", { status: "accepted" }))).toBe(false);
    expect(mayTakeRequest(TECH, request("r3", { deleted_at: T0 }))).toBe(false);
  });
});
