// Contracts §110.2–110.3, §114.1: the purchasing notices. Pure on a hand-built state — who is told
// that a PO waits for approval (the leads of the PO's site by `roleAt`, never the asker), that the
// server drafted one (the same leads, once per PO), that a manager decided it (the person who asked,
// no one else), the ids, and properties over random per-site roles and random request / decision
// histories — and through the runtime: a technician's Submit over the site's threshold tells the
// manager and the admin, a restart tells nobody again, a decision tells the asker once, a restart
// and a restore tell nobody again. The server's own draft through the runtime is in
// purchasing.test.ts (the auto-PO run).

import { type Actor, ROLES, type Role, roleAt } from "@lkup/schema";
import type { AcceptedOp, EditableState, EntityState } from "@lkup/sync";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { actorOf, forOthers, type RuleContext } from "./notify-rules.ts";
import {
  poApprovalDrafts,
  poApprovalNoticeIds,
  poDecisionDrafts,
  poDecisionNoticeIds,
  poDraftedDrafts,
  poDraftedIds,
} from "./purchasing-notices.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const SYSTEM = "00000000000000000000000000";
const A = "01K00000000000000000000SA1";
const B = "01K00000000000000000000SB1";
const PO = "01K0000000000000000000PO01";
const VENDOR = "01K0000000000000000000V001";

function editable(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} };
}

function world(states: EntityState[]): RuleContext {
  return {
    get: (entity, id) => states.find((s) => s.entity === entity && s.entity_id === id),
    scan: (entity) => states.filter((s) => s.entity === entity),
    creatorOf: () => null,
    systemActorId: SYSTEM,
  };
}

/** People with roles per site: `[id, name, { site: role }]`. */
function people(list: Array<[string, string, Record<string, Role>]>): EditableState[] {
  const out: EditableState[] = [];
  let m = 0;
  for (const [id, name, roles] of list) {
    out.push(editable("person", id, { name }));
    for (const [site_id, role] of Object.entries(roles)) {
      out.push(editable("membership", `M${++m}`, { person_id: id, site_id, role }));
    }
  }
  return out;
}

function op(
  entity: string,
  kind: AcceptedOp["kind"],
  actor: string,
  payload: Record<string, unknown>,
  entityId: string,
  opId = "01K00000000000000000000OP1",
): AcceptedOp {
  return {
    op_id: opId,
    hlc: "x",
    node_id: "01K00000000000000000000N01",
    actor_id: actor,
    entity,
    entity_id: entityId,
    kind,
    payload,
    schema_v: 1,
    sig: "",
    epoch_id: "01K00000000000000000000E01",
    server_seq: 1,
    content_hash: "h",
    result: { status: "accepted" },
  };
}

const TOM = "01K00000000000000000000P01";
const MIA = "01K00000000000000000000P02";
const ADA = "01K00000000000000000000P03";
const BO = "01K00000000000000000000P04";

/** Site A: Tom technician, Mia manager (a technician at B), Ada admin; Bo manages B only. */
function plant(po: Record<string, unknown> = {}, rows: EntityState[] = []): RuleContext {
  return world([
    ...rows,
    editable("site", A, { name: "Plant 1" }),
    editable("site", B, { name: "Warehouse" }),
    ...people([
      [TOM, "Tom", { [A]: "technician" }],
      [MIA, "Mia", { [A]: "manager", [B]: "technician" }],
      [ADA, "Ada", { [A]: "admin" }],
      [BO, "Bo", { [B]: "manager" }],
    ]),
    editable("vendor", VENDOR, { site_id: A, name: "Valley Supply" }),
    editable("purchase_order", PO, {
      site_id: A,
      vendor_id: VENDOR,
      number: "PO-7",
      status: "submitted",
      created_at: 1_000,
      ...po,
    }),
  ]);
}

