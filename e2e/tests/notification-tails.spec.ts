// The notification tails (contracts §110) on the demo plant (the pilot server; the
// `notification-tails` project of playwright.config.ts — it adds a site of its own, whose purchasing
// settings no other spec shares, like `storerooms`). On that site a technician's phone drafts a
// purchase order of 100.00 over the site's 50.00 and submits it: the manager's bell says the
// technician asks to approve it and opens the PO. The technician's phone checks a tool out with a
// due-back an hour ago: the technician's bell asks to check it in, the manager's names who has it.
// A contractor's link comments on and finishes a work order: the assignee's and the creator's bells
// name «Acme … (contractor link)». With the site's auto-PO on, a part below its minimum with a
// preferred offer gets a draft and the manager's bell says the server drafted it. The manager then
// rejects the technician's order with a reason and, after a second request, approves it: the
// technician's bell says who decided and why, and opens the PO (contracts §114.1).

import { expect, type Page, test } from "@playwright/test";
import {
  asset,
  browserFor,
  createPerson,
  nodeFor,
  pairPerson,
  statesOf,
  usePilot,
} from "./pilot/pilot.ts";
import { site, workOrder } from "./sync/world.ts";

const pilot = usePilot("TLN");

/** The bell's line with `text` (the newest first), once the notice has synced. */
async function bellLine(page: Page, text: string) {
  await page.goto("/notifications");
  const line = page.getByTestId("notification-list").getByRole("link").filter({ hasText: text });
  await expect(line).toHaveCount(1, { timeout: 30_000 });
  return line;
}

