// The purchase order for outside purchasing (contracts §103.9): `GET /api/purchase-orders/:id/pdf`
// and `/csv` — the PDF titled with the number (EN / ES subject), the CSV of the lines with the
// columns of the contract (money §67), for a technician and up of the PO's site; an operator 403,
// a PO the person does not read or none 404; audited as an export.

import { ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { PDFDocument } from "pdf-lib";
import { afterEach, describe, expect, it } from "vitest";
import { PO_CSV_HEADER } from "./po-export.ts";
import type { InstanceWrite } from "./runtime.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestServer,
} from "./testkit.ts";

const T0 = Date.UTC(2026, 9, 2, 17, 0, 0);

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

function create(entity: string, payload: Record<string, unknown>, at: number): InstanceWrite {
  return {
    entity,
    entity_id: ulid(at),
    kind: "create",
    payload: { created_at: at, updated_at: at, ...payload },
  };
}

async function seed(s: TestServer, writes: InstanceWrite[]): Promise<void> {
  const res = await s.runtime.instanceOps(writes);
  expect(res.rejected).toEqual([]);
  s.clock.advance(1000);
}

async function plant() {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const tech = await inviteFor(admin, "Tom Technician", "technician");
  const technician = await pairClient(s, tech.code, "phone", "tech phone");
  const op = await inviteFor(admin, "Olga Operator", "operator");
  const operator = await pairClient(s, op.code, "phone", "operator phone");
  const site = mainSiteId(s);
  await s.runtime.storerooms.settled();
  const room = [...s.runtime.authority.store.scan("storeroom")].find(
    (r) => r.fields.site_id === site,
  );
  if (!room) throw new Error("no storeroom");
  const vendor = create(
    "vendor",
    { site_id: site, name: "Valley Supply", contact: "Dana", phone: "+1 555 0100" },
    s.clock.now(),
  );
  const belt = create(
    "part",
    { site_id: site, name: "Belt, 1200 mm", code: "B-1", unit: "pc" },
    s.clock.now() + 1,
  );
  const seal = create(
    "part",
    { site_id: site, name: "=SUM(A1)", code: "S-1", unit: "m" },
    s.clock.now() + 2,
  );
  await seed(s, [vendor, belt, seal]);
  const po = create(
    "purchase_order",
    {
      site_id: site,
      vendor_id: vendor.entity_id,
      status: "draft",
      expected_on: "2026-10-09",
      note: "Ship by Friday",
    },
    s.clock.now(),
  );
  const lines = [
    create(
      "purchase_order_line",
      {
        site_id: site,
        purchase_order_id: po.entity_id,
        part_id: belt.entity_id,
        storeroom_id: room.entity_id,
        qty: 4,
        unit_price: 12.5,
        vendor_part_no: "VS-1200",
      },
      s.clock.now() + 1,
    ),
    create(
      "purchase_order_line",
      {
        site_id: site,
        purchase_order_id: po.entity_id,
        part_id: seal.entity_id,
        storeroom_id: room.entity_id,
        qty: 2.5,
        unit_price: 0.0351,
      },
      s.clock.now() + 2,
    ),
  ];
  await seed(s, [po, ...lines]);
  return { s, admin, technician, operator, po: po.entity_id };
}

describe("PO export (contracts §103.9)", () => {
  it("the PDF and the CSV for a technician of the site; an operator 403; none 404", async () => {
    const p = await plant();
    const number = p.s.runtime.authority.store.get("purchase_order", p.po)?.fields.number;
    expect(number).toMatch(/^PO-\d+$/);
    const pdf = await p.technician.fetch(`/api/purchase-orders/${p.po}/pdf?lang=es`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("cache-control")).toBe("no-store");
    expect(pdf.headers.get("content-disposition")).toBe(`attachment; filename="${number}.pdf"`);
    const doc = await PDFDocument.load(new Uint8Array(await pdf.arrayBuffer()));
    expect(doc.getTitle()).toBe(number);
    expect(doc.getSubject()).toBe("Orden de compra");
    expect(doc.getPageCount()).toBe(1);

    const csv = await p.technician.fetch(`/api/purchase-orders/${p.po}/csv`);
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    const text = (await csv.text()).replace(/^﻿/, "");
    const rows = text.trimEnd().split("\r\n");
    expect(rows[0]).toBe(PO_CSV_HEADER.join(","));
    expect(rows.slice(1)).toEqual([
      // contracts §122.13: `gl_code` closes the line (no category maps to a code here)
      `${number},Valley Supply,VS-1200,B-1,"Belt, 1200 mm",4,pc,12.50,50.00,Storeroom (MAIN),2026-10-09,,`,
      `${number},Valley Supply,,S-1,'=SUM(A1),2.5,m,0.0351,0.09,Storeroom (MAIN),2026-10-09,,`,
    ]);

    expect((await p.operator.fetch(`/api/purchase-orders/${p.po}/pdf`)).status).toBe(403);
    expect((await p.operator.fetch(`/api/purchase-orders/${p.po}/csv`)).status).toBe(403);
    expect((await p.technician.fetch(`/api/purchase-orders/${ulid(T0)}/pdf`)).status).toBe(404);
    expect((await p.technician.fetch("/api/purchase-orders/nope/csv")).status).toBe(404);
    const audit = p.s.runtime
      .listAudit(20)
      .filter((e) => e.what === "export")
      .map((e) => (e.detail as { dataset?: string } | null)?.dataset);
    expect(audit).toEqual(expect.arrayContaining(["purchase_order_pdf", "purchase_order_csv"]));
  });
});