const requested = (actor: string, opId?: string) =>
  op(
    "po_approval",
    "append",
    actor,
    { purchase_order_id: PO, site_id: A, decision: "requested", by: actor, at: 5_000 },
    "01K0000000000000000000AP01",
    opId,
  );

describe("a PO waiting for approval (contracts §110.2)", () => {
  it("tells the managers and admins at the PO's site, never the asker; ids from the op and the person", () => {
    const ctx = plant();
    const drafts = forOthers(requested(TOM), poApprovalDrafts(requested(TOM), ctx), ctx);
    expect(drafts.map((d) => d.person_id).sort()).toEqual([ADA, MIA].sort());
    for (const d of drafts) {
      const ids = poApprovalNoticeIds("01K00000000000000000000OP1", d.person_id, 5_000);
      expect(d).toEqual({
        id: ids.notification,
        op_id: ids.op,
        person_id: d.person_id,
        kind: "po_approval_requested",
        entity: "purchase_order",
        entity_id: PO,
        params: { number: "PO-7", vendor: "Valley Supply", by: "Tom" },
      });
    }
    // a manager who asks is not told; the other lead is
    const byMia = requested(MIA);
    expect(forOthers(byMia, poApprovalDrafts(byMia, ctx), ctx).map((d) => d.person_id)).toEqual([
      ADA,
    ]);
    // the same op again gives the same ids; another request (after a rejection) others
    const again = poApprovalDrafts(requested(TOM), ctx).map((d) => d.id);
    expect(again).toEqual(poApprovalDrafts(requested(TOM), ctx).map((d) => d.id));
    const next = poApprovalDrafts(requested(TOM, "01K00000000000000000000OP2"), ctx);
    expect(next.map((d) => d.id).some((id) => again.includes(id))).toBe(false);
  });

  it("a decision, a deleted PO or a retracting op tell nobody", () => {
    const ctx = plant();
    for (const decision of ["approved", "rejected"]) {
      const decided = op(
        "po_approval",
        "append",
        MIA,
        { purchase_order_id: PO, site_id: A, decision, amount: 50, at: 6_000 },
        "01K0000000000000000000AP02",
      );
      expect(poApprovalDrafts(decided, ctx)).toEqual([]);
    }
    expect(poApprovalDrafts(requested(TOM), plant({ deleted_at: 1 }))).toEqual([]);
    expect(poApprovalDrafts({ ...requested(TOM), kind: "retract" }, ctx)).toEqual([]);
  });

  it("property: the recipients are exactly the live people whose role at the PO's site is manager or admin, minus the asker", () => {
    const roleOrNone = fc.option(fc.constantFrom(...ROLES), { nil: undefined });
    fc.assert(
      fc.property(
        fc.array(fc.tuple(roleOrNone, roleOrNone, fc.boolean()), { minLength: 1, maxLength: 6 }),
        fc.nat(5),
        (spec, askerIndex) => {
          const ids = spec.map((_, i) => `01K00000000000000000000Q${String(i).padStart(2, "0")}`);
          const states: EditableState[] = [
            editable("site", A, { name: "Plant 1" }),
            editable("site", B, { name: "Warehouse" }),
            editable("vendor", VENDOR, { site_id: null, name: "World" }),
            editable("purchase_order", PO, { site_id: A, vendor_id: VENDOR, number: "PO-1" }),
          ];
          let m = 0;
          spec.forEach(([atA, atB, gone], i) => {
            const id = ids[i] as string;
            states.push(editable("person", id, { name: `P${i}`, deleted_at: gone ? 1 : null }));
            for (const [site_id, role] of [
              [A, atA],
              [B, atB],
            ] as const) {
              if (role) {
                states.push(editable("membership", `M${++m}`, { person_id: id, site_id, role }));
              }
            }
          });
          const ctx = world(states);
          const asker = ids[askerIndex % ids.length] as string;
          const ask = requested(asker);
          const told = forOthers(ask, poApprovalDrafts(ask, ctx), ctx)
            .map((d) => d.person_id)
            .sort();
          const oracle = ids
            .filter((id, i) => {
              if (id === asker || spec[i]?.[2]) return false;
              const actor: Actor | null = actorOf(ctx, id);
              const role = actor ? roleAt(actor, A) : null;
              return role === "manager" || role === "admin";
            })
            .sort();
          expect(told).toEqual(oracle);
        },
      ),
      { numRuns: 200 },
    );
  });
});

