// Purchase orders through the authority (contracts §103): the PO's own rules (a draft at its
// create, the edges, the site fixed, the vendor in reach and fixed after the draft, lines before a
// submit), its lines (site, part, storeroom, one per part and storeroom, only in a draft), the
// approval per site as §78 (`po_approval_required`, who may decide), receiving from a line
// (`po_receipt_mismatch`, `po_not_receivable`, `po_over_receipt` and the confirmed flag), no
// cancel after a receipt; the matrix for technicians; the numbering `PO-{n}`. Two model-based
// properties (fast-check): a move into `approved` is accepted iff the oracle says no approval is
// needed; random receipts (partial, over with and without the flag, retracts) keep every line's
// received figure equal to Σ of the movements naming it, and the stock of each part and storeroom
// equal to Σ of all its movements — receiving from a PO is ordinary stock. A scanned empty box's
// Reorder (contracts §145): the quiet rule for a create refused `already_exists`, two phones writing
// the same derived day PO and line offline (one PO, one line, the later phone's items born
// discarded, no Needs attention), and a property over 2–4 phones, one or two parts of a vendor and
// every push order.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ClientNode, LocalWrite } from "../client.ts";
import { derivedUlid } from "../derived.ts";
import type { Op } from "../op.ts";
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
  type Stand,
  syncOnce,
  type TestNode,
} from "../testkit.ts";
import {
  PO_APPROVAL_REQUIRED,
  PO_APPROVAL_SITE_MISMATCH,
  PO_APPROVAL_TOO_LATE,
  PO_CANCEL_RECEIVED,
  PO_CREATE_DRAFT,
  PO_LINE_DUPLICATE,
  PO_LINE_SITE,
  PO_NO_LINES,
  PO_NOT_DRAFT,
  PO_NOT_RECEIVABLE,
  PO_OVER_RECEIPT,
  PO_RECEIPT_MISMATCH,
  PO_SITE_FIXED,
  PO_TRANSITION,
  PO_VENDOR_SCOPE,
  poReceivedOf,
  quietDerivedCreateRefusal,
} from "./purchasing.ts";

interface World {
  stand: Stand;
  /** A manager of both sites. */
  manager: TestNode;
  /** A technician of site 1. */
  tech: TestNode;
  /** The storeroom of each site (the server's) and a second one of site 1. */
  room1: string;
  room1b: string;
  room2: string;
  /** Vendors: of site 1, of site 2, org-wide. */
  v1: string;
  v2: string;
  vOrg: string;
  /** Parts: of site 1, of site 2, org-wide. */
  p1: string;
  p2: string;
  pOrg: string;
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed, systemWrites: true });
  const node = (name: string, role: "manager" | "technician", sites: string[], n: number) =>
    createTestNode({
      seed: seed + n,
      actor: actor(`${name}${seed}`, role, sites),
      clock: stand.clock,
    });
  const manager = await node("pomanager", "manager", [SITE_1, SITE_2], 10);
  const tech = await node("potech", "technician", [SITE_1], 20);
  for (const n of [manager, tech]) await enrol(stand, n);
  const { system } = stand;
  const room1 = system.newId();
  const room2 = system.newId();
  await pushAccepted(stand.authority, system, [
    await system.op("storeroom", room1, "create", { site_id: SITE_1, name: "Main", code: "MAIN" }),
    await system.op("storeroom", room2, "create", { site_id: SITE_2, name: "Main", code: "MAIN" }),
  ]);
  stand.clock.advance(1000);
  const ids = {
    room1b: belowId(room1),
    v1: manager.newId(),
    v2: manager.newId(),
    vOrg: manager.newId(),
    p1: manager.newId(),
    p2: manager.newId(),
    pOrg: manager.newId(),
  };
  await pushAccepted(stand.authority, manager, [
    await manager.op("storeroom", ids.room1b, "create", {
      site_id: SITE_1,
      name: "Crib",
      code: "CRIB",
    }),
    await manager.op("vendor", ids.v1, "create", { site_id: SITE_1, name: "One" }),
    await manager.op("vendor", ids.v2, "create", { site_id: SITE_2, name: "Two" }),
    await manager.op("vendor", ids.vOrg, "create", { site_id: null, name: "Everywhere" }),
    await manager.op("part", ids.p1, "create", { site_id: SITE_1, name: "Belt", code: "B-1" }),
    await manager.op("part", ids.p2, "create", { site_id: SITE_2, name: "Seal", code: "S-2" }),
    await manager.op("part", ids.pOrg, "create", { site_id: null, name: "Bearing", code: "O-1" }),
  ]);
  return { stand, manager, tech, room1, room2, ...ids };
}