test("a PO waiting for approval, a tool overdue, a contractor named in the bell, a server draft", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = pilot();
  const stamps = () => ({ created_at: Date.now(), updated_at: Date.now() });

  // A site of the run's own, its manager (Mia) and a technician (Tom) with a phone each.
  const admin = await pairPerson(p, `Admin ${p.tag}`, "admin");
  const made = await admin.write({
    entity: "site",
    kind: "create",
    payload: site(p.org_id, `Site N ${p.tag}`, `N-${p.tag}`),
  });
  const siteN = made.entity_id;
  expect((await admin.syncOnce()).push?.rejected ?? []).toEqual([]);
  const miaId = await createPerson(p, `Mia ${p.tag}`, "manager", { site_id: siteN });
  const tomName = `Tom ${p.tag}`;
  const tom = await pairPerson(p, tomName, "technician", { site_id: siteN });
  const mia = await nodeFor(p, miaId, `Mia ${p.tag} phone`);

  // The server's default storeroom of the new site.
  let room: string | undefined;
  await expect
    .poll(
      async () => {
        room = (await statesOf(mia)).find(
          (s) =>
            s.entity === "storeroom" && s.fields.site_id === siteN && s.fields.deleted_at == null,
        )?.entity_id;
        return room;
      },
      { timeout: 30_000 },
    )
    .toBeTruthy();

  // The site's purchasing: approval over 50.00 (auto-PO off for now) — the admin's org settings.
  const setPurchasing = async (auto: boolean) => {
    const org = (await statesOf(admin)).find((s) => s.entity === "org");
    const settings = (org?.fields.settings ?? {}) as Record<string, unknown>;
    const purchasing = (settings.purchasing ?? {}) as Record<string, unknown>;
    await admin.write({
      entity: "org",
      entity_id: p.org_id,
      kind: "update",
      payload: {
        settings: {
          ...settings,
          purchasing: { ...purchasing, [siteN]: { approval_over: 50, auto_po: auto } },
        },
      },
    });
    expect((await admin.syncOnce()).push?.rejected ?? [], "the settings were refused").toEqual([]);
  };
  await setPurchasing(false);

  // The manager's phone: a vendor, a belt at 2.50, a tool, a work order for Tom.
  const vendorName = `Valley ${p.tag}`;
  const vendor = await mia.write({
    entity: "vendor",
    kind: "create",
    payload: { ...stamps(), site_id: siteN, name: vendorName },
  });
  const belt = await mia.write({
    entity: "part",
    kind: "create",
    payload: {
      ...stamps(),
      site_id: siteN,
      name: `V-belt ${p.tag}`,
      code: `${p.tag}-BLT`,
      unit: "pc",
      unit_cost: 2.5,
      vendor_id: vendor.entity_id,
    },
  });
  const wrenchName = `Torque wrench ${p.tag}`;
  const wrenchCode = `${p.tag}-TW`;
  const wrench = await mia.write({
    entity: "asset",
    kind: "create",
    payload: asset(siteN, wrenchName, wrenchCode),
  });
  await mia.write({
    entity: "tool",
    kind: "create",
    payload: { ...stamps(), site_id: siteN, asset_id: wrench.entity_id, loan_hours: 4 },
  });
  const woTitle = `Replace the contactor ${p.tag}`;
  const wo = await mia.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({ site_id: siteN, title: woTitle, assignee_id: tom.person_id }),
  });
  expect((await mia.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);

  const desk = await browserFor(browser, p, miaId);
  const phone = await browserFor(browser, p, tom.person_id);
  try {
    // 1. Tom drafts 40 belts (100.00) and submits: over 50.00, the request and the status together.
    await tom.syncOnce();
    const po = await tom.write({
      entity: "purchase_order",
      kind: "create",
      payload: { ...stamps(), site_id: siteN, vendor_id: vendor.entity_id },
    });
    await tom.write({
      entity: "purchase_order_line",
      kind: "create",
      payload: {
        ...stamps(),
        site_id: siteN,
        purchase_order_id: po.entity_id,
        part_id: belt.entity_id,
        storeroom_id: room,
        qty: 40,
        unit_price: 2.5,
      },
    });
    expect((await tom.syncOnce()).push?.rejected ?? [], "the draft was refused").toEqual([]);
    await tom.write({
      entity: "po_approval",
      kind: "append",
      payload: { purchase_order_id: po.entity_id, site_id: siteN, decision: "requested" },
    });
    await tom.write({
      entity: "purchase_order",
      entity_id: po.entity_id,
      kind: "update",
      payload: { status: "submitted", updated_at: Date.now() },
    });
    expect((await tom.syncOnce()).push?.rejected ?? [], "the submit was refused").toEqual([]);

    const asks = await bellLine(desk.page, `${tomName} asks to approve`);
    await expect(asks).toContainText(`for ${vendorName}`);
    await expect(asks).toHaveAttribute("href", `/purchase-orders/${po.entity_id}`);
    await asks.click();
    await expect(desk.page.getByTestId("po-status")).toHaveText("Waiting for approval", {
      timeout: 30_000,
    });

    // 1b. Mia rejects it with a reason: Tom's bell says who and why (contracts §114.1); Tom asks
    // again, Mia approves: Tom's bell says approved.
    const miaName = `Mia ${p.tag}`;
    await desk.page.getByTestId("po-reject").click();
    await desk.page.getByTestId("po-reject-note").fill("Ask Valley for a better price");
    await desk.page.getByTestId("po-reject-confirm").click();
    await expect(desk.page.getByTestId("po-status")).toHaveText("Draft");
    const rejected = await bellLine(phone.page, `${miaName} rejected`);
    await expect(rejected).toContainText(`for ${vendorName}: Ask Valley for a better price`);
    await expect(rejected).toHaveAttribute("href", `/purchase-orders/${po.entity_id}`);
    await tom.syncOnce();
    await tom.write({
      entity: "po_approval",
      kind: "append",
      payload: { purchase_order_id: po.entity_id, site_id: siteN, decision: "requested" },
    });
    await tom.write({
      entity: "purchase_order",
      entity_id: po.entity_id,
      kind: "update",
      payload: { status: "submitted", updated_at: Date.now() },
    });
    expect((await tom.syncOnce()).push?.rejected ?? [], "the second submit was refused").toEqual(
      [],
    );
    await desk.page.goto(`/purchase-orders/${po.entity_id}`);
    await expect(desk.page.getByTestId("po-status")).toHaveText("Waiting for approval", {
      timeout: 30_000,
    });
    await desk.page.getByTestId("po-approve").click();
    await expect(desk.page.getByTestId("po-status")).toHaveText("Approved");
    const approved = await bellLine(phone.page, `${miaName} approved`);
    await expect(approved).toContainText(`for ${vendorName}`);
    await expect(approved).toHaveAttribute("href", `/purchase-orders/${po.entity_id}`);

    // 2. Tom's phone checks the wrench out, due back an hour ago: both bells at once.
    await tom.write({
      entity: "tool_checkout",
      kind: "append",
      payload: {
        site_id: siteN,
        asset_id: wrench.entity_id,
        person_id: tom.person_id,
        due_back_at: Date.now() - 3_600_000,
      },
    });
    expect((await tom.syncOnce()).push?.rejected ?? [], "the checkout was refused").toEqual([]);
    const mine = await bellLine(
      phone.page,
      `Tool ${wrenchCode} ${wrenchName} is overdue: please check it in`,
    );
    await expect(mine).toHaveAttribute("href", `/assets/${wrench.entity_id}`);
    const lead = await bellLine(
      desk.page,
      `Tool ${wrenchCode} ${wrenchName} is overdue: ${tomName} has it`,
    );
    await expect(lead).toHaveAttribute("href", `/assets/${wrench.entity_id}`);

    // 3. A contractor's link: a comment and Done, named in Tom's and Mia's bells.
    const contractor = `Acme Electric ${p.tag}`;
    const link = await p.stand.expect<{ token: string }>(
      "POST",
      `/api/work-orders/${wo.entity_id}/contractor-links`,
      { token: mia.token, body: { name: contractor, expires_days: 7 } },
    );
    const outside = async (path: string, body: unknown) => {
      const r = await p.stand.call("POST", `/api/contractor/${link.token}${path}`, { body });
      expect(r.status, `${path}: ${JSON.stringify(r.body)}`).toBe(200);
    };
    // The demo plant requires its close fields before Done (contracts §41): the manager fills them.
    const states = await statesOf(mia);
    const org = states.find((s) => s.entity === "org");
    const required = new Set(
      ((org?.fields.settings as { required_close_fields?: string[] } | undefined)
        ?.required_close_fields ?? []) as string[],
    );
    for (const def of states) {
      if (def.entity !== "custom_field_def" || def.fields.deleted_at != null) continue;
      if (def.fields.entity !== "work_order") continue;
      if (def.fields.site_id != null && def.fields.site_id !== siteN) continue;
      if (!required.has(def.entity_id) && def.fields.required_on_close !== true) continue;
      const kind = def.fields.kind;
      const options = (def.fields.options ?? []) as string[];
      const value =
        kind === "boolean"
          ? true
          : kind === "number"
            ? 1
            : kind === "date"
              ? new Date().toISOString().slice(0, 10)
              : kind === "select"
                ? (options[0] ?? "OK")
                : "OK";
      await mia.write({
        entity: "custom_field_value",
        kind: "create",
        payload: {
          ...stamps(),
          site_id: siteN,
          entity: "work_order",
          entity_id: wo.entity_id,
          def_id: def.entity_id,
          value,
        },
      });
    }
    expect((await mia.syncOnce()).push?.rejected ?? [], "the close fields were refused").toEqual(
      [],
    );
    await outside("/start", {});
    await outside("/comments", { body: "On site, replacing it now." });
    await outside("/done", { cause: "Worn contacts" });
    const commented = await bellLine(phone.page, `${contractor} (contractor link) commented on`);
    await expect(commented).toContainText(woTitle);
    await expect(commented).toHaveAttribute("href", `/work-orders/${wo.entity_id}`);
    const done = await bellLine(desk.page, `${contractor} (contractor link) marked`);
    await expect(done).toContainText(`done: ${woTitle}`);

    // 4. Auto-PO on; a seal below its minimum with the vendor's preferred offer: a server draft.
    await setPurchasing(true);
    const seal = await mia.write({
      entity: "part",
      kind: "create",
      payload: {
        ...stamps(),
        site_id: siteN,
        name: `Seal ${p.tag}`,
        code: `${p.tag}-SEAL`,
        unit: "pc",
        min_qty: 5,
      },
    });
    await mia.write({
      entity: "vendor_part",
      kind: "create",
      payload: {
        ...stamps(),
        site_id: siteN,
        part_id: seal.entity_id,
        vendor_id: vendor.entity_id,
        unit_price: 1.9,
        preferred: true,
      },
    });
    expect((await mia.syncOnce()).push?.rejected ?? [], "the seal was refused").toEqual([]);
    const drafted = await bellLine(desk.page, `The server drafted`);
    await expect(drafted).toContainText(`for ${vendorName}`);
    await drafted.click();
    await expect(desk.page.getByTestId("po-auto")).toBeVisible({ timeout: 30_000 });
    await expect(desk.page.getByTestId("po-status")).toHaveText("Draft");
  } finally {
    await desk.context.close();
    await phone.context.close();
  }
});