/** A live `po_approval` row of the store: who wrote it (`by`) and where it sits in the causal order. */
function approvalRow(
  id: string,
  hlc: string,
  decision: string,
  by: string,
  extra: Record<string, unknown> = {},
  retractedBy: string | null = null,
): EntityState {
  return {
    cls: "row",
    entity: "po_approval",
    entity_id: id,
    op_id: `op-${id}`,
    hlc,
    actor_id: by,
    fields: { purchase_order_id: PO, site_id: A, decision, by, at: 1, ...extra },
    retracted_by: retractedBy,
  };
}

const DECISION_OP = "01K00000000000000000000OP9";
const decided = (actor: string, decision: "approved" | "rejected", extra = {}) => ({
  ...op(
    "po_approval",
    "append",
    actor,
    { purchase_order_id: PO, site_id: A, decision, by: actor, at: 9_000, ...extra },
    "01K0000000000000000000AP09",
    DECISION_OP,
  ),
  hlc: "0009",
});

describe("the decision of a PO tells the asker (contracts §114.1)", () => {
  const asked = [approvalRow("AP01", "0005", "requested", TOM)];

  it("an approval tells the person who asked, by name, with the PO's number and vendor", () => {
    const ctx = plant({ status: "approved" }, asked);
    const approve = decided(MIA, "approved", { amount: 50 });
    const drafts = forOthers(approve, poDecisionDrafts(approve, ctx), ctx);
    const ids = poDecisionNoticeIds(DECISION_OP, TOM, 9_000);
    expect(drafts).toEqual([
      {
        id: ids.notification,
        op_id: ids.op,
        person_id: TOM,
        kind: "po_approved",
        entity: "purchase_order",
        entity_id: PO,
        params: { number: "PO-7", vendor: "Valley Supply", by: "Mia" },
      },
    ]);
  });

  it("a rejection says why: the manager's note travels as `reason`", () => {
    const ctx = plant({ status: "draft" }, asked);
    const reject = decided(ADA, "rejected", { note: "Too dear, ask Valley for a better price" });
    const drafts = forOthers(reject, poDecisionDrafts(reject, ctx), ctx);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      person_id: TOM,
      kind: "po_rejected",
      entity: "purchase_order",
      entity_id: PO,
      params: {
        number: "PO-7",
        vendor: "Valley Supply",
        by: "Ada",
        reason: "Too dear, ask Valley for a better price",
      },
    });
  });

  it("the ids derive from the decision's op and the person: the same op gives the same, another op others", () => {
    const ctx = plant({}, asked);
    const first = poDecisionDrafts(decided(MIA, "approved"), ctx);
    expect(first.map((d) => d.id)).toEqual(
      poDecisionDrafts(decided(MIA, "approved"), ctx).map((d) => d.id),
    );
    // the id of a request's notice for the same person is another one
    expect(first[0]?.id).not.toBe(poApprovalNoticeIds(DECISION_OP, TOM, 9_000).notification);
    const other = { ...decided(MIA, "approved"), op_id: "01K00000000000000000000OPA" };
    expect(poDecisionDrafts(other, ctx).map((d) => d.id)).not.toEqual(first.map((d) => d.id));
  });

  it("the asker is the latest request before the decision: a second request after a rejection, by another person, is the one told", () => {
    const history = [
      approvalRow("AP01", "0005", "requested", TOM),
      approvalRow("AP02", "0006", "rejected", MIA, { note: "no" }),
      approvalRow("AP03", "0007", "requested", ADA),
    ];
    const ctx = plant({}, history);
    const approve = decided(MIA, "approved");
    expect(forOthers(approve, poDecisionDrafts(approve, ctx), ctx).map((d) => d.person_id)).toEqual(
      [ADA],
    );
    // a request that came after the decision (another device's clock) is not its asker
    const late = plant({}, [...asked, approvalRow("AP04", "0010", "requested", ADA)]);
    expect(poDecisionDrafts(approve, late).map((d) => d.person_id)).toEqual([TOM]);
    // a retracted request is no request
    const retracted = plant({}, [approvalRow("AP01", "0005", "requested", TOM, {}, "AP99")]);
    expect(poDecisionDrafts(approve, retracted)).toEqual([]);
  });

  it("tells nobody: the decider who asked, a decision with no request, a request, a deleted PO, a retract, a gone asker", () => {
    const ctx = plant({}, asked);
    const approve = decided(MIA, "approved");
    // a manager approves what they asked themselves
    const selfAsked = plant({}, [approvalRow("AP01", "0005", "requested", MIA)]);
    expect(forOthers(approve, poDecisionDrafts(approve, selfAsked), selfAsked)).toEqual([]);
    // approved straight from the draft: nobody asked
    expect(poDecisionDrafts(approve, plant({}, []))).toEqual([]);
    // a request is not a decision; a deleted PO and a retracting op tell nobody
    expect(poDecisionDrafts(requested(TOM), ctx)).toEqual([]);
    expect(poDecisionDrafts(approve, plant({ deleted_at: 1 }, asked))).toEqual([]);
    expect(poDecisionDrafts({ ...approve, kind: "retract" }, ctx)).toEqual([]);
    // the asker has left (their person row is soft-deleted)
    const left = plant({}, asked);
    const tom = left.get("person", TOM);
    if (tom?.cls !== "editable") throw new Error("no Tom");
    tom.fields.deleted_at = 1;
    expect(forOthers(approve, poDecisionDrafts(approve, left), left)).toEqual([]);
  });

  it("property: over any history of requests and decisions the told person is the `by` of the latest live request before the decision, unless they decided", () => {
    const step = fc.record({
      decision: fc.constantFrom("requested", "requested", "approved", "rejected"),
      by: fc.constantFrom(TOM, MIA, ADA, BO),
      retracted: fc.boolean(),
    });
    fc.assert(
      fc.property(
        fc.array(step, { minLength: 0, maxLength: 8 }),
        fc.constantFrom(MIA, ADA),
        (steps, decider) => {
          const rows = steps.map((s, i) =>
            approvalRow(
              `AP${i}`,
              String(i + 1).padStart(4, "0"),
              s.decision,
              s.by,
              {},
              s.retracted ? "R" : null,
            ),
          );
          const ctx = plant({}, rows);
          const approve = { ...decided(decider, "approved"), hlc: "9999" };
          const told = forOthers(approve, poDecisionDrafts(approve, ctx), ctx).map(
            (d) => d.person_id,
          );
          let asker: string | null = null;
          for (const s of steps) {
            if (s.decision === "requested" && !s.retracted) asker = s.by;
          }
          const oracle = asker !== null && asker !== decider ? [asker] : [];
          expect(told).toEqual(oracle);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("a PO drafted by the server (contracts §110.3)", () => {
  it("an auto create tells the site's leads once per PO; a manual PO tells nobody", () => {
    const ctx = plant({ status: "draft", auto: true });
    const create = op("purchase_order", "create", SYSTEM, { site_id: A, auto: true }, PO);
    const drafts = forOthers(create, poDraftedDrafts(create, ctx), ctx);
    expect(drafts.map((d) => d.person_id).sort()).toEqual([ADA, MIA].sort());
    for (const d of drafts) {
      const ids = poDraftedIds(PO, d.person_id, 1_000);
      expect(d).toMatchObject({
        id: ids.notification,
        op_id: ids.op,
        kind: "po_drafted",
        entity: "purchase_order",
        entity_id: PO,
        params: { number: "PO-7", vendor: "Valley Supply" },
      });
    }
    // a manual PO; an update of the server's draft; a line added to it
    const manual = plant({ status: "draft" });
    const made = op("purchase_order", "create", MIA, { site_id: A }, PO);
    expect(poDraftedDrafts(made, manual)).toEqual([]);
    expect(poDraftedDrafts({ ...create, kind: "update" }, ctx)).toEqual([]);
  });
});

// ----- through the runtime -----

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.purchasing.idle();
    await s.runtime.notifier.idle();
    s.destroy();
  }
});

function scan(s: TestServer, entity: string) {
  return [...s.runtime.authority.store.scan(entity)];
}

function notices(s: TestServer, kind: string) {
  return scan(s, "notification")
    .filter((n) => n.cls === "editable" && n.fields.kind === kind)
    .map((n) => ({
      person: n.fields.person_id as string,
      entity_id: n.fields.entity_id,
      params: n.fields.params,
    }))
    .sort((a, b) => (a.person < b.person ? -1 : 1));
}

async function push(s: TestServer, who: TestClient): Promise<void> {
  const out = await who.sync();
  expect(out.push?.rejected).toEqual([]);
  await s.runtime.purchasing.idle();
  await s.runtime.notifier.idle();
}

describe("through the runtime (contracts §110.2)", () => {
  it("a technician's Submit over the threshold tells the manager and the admin, a restart nobody again; the decision tells Tom, who asked, and no one else", async () => {
    const s = await createTestServer();
    servers.push(s);
    const admin = await pairClient(s, FIRST_INVITE);
    const mia = await inviteFor(admin, "Mia Manager", "manager");
    const tomInvite = await inviteFor(admin, "Tom Tech", "technician");
    const tom = await pairClient(s, tomInvite.code);
    const site = mainSiteId(s);
    await s.runtime.storerooms.settled();
    const room = scan(s, "storeroom").find(
      (r) => r.cls === "editable" && r.fields.site_id === site && r.fields.deleted_at == null,
    )?.entity_id;
    if (!room) throw new Error("no storeroom");
    const org = scan(s, "org")[0];
    if (org?.cls !== "editable") throw new Error("no org");
    await admin.node.localWrite({
      entity: "org",
      entity_id: org.entity_id,
      kind: "update",
      payload: {
        settings: {
          ...((org.fields.settings ?? {}) as object),
          purchasing: { [site]: { approval_over: 10 } },
        },
      },
    });
    const vendor = await admin.node.localWrite({
      entity: "vendor",
      kind: "create",
      payload: { site_id: site, name: "Valley Supply" },
    });
    const part = await admin.node.localWrite({
      entity: "part",
      kind: "create",
      payload: { site_id: site, name: "Belt", code: "B-1", unit: "pc", unit_cost: 2.5 },
    });
    await push(s, admin);
    await tom.sync();
    const snapshot = s.runtime.snapshot();

    // Tom drafts a PO of 40 × 2.50 and submits it: over 10, it waits for approval.
    const po = await tom.node.localWrite({
      entity: "purchase_order",
      kind: "create",
      payload: { site_id: site, vendor_id: vendor.entity_id },
    });
    await tom.node.localWrite({
      entity: "purchase_order_line",
      kind: "create",
      payload: {
        site_id: site,
        purchase_order_id: po.entity_id,
        part_id: part.entity_id,
        storeroom_id: room,
        qty: 40,
        unit_price: 2.5,
      },
    });
    await push(s, tom);
    await tom.node.localWrite({
      entity: "po_approval",
      kind: "append",
      payload: { purchase_order_id: po.entity_id, site_id: site, decision: "requested" },
    });
    await tom.node.localWrite({
      entity: "purchase_order",
      entity_id: po.entity_id,
      kind: "update",
      payload: { status: "submitted" },
    });
    await push(s, tom);
    const number = s.runtime.authority.store.get("purchase_order", po.entity_id)?.fields.number;
    expect(String(number)).toMatch(/^PO-\d+$/);
    const told = notices(s, "po_approval_requested");
    expect(told.map((n) => n.person).sort()).toEqual([admin.person_id, mia.person_id].sort());
    for (const n of told) {
      expect(n.entity_id).toBe(po.entity_id);
      expect(n.params).toEqual({ number, vendor: "Valley Supply", by: "Tom Tech" });
    }
    // nobody is told that the server drafted it (it did not)
    expect(notices(s, "po_drafted")).toEqual([]);

    // a restart tells nobody again
    const seq = s.runtime.authority.seq_high;
    const reopened = await s.reopen();
    servers.push(reopened);
    await reopened.runtime.notifier.idle();
    expect(reopened.runtime.authority.seq_high).toBe(seq);

    // contracts §114.1: the admin rejects it with a reason: Tom, who asked, is told, nobody else
    admin.server = reopened;
    tom.server = reopened;
    await admin.sync();
    const adminName = scan(reopened, "person").find((p) => p.entity_id === admin.person_id)?.fields
      .name;
    await admin.node.localWrite({
      entity: "po_approval",
      kind: "append",
      payload: {
        purchase_order_id: po.entity_id,
        site_id: site,
        decision: "rejected",
        note: "Ask Valley for a better price",
      },
    });
    await admin.node.localWrite({
      entity: "purchase_order",
      entity_id: po.entity_id,
      kind: "update",
      payload: { status: "draft" },
    });
    await push(reopened, admin);
    expect(notices(reopened, "po_rejected")).toEqual([
      {
        person: tom.person_id,
        entity_id: po.entity_id,
        params: {
          number,
          vendor: "Valley Supply",
          by: adminName,
          reason: "Ask Valley for a better price",
        },
      },
    ]);
    expect(notices(reopened, "po_approved")).toEqual([]);

    // Tom asks again; the admin approves: a new waiting notice for each lead, and Tom hears once
    await tom.sync();
    await tom.node.localWrite({
      entity: "po_approval",
      kind: "append",
      payload: { purchase_order_id: po.entity_id, site_id: site, decision: "requested" },
    });
    await tom.node.localWrite({
      entity: "purchase_order",
      entity_id: po.entity_id,
      kind: "update",
      payload: { status: "submitted" },
    });
    await push(reopened, tom);
    await admin.sync();
    await admin.node.localWrite({
      entity: "po_approval",
      kind: "append",
      payload: {
        purchase_order_id: po.entity_id,
        site_id: site,
        decision: "approved",
        amount: 100,
      },
    });
    await admin.node.localWrite({
      entity: "purchase_order",
      entity_id: po.entity_id,
      kind: "update",
      payload: { status: "approved" },
    });
    await push(reopened, admin);
    expect(notices(reopened, "po_approval_requested")).toHaveLength(4);
    expect(notices(reopened, "po_approved")).toEqual([
      {
        person: tom.person_id,
        entity_id: po.entity_id,
        params: { number, vendor: "Valley Supply", by: adminName },
      },
    ]);
    expect(notices(reopened, "po_rejected")).toHaveLength(1);
    // contracts §1: a restore re-commits the journal through recovery, silently
    const count = scan(reopened, "notification").length;
    reopened.runtime.journal.exportNow();
    const restored = await reopened.runtime.restore({ file: snapshot.file, journal: true });
    expect("epoch" in restored).toBe(true);
    await reopened.runtime.notifier.idle();
    expect(scan(reopened, "notification").length).toBe(count);
    expect(notices(reopened, "po_approved")).toHaveLength(1);
    expect(notices(reopened, "po_rejected")).toHaveLength(1);
    expect(
      reopened.runtime.authority.store.get("purchase_order", po.entity_id)?.fields.status,
    ).toBe("approved");
  });
});