/** A storeroom id one millisecond below `id` (§100.1), so the server's stays the default. */
function belowId(id: string): string {
  const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let time = 0;
  for (let i = 0; i < 10; i++) time = time * 32 + CROCKFORD.indexOf(id.charAt(i));
  time -= 1;
  let head = "";
  for (let i = 0; i < 10; i++) {
    head = CROCKFORD.charAt(time % 32) + head;
    time = Math.floor(time / 32);
  }
  return `${head}${"7".repeat(16)}`;
}

async function pushOps(w: World, node: TestNode, ops: Op[]) {
  w.stand.clock.advance(1000);
  const res = await w.stand.authority.push(ops, { node_id: node.node_id });
  return {
    accepted: res.accepted,
    all: res.accepted.length === ops.length,
    reason: res.rejected[0]?.reason ?? null,
    receipts: res.receipts,
  };
}

async function one(
  w: World,
  node: TestNode,
  entity: string,
  id: string,
  kind: Op["kind"],
  payload: Record<string, unknown>,
) {
  return pushOps(w, node, [await node.op(entity, id, kind, payload)]);
}

async function newPo(w: World, node: TestNode, extra: Record<string, unknown> = {}) {
  const id = node.newId();
  const r = await one(w, node, "purchase_order", id, "create", {
    site_id: SITE_1,
    vendor_id: w.v1,
    ...extra,
  });
  return { id, ...r };
}

async function newLine(w: World, node: TestNode, po: string, extra: Record<string, unknown> = {}) {
  const id = node.newId();
  const r = await one(w, node, "purchase_order_line", id, "create", {
    site_id: SITE_1,
    purchase_order_id: po,
    part_id: w.p1,
    storeroom_id: w.room1,
    qty: 10,
    unit_price: 12.5,
    ...extra,
  });
  return { id, ...r };
}

const status = (w: World, node: TestNode, po: string, to: string, extra = {}) =>
  one(w, node, "purchase_order", po, "update", { status: to, ...extra });

async function setPurchasing(w: World, settings: Record<string, unknown>) {
  await pushAccepted(w.stand.authority, w.stand.system, [
    await w.stand.system.op("org", ORG_ID, "update", { settings: { purchasing: settings } }),
  ]);
}

function receipt(
  node: TestNode,
  w: World,
  line: string,
  qty: number,
  extra: Record<string, unknown> = {},
) {
  return node.op("inventory_movement", node.newId(), "append", {
    site_id: SITE_1,
    part_id: w.p1,
    storeroom_id: w.room1,
    delta: qty,
    reason: "receipt",
    unit_cost_at: 12.5,
    po_line_id: line,
    ...extra,
  });
}

describe("purchase orders (contracts §103.1–103.3)", () => {
  it("a create is a draft numbered PO-1, PO-2; the vendor in reach; the site fixed", async () => {
    const w = await world(10301);
    const a = await newPo(w, w.manager);
    expect(a.all).toBe(true);
    expect(a.receipts[0]?.result.assigned?.number).toBe("PO-1");
    const b = await newPo(w, w.manager, { vendor_id: w.vOrg });
    expect(b.receipts[0]?.result.assigned?.number).toBe("PO-2");
    expect((await newPo(w, w.manager, { status: "approved" })).reason).toBe(PO_CREATE_DRAFT);
    expect((await newPo(w, w.manager, { vendor_id: w.v2 })).reason).toBe(PO_VENDOR_SCOPE);
    expect(
      (await one(w, w.manager, "purchase_order", a.id, "update", { site_id: SITE_2 })).reason,
    ).toBe(PO_SITE_FIXED);
    // a vendor deleted meanwhile: not on a new PO
    expect((await one(w, w.manager, "vendor", w.vOrg, "delete", { deleted_at: 1 })).all).toBe(true);
    expect((await newPo(w, w.manager, { vendor_id: w.vOrg })).reason).toBe(
      "parent_deleted: vendor",
    );
  });

  it("lines: on the PO's site, one per part and storeroom, only in a draft; the edges", async () => {
    const w = await world(10302);
    const po = (await newPo(w, w.manager)).id;
    // submitting without a line
    expect((await status(w, w.manager, po, "submitted")).reason).toBe(PO_NO_LINES);
    expect((await newLine(w, w.manager, po)).all).toBe(true);
    expect((await newLine(w, w.manager, po)).reason).toBe(PO_LINE_DUPLICATE);
    expect((await newLine(w, w.manager, po, { storeroom_id: w.room1b })).all).toBe(true);
    expect((await newLine(w, w.manager, po, { part_id: w.p2 })).reason).toBe(PO_LINE_SITE);
    expect(
      (await newLine(w, w.manager, po, { part_id: w.pOrg, storeroom_id: w.room2 })).reason,
    ).toBe(PO_LINE_SITE);
    expect((await newLine(w, w.manager, po, { part_id: w.pOrg, site_id: SITE_2 })).reason).toBe(
      PO_LINE_SITE,
    );
    const org = await newLine(w, w.manager, po, { part_id: w.pOrg });
    expect(org.all).toBe(true);
    // the edges
    expect((await status(w, w.manager, po, "sent")).reason).toBe(PO_TRANSITION);
    expect((await status(w, w.manager, po, "submitted")).all).toBe(true);
    // past the draft: lines and the vendor are still
    expect(
      (await newLine(w, w.manager, po, { part_id: w.pOrg, storeroom_id: w.room1b })).reason,
    ).toBe(PO_NOT_DRAFT);
    expect(
      (await one(w, w.manager, "purchase_order_line", org.id, "update", { qty: 3 })).reason,
    ).toBe(PO_NOT_DRAFT);
    expect(
      (await one(w, w.manager, "purchase_order_line", org.id, "delete", { deleted_at: 1 })).reason,
    ).toBe(PO_NOT_DRAFT);
    expect(
      (await one(w, w.manager, "purchase_order", po, "update", { vendor_id: w.vOrg })).reason,
    ).toBe(PO_NOT_DRAFT);
    expect(
      (await one(w, w.manager, "purchase_order", po, "delete", { deleted_at: 1 })).reason,
    ).toBe(PO_NOT_DRAFT);
    // a note still changes; back to draft and the line changes again
    expect(
      (await one(w, w.manager, "purchase_order", po, "update", { note: "Call first" })).all,
    ).toBe(true);
    expect((await status(w, w.manager, po, "draft")).all).toBe(true);
    expect((await one(w, w.manager, "purchase_order_line", org.id, "update", { qty: 3 })).all).toBe(
      true,
    );
    expect((await status(w, w.manager, po, "approved")).all).toBe(true);
    expect((await status(w, w.manager, po, "sent", { sent_at: 5 })).all).toBe(true);
    expect((await status(w, w.manager, po, "draft")).reason).toBe(PO_TRANSITION);
    expect((await status(w, w.manager, po, "cancelled")).all).toBe(true);
    expect((await status(w, w.manager, po, "draft")).reason).toBe(PO_TRANSITION);
  });

  it("a technician drafts and submits; never sends, the invoice, an approved PO or auto", async () => {
    const w = await world(10303);
    const po = await newPo(w, w.tech);
    expect(po.all).toBe(true);
    expect((await newPo(w, w.tech, { auto: true })).reason).toBe(
      "only the server drafts a purchase order by itself",
    );
    expect((await newPo(w, w.manager, { auto: true })).reason).toBe(
      "only the server drafts a purchase order by itself",
    );
    expect((await newPo(w, w.tech, { invoice_no: "INV-1" })).reason).toBe(
      "technician may not write invoice_no",
    );
    expect((await newLine(w, w.tech, po.id)).all).toBe(true);
    expect(
      (await one(w, w.tech, "purchase_order", po.id, "update", { invoice_no: "INV-1" })).reason,
    ).toBe("technician may not write invoice_no");
    expect((await status(w, w.tech, po.id, "submitted")).all).toBe(true);
    // approvals off: the technician's PO goes to approved (nobody approves what needs none)
    expect((await status(w, w.tech, po.id, "approved")).all).toBe(true);
    expect((await status(w, w.tech, po.id, "sent")).reason).toBe(
      "technician may not change a purchase order once it is approved",
    );
    expect((await status(w, w.manager, po.id, "sent")).all).toBe(true);
    expect(
      (
        await one(w, w.manager, "purchase_order", po.id, "update", {
          invoice_no: "INV-1",
          invoice_amount: 125,
        })
      ).all,
    ).toBe(true);
  });
});

describe("approval per site (contracts §103.4)", () => {
  it("over the threshold Submit asks, a manager approves or rejects, a technician never decides", async () => {
    const w = await world(10304);
    await setPurchasing(w, { [SITE_1]: { approval_over: 100 } });
    const po = (await newPo(w, w.tech)).id;
    await newLine(w, w.tech, po, { qty: 10, unit_price: 12.5 }); // 125.00
    expect((await status(w, w.tech, po, "approved")).reason).toBe(PO_APPROVAL_REQUIRED);
    const fact = (node: TestNode, decision: string, extra: Record<string, unknown> = {}) =>
      node.op("po_approval", node.newId(), "append", {
        purchase_order_id: po,
        site_id: SITE_1,
        decision,
        ...extra,
      });
    // Submit = request + status in one push
    const submit = await pushOps(w, w.tech, [
      await fact(w.tech, "requested"),
      await w.tech.op("purchase_order", po, "update", { status: "submitted" }),
    ]);
    expect(submit.all).toBe(true);
    expect(
      (await pushOps(w, w.tech, [await fact(w.tech, "approved", { amount: 125 })])).reason,
    ).toBe("po_approval_not_allowed");
    expect(
      (
        await pushOps(w, w.manager, [
          await fact(w.manager, "approved", { amount: 125 }),
          await w.manager.op("purchase_order", po, "update", { status: "approved" }),
        ])
      ).all,
    ).toBe(true);
    // too late now; and an approval names the PO's site
    expect(
      (await pushOps(w, w.manager, [await fact(w.manager, "rejected", { note: "No" })])).reason,
    ).toBe(PO_APPROVAL_TOO_LATE);
    // back to draft, a dearer line: the old approval no longer covers it
    expect((await status(w, w.manager, po, "draft")).all).toBe(true);
    await newLine(w, w.manager, po, { storeroom_id: w.room1b, qty: 1, unit_price: 10 });
    expect((await status(w, w.manager, po, "approved")).reason).toBe(PO_APPROVAL_REQUIRED);
    const bad = await pushOps(w, w.manager, [
      await w.manager.op("po_approval", w.manager.newId(), "append", {
        purchase_order_id: po,
        site_id: SITE_2,
        decision: "requested",
      }),
    ]);
    expect(bad.reason).toBe(PO_APPROVAL_SITE_MISMATCH);
    // a rejection sends it back to the draft
    expect((await status(w, w.manager, po, "submitted")).all).toBe(true);
    const reject = await pushOps(w, w.manager, [
      await fact(w.manager, "rejected", { note: "Too dear" }),
      await w.manager.op("purchase_order", po, "update", { status: "draft" }),
    ]);
    expect(reject.all).toBe(true);
    // a line without a price needs an approval whatever the total; another site has none
    const cheap = (await newPo(w, w.manager)).id;
    await newLine(w, w.manager, cheap, { qty: 1, unit_price: null });
    expect((await status(w, w.manager, cheap, "approved")).reason).toBe(PO_APPROVAL_REQUIRED);
    const other = await newPo(w, w.manager, { site_id: SITE_2, vendor_id: w.v2 });
    await newLine(w, w.manager, other.id, {
      site_id: SITE_2,
      part_id: w.p2,
      storeroom_id: w.room2,
      qty: 100,
      unit_price: 99,
    });
    expect((await status(w, w.manager, other.id, "approved")).all).toBe(true);
  });
});

describe("receiving from a PO (contracts §103.6)", () => {
  it("into the line's storeroom, only once sent or approved, never over without the flag", async () => {
    const w = await world(10305);
    const po = (await newPo(w, w.manager)).id;
    const line = (await newLine(w, w.manager, po, { qty: 10 })).id;
    expect((await pushOps(w, w.manager, [await receipt(w.manager, w, line, 4)])).reason).toBe(
      PO_NOT_RECEIVABLE,
    );
    await status(w, w.manager, po, "approved");
    await status(w, w.manager, po, "sent");
    expect(
      (
        await pushOps(w, w.manager, [
          await receipt(w.manager, w, line, 4, { storeroom_id: w.room1b }),
        ])
      ).reason,
    ).toBe(PO_RECEIPT_MISMATCH);
    expect(
      (await pushOps(w, w.manager, [await receipt(w.manager, w, line, 4, { part_id: w.pOrg })]))
        .reason,
    ).toBe(PO_RECEIPT_MISMATCH);
    // a technician never receives (§36)
    expect((await pushOps(w, w.tech, [await receipt(w.tech, w, line, 1)])).reason).toContain(
      "technician may append only",
    );
    // a PO line only on a receipt (Zod)
    expect(
      (
        await pushOps(w, w.manager, [
          await receipt(w.manager, w, line, 1, { reason: "adjustment" }),
        ])
      ).reason,
    ).toContain("po_line_id");
    // part, then the status, in one push
    const part = await pushOps(w, w.manager, [
      await receipt(w.manager, w, line, 4),
      await w.manager.op("purchase_order", po, "update", { status: "partly_received" }),
    ]);
    expect(part.all).toBe(true);
    expect(poReceivedOf((e) => w.stand.authority.store.scan(e)).get(line)).toBe(4);
    // cancel is refused once something arrived
    expect((await status(w, w.manager, po, "cancelled")).reason).toBe(PO_TRANSITION);
    expect((await pushOps(w, w.manager, [await receipt(w.manager, w, line, 7)])).reason).toBe(
      PO_OVER_RECEIPT,
    );
    expect(
      (await pushOps(w, w.manager, [await receipt(w.manager, w, line, 7, { over_receipt: true })]))
        .all,
    ).toBe(true);
    expect(poReceivedOf((e) => w.stand.authority.store.scan(e)).get(line)).toBe(11);
  });

  it("an approved PO with a receipt cannot be cancelled", async () => {
    const w = await world(10306);
    const po = (await newPo(w, w.manager)).id;
    const line = (await newLine(w, w.manager, po, { qty: 10 })).id;
    await status(w, w.manager, po, "approved");
    expect((await pushOps(w, w.manager, [await receipt(w.manager, w, line, 2)])).all).toBe(true);
    expect((await status(w, w.manager, po, "cancelled")).reason).toBe(PO_CANCEL_RECEIVED);
    // a retracted receipt frees it
    const row = [...w.stand.authority.store.scan("inventory_movement")].find(
      (m) => m.cls === "row" && m.fields.po_line_id === line,
    );
    if (row?.cls !== "row") throw new Error("no receipt");
    const undo = await w.manager.op("inventory_movement", w.manager.newId(), "retract", {
      ...row.fields,
      retracts: row.entity_id,
    });
    expect((await pushOps(w, w.manager, [undo])).all).toBe(true);
    expect((await status(w, w.manager, po, "cancelled")).all).toBe(true);
  });
});

describe("properties (contracts §103.4, §103.6)", () => {
  type Act =
    | { kind: "price"; price: number | null }
    | { kind: "threshold"; value: number | null }
    | { kind: "techApprove" }
    | { kind: "submit" }
    | { kind: "approve"; amount: number }
    | { kind: "reject" }
    | { kind: "toDraft" };

  const arbPrice = fc.option(
    fc.integer({ min: 0, max: 40_000 }).map((c) => c / 100),
    { nil: null },
  );
  const arbAct: fc.Arbitrary<Act> = fc.oneof(
    fc.record({ kind: fc.constant<"price">("price"), price: arbPrice }),
    fc.record({
      kind: fc.constant<"threshold">("threshold"),
      value: fc.option(
        fc.integer({ min: 0, max: 30_000 }).map((c) => c / 100),
        { nil: null },
      ),
    }),
    fc.record({ kind: fc.constant<"techApprove">("techApprove") }),
    fc.record({ kind: fc.constant<"submit">("submit") }),
    fc.record({
      kind: fc.constant<"approve">("approve"),
      amount: fc.integer({ min: 0, max: 40_000 }).map((c) => c / 100),
    }),
    fc.record({ kind: fc.constant<"reject">("reject") }),
    fc.record({ kind: fc.constant<"toDraft">("toDraft") }),
  );

  it("a move into approved is accepted iff the oracle says no approval is needed", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(arbAct, { minLength: 1, maxLength: 14 }), async (acts) => {
        const w = await world(10310);
        const po = (await newPo(w, w.tech)).id;
        const line = (await newLine(w, w.tech, po, { qty: 1, unit_price: 50 })).id;
        const m = {
          status: "draft",
          price: 50 as number | null,
          threshold: null as number | null,
          last: null as { decision: string; amount: number | null } | null,
        };
        const needs = () => {
          if (m.threshold === null) return false;
          const covered =
            m.last?.decision === "approved" &&
            m.last.amount !== null &&
            m.last.amount >= (m.price ?? 0);
          if (m.price === null) return !covered;
          return m.price > m.threshold && !covered;
        };
        const canDecide = () => m.status === "draft" || m.status === "submitted";
        for (const a of acts) {
          if (a.kind === "threshold") {
            await setPurchasing(
              w,
              a.value === null ? {} : { [SITE_1]: { approval_over: a.value } },
            );
            m.threshold = a.value;
          } else if (a.kind === "price") {
            const r = await one(w, w.tech, "purchase_order_line", line, "update", {
              unit_price: a.price,
            });
            expect(r.all).toBe(m.status === "draft");
            if (r.all) m.price = a.price;
          } else if (a.kind === "techApprove") {
            const r = await status(w, w.tech, po, "approved");
            const ok = (m.status === "draft" || m.status === "submitted") && !needs();
            expect(r.all).toBe(ok);
            if (ok) m.status = "approved";
          } else if (a.kind === "submit") {
            const r = await status(w, w.tech, po, "submitted");
            const ok = m.status === "draft" || m.status === "submitted";
            expect(r.all).toBe(ok);
            if (ok) m.status = "submitted";
          } else if (a.kind === "approve") {
            const r = await pushOps(w, w.manager, [
              await w.manager.op("po_approval", w.manager.newId(), "append", {
                purchase_order_id: po,
                site_id: SITE_1,
                decision: "approved",
                amount: a.amount,
              }),
              await w.manager.op("purchase_order", po, "update", { status: "approved" }),
            ]);
            if (canDecide()) {
              m.last = { decision: "approved", amount: a.amount };
              const ok = !needs();
              expect(r.accepted.length).toBe(ok ? 2 : 1);
              if (ok) m.status = "approved";
            } else {
              expect(r.accepted.length).toBe(m.status === "approved" ? 1 : 0);
            }
          } else if (a.kind === "reject") {
            const r = await pushOps(w, w.manager, [
              await w.manager.op("po_approval", w.manager.newId(), "append", {
                purchase_order_id: po,
                site_id: SITE_1,
                decision: "rejected",
                note: "No",
              }),
              await w.manager.op("purchase_order", po, "update", { status: "draft" }),
            ]);
            if (canDecide()) {
              m.last = { decision: "rejected", amount: null };
              expect(r.all).toBe(true);
              m.status = "draft";
            } else {
              // the fact is too late; the status move alone (approved → draft) is an edge
              expect(r.reason).toBe(PO_APPROVAL_TOO_LATE);
              if (r.accepted.length === 1) m.status = "draft";
            }
          } else {
            const r = await status(w, w.manager, po, "draft");
            const ok = ["draft", "submitted", "approved"].includes(m.status);
            expect(r.all).toBe(ok);
            if (ok) m.status = "draft";
          }
        }
      }),
      { numRuns: 25 },
    );
  });

  type Rcv =
    | { kind: "receive"; line: number; qty: number; flag: boolean }
    | { kind: "retract"; pick: number };
  const arbRcv: fc.Arbitrary<Rcv> = fc.oneof(
    fc.record({
      kind: fc.constant<"receive">("receive"),
      line: fc.nat({ max: 1 }),
      qty: fc.integer({ min: 1, max: 8 }),
      flag: fc.boolean(),
    }),
    fc.record({ kind: fc.constant<"retract">("retract"), pick: fc.nat() }),
  );

  it("received figures equal the movements naming each line; stock is Σ of every movement", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(arbRcv, { minLength: 1, maxLength: 16 }), async (acts) => {
        const w = await world(10311);
        const po = (await newPo(w, w.manager)).id;
        const lines = [
          (await newLine(w, w.manager, po, { qty: 10 })).id,
          (await newLine(w, w.manager, po, { qty: 5, storeroom_id: w.room1b })).id,
        ];
        const rooms = [w.room1, w.room1b];
        const ordered = [10, 5];
        await status(w, w.manager, po, "approved");
        await status(w, w.manager, po, "sent");
        // an ordinary receipt and an issue beside the PO
        await pushAccepted(w.stand.authority, w.manager, [
          await w.manager.op("inventory_movement", w.manager.newId(), "append", {
            site_id: SITE_1,
            part_id: w.p1,
            storeroom_id: w.room1,
            delta: 3,
            reason: "receipt",
          }),
        ]);
        const model = [0, 0];
        for (const a of acts) {
          if (a.kind === "receive") {
            const i = a.line;
            const r = await pushOps(w, w.manager, [
              await receipt(w.manager, w, lines[i] as string, a.qty, {
                storeroom_id: rooms[i],
                ...(a.flag ? { over_receipt: true } : {}),
              }),
            ]);
            const over = (model[i] as number) + a.qty > (ordered[i] as number);
            expect(r.all).toBe(a.flag || !over);
            if (r.all) model[i] = (model[i] as number) + a.qty;
          } else {
            const live = [...w.stand.authority.store.scan("inventory_movement")].filter(
              (m) =>
                m.cls === "row" &&
                m.retracted_by === null &&
                m.fields.retracts == null &&
                typeof m.fields.po_line_id === "string",
            );
            const target = live[a.pick % Math.max(live.length, 1)];
            if (target?.cls !== "row") continue;
            const r = await pushOps(w, w.manager, [
              await w.manager.op("inventory_movement", w.manager.newId(), "retract", {
                ...target.fields,
                retracts: target.entity_id,
              }),
            ]);
            expect(r.all).toBe(true);
            const i = lines.indexOf(String(target.fields.po_line_id));
            model[i] = (model[i] as number) - Number(target.fields.delta);
          }
          const received = poReceivedOf((e) => w.stand.authority.store.scan(e));
          // every line's figure = Σ of the live movements naming it = the model
          for (const [i, id] of lines.entries()) expect(received.get(id) ?? 0).toBe(model[i]);
          // stock per storeroom = Σ of every live movement there (the PO's and the plain one)
          const stock = new Map<string, number>();
          for (const s of w.stand.authority.store.scan("inventory_movement")) {
            if (s.cls !== "row" || s.retracted_by !== null || s.fields.retracts != null) continue;
            const room = String(s.fields.storeroom_id);
            stock.set(room, (stock.get(room) ?? 0) + Number(s.fields.delta));
          }
          expect(stock.get(w.room1) ?? 0).toBe(3 + (model[0] as number));
          expect(stock.get(w.room1b) ?? 0).toBe(model[1]);
        }
      }),
      { numRuns: 25 },
    );
  });
});

describe("a scanned empty box's Reorder (contracts §145.3)", () => {
  const DAY = "2026-10-20";
  const DAY_START = 1_792_000_000_000;

  /** The ids two phones propose for the same box on the same day (the web's `scanReorderIds`). */
  async function scanIds(w: World, part: string) {
    return {
      po: await derivedUlid(DAY_START, `scan-po|${SITE_1}|${w.v1}|${DAY}`),
      line: await derivedUlid(DAY_START, `scan-reorder|${SITE_1}|${part}|${w.room1}|${DAY}`),
    };
  }

  /** What Reorder writes on a phone: the day PO and a line per part, derived ids, `note`. */
  async function scanBatch(w: World, parts: readonly string[], qty: number): Promise<LocalWrite[]> {
    const writes: LocalWrite[] = [
      {
        entity: "purchase_order",
        entity_id: (await scanIds(w, w.p1)).po,
        kind: "create",
        payload: { site_id: SITE_1, vendor_id: w.v1, status: "draft" },
      },
    ];
    for (const part of parts) {
      const ids = await scanIds(w, part);
      writes.push({
        entity: "purchase_order_line",
        entity_id: ids.line,
        kind: "create",
        payload: {
          site_id: SITE_1,
          purchase_order_id: ids.po,
          part_id: part,
          storeroom_id: w.room1,
          qty,
          unit_price: 12.5,
          note: "Empty box — scanned",
        },
      });
    }
    return writes;
  }

  async function phone(w: World, seed: number): Promise<ClientNode> {
    const client = await createClient(w.stand, {
      seed: 600_000 + seed,
      actor: actor(`scanner${seed}`, "technician", [SITE_1]),
    });
    await syncOnce(client, w.stand.authority);
    return client;
  }

  async function writeAll(client: ClientNode, writes: readonly LocalWrite[]): Promise<void> {
    for (const write of writes) await client.localWrite(write);
  }

  const live = (w: World, entity: string) =>
    [...w.stand.authority.store.scan(entity)].filter(
      (s) => s.cls === "editable" && s.fields.deleted_at == null,
    );

  it("drops exactly a create of a PO or a line refused already_exists", () => {
    const op = (entity: string, kind: Op["kind"]) =>
      ({ entity, kind, payload: {} }) as unknown as Op;
    for (const entity of ["purchase_order", "purchase_order_line"]) {
      expect(quietDerivedCreateRefusal(op(entity, "create"), "already_exists")).toBe(true);
      expect(quietDerivedCreateRefusal(op(entity, "update"), "already_exists")).toBe(false);
      expect(quietDerivedCreateRefusal(op(entity, "delete"), "already_exists")).toBe(false);
      expect(quietDerivedCreateRefusal(op(entity, "create"), PO_LINE_DUPLICATE)).toBe(false);
      expect(quietDerivedCreateRefusal(op(entity, "create"), PO_NOT_DRAFT)).toBe(false);
      expect(quietDerivedCreateRefusal(op(entity, "create"), "not_found")).toBe(false);
    }
    expect(quietDerivedCreateRefusal(op("vendor", "create"), "already_exists")).toBe(false);
    expect(quietDerivedCreateRefusal(op("part", "create"), "already_exists")).toBe(false);
    expect(quietDerivedCreateRefusal(op("work_timer", "create"), "already_exists")).toBe(false);
  });

  it.each([
    ["the first phone pushes first", false],
    ["the second phone pushes first", true],
  ])(
    "two phones write the same scan offline, %s: one PO, one line, the later items born discarded, no Needs attention",
    async (_name, reversed) => {
      const w = await world(reversed ? 10452 : 10451);
      const a = await phone(w, 1);
      const b = await phone(w, 2);
      // offline: both tap the same box; the quantities differ so the survivor can be told
      await writeAll(a, await scanBatch(w, [w.p1], 10));
      await writeAll(b, await scanBatch(w, [w.p1], 12));
      const [first, second] = reversed ? [b, a] : [a, b];
      const winner = reversed ? 12 : 10;
      await syncOnce(first, w.stand.authority);
      await syncOnce(second, w.stand.authority);
      await syncOnce(first, w.stand.authority);
      const pos = live(w, "purchase_order");
      const lines = live(w, "purchase_order_line");
      expect(pos).toHaveLength(1);
      expect(pos[0]?.cls === "editable" && pos[0].fields.number).toBe("PO-1");
      expect(lines).toHaveLength(1);
      expect(lines[0]?.cls === "editable" && lines[0].fields.qty).toBe(winner);
      // the later phone: both refusals are born discarded, it holds the first phone's line
      expect(second.attention()).toEqual([]);
      expect(first.attention()).toEqual([]);
      expect(second.needsAttention.map((i) => [i.op.entity, i.reason, i.status])).toEqual([
        ["purchase_order", "already_exists", "discarded"],
        ["purchase_order_line", "already_exists", "discarded"],
      ]);
      expect(second.pendingOps()).toEqual([]);
      const ids = await scanIds(w, w.p1);
      const seen = second.get("purchase_order_line", ids.line);
      expect(seen?.cls === "editable" && seen.fields.qty).toBe(winner);
      // the numbering has no gap: the next PO is PO-2
      const next = await w.manager.op("purchase_order", w.manager.newId(), "create", {
        site_id: SITE_1,
        vendor_id: w.v1,
      });
      await pushAccepted(w.stand.authority, w.manager, [next]);
      expect(
        live(w, "purchase_order")
          .map((s) => (s.cls === "editable" ? s.fields.number : null))
          .sort(),
      ).toEqual(["PO-1", "PO-2"]);
    },
  );

  it("two parts of one vendor on two phones meet on the day PO", async () => {
    const w = await world(10453);
    const a = await phone(w, 1);
    const b = await phone(w, 2);
    await writeAll(a, await scanBatch(w, [w.p1], 10));
    await writeAll(b, await scanBatch(w, [w.pOrg], 6));
    await syncOnce(a, w.stand.authority);
    await syncOnce(b, w.stand.authority);
    await syncOnce(a, w.stand.authority);
    expect(live(w, "purchase_order")).toHaveLength(1);
    expect(
      live(w, "purchase_order_line")
        .map((s) => (s.cls === "editable" ? s.fields.part_id : null))
        .sort(),
    ).toEqual([w.p1, w.pOrg].sort());
    expect(a.attention()).toEqual([]);
    expect(b.attention()).toEqual([]);
    // the second phone's PO create was refused quietly; its line stands on the first phone's PO
    expect(b.needsAttention.map((i) => [i.op.entity, i.status])).toEqual([
      ["purchase_order", "discarded"],
    ]);
  });

  it("property: 2–4 phones scan one or two parts of a vendor offline, any push order — one PO, one line per part, nothing in Needs attention", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5_000 }),
        fc.array(fc.subarray([0, 1], { minLength: 1 }), { minLength: 2, maxLength: 4 }),
        fc.nat(),
        async (seed, taps, shuffle) => {
          const w = await world(20_000 + seed);
          const parts = [w.p1, w.pOrg];
          const phones: ClientNode[] = [];
          for (const [i] of taps.entries()) phones.push(await phone(w, seed * 10 + i));
          for (const [i, tap] of taps.entries()) {
            await writeAll(
              phones[i] as ClientNode,
              await scanBatch(
                w,
                tap.map((n) => parts[n] as string),
                5 + i,
              ),
            );
          }
          // a push order from the random number, then everyone again until quiet
          const order = phones
            .map((_, i) => i)
            .sort((x, y) => (((x + 1) * (shuffle + 3)) % 7) - (((y + 1) * (shuffle + 3)) % 7));
          for (const i of order) await syncOnce(phones[i] as ClientNode, w.stand.authority);
          for (let round = 0; round < 2; round++)
            for (const c of phones) await syncOnce(c, w.stand.authority);
          const wanted = new Set(taps.flat().map((n) => parts[n]));
          expect(live(w, "purchase_order")).toHaveLength(1);
          const lines = live(w, "purchase_order_line").map((s) =>
            s.cls === "editable" ? s.fields.part_id : null,
          );
          expect(lines).toHaveLength(wanted.size);
          expect(new Set(lines)).toEqual(wanted);
          for (const c of phones) {
            expect(c.attention()).toEqual([]);
            expect(c.pendingOps()).toEqual([]);
          }
        },
      ),
      { numRuns: 20 },
    );
  });
});
