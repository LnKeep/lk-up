// Automations, escalations and request routing (contracts §119) on the demo plant (the pilot server;
// the `automations` project of playwright.config.ts — it adds a site of its own, so no rule of the
// run ever sees the records of other specs). The admin's desktop adds **Route requests** through
// the form (a line with a child machine, the category Electrical, notify the category's responsible
// technician); an operator's phone files a request on the child machine and syncs: within seconds
// the request carries the category, the technician's bell says «…: new request REQ-…», the request's
// History says «Server · rule …» and the rule's run log has one Done run. **Line is down** with a
// template: a technician's stop on the child makes a work order from the template standing on the
// child and linked to the stop, and a rule «work order created → raise the priority» leaves it
// alone (a rule's work order triggers no rule). **Request waits** (5 min): a new request makes the
// rule say «Watching 1», the manager accepts it and it says «Watching 0» (firing is the unit tests'
// on a manual clock). The rules' routes are in p8's list of admin endpoints; every rule of the run
// is deleted at the end.

import { existsSync, readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { PILOT_ADMIN_FILE, PILOT_URL } from "./pilot/env.ts";
import { asset, browserFor, createPerson, nodeFor, pairPerson, usePilot } from "./pilot/pilot.ts";
import { Stand } from "./sync/stand.ts";
import { membership, request, site, workOrder } from "./sync/world.ts";

const pilot = usePilot("AUT");
let runTag = "";

// The run's rules go whatever happened (a fresh stand: the pilot's own is closed by then).
test.afterAll(async () => {
  if (!runTag || !existsSync(PILOT_ADMIN_FILE)) return;
  const admin = JSON.parse(readFileSync(PILOT_ADMIN_FILE, "utf8")) as { token: string };
  const stand = await Stand.open(PILOT_URL);
  try {
    const listed = await stand.call<{ rules: Array<{ id: string; name: string }> }>(
      "GET",
      "/api/automations",
      { token: admin.token },
    );
    for (const r of listed.body?.rules ?? []) {
      if (!r.name.includes(runTag)) continue;
      await stand.call("DELETE", `/api/automations/${r.id}`, { token: admin.token });
    }
  } finally {
    await stand.close();
  }
});

test("route requests, line is down, request waits", async ({ browser }) => {
  test.setTimeout(300_000);
  const p = pilot();
  runTag = p.tag;
  const stamps = () => ({ created_at: Date.now(), updated_at: Date.now() });

  // A site of the run's own: an admin, a manager (Mia), a technician (Tom) and an operator (Olga).
  const admin = await pairPerson(p, `Admin ${p.tag}`, "admin");
  const siteName = `Site A ${p.tag}`;
  const made = await admin.write({
    entity: "site",
    kind: "create",
    payload: site(p.org_id, siteName, `A-${p.tag}`),
  });
  const siteA = made.entity_id;
  // The admin joins the site too: an administrator reads and leads only the sites they belong to
  // (the rules they save are judged as them), and the form offers only what their replica holds.
  await admin.write({
    entity: "membership",
    kind: "create",
    payload: membership(admin.person_id, siteA, "admin"),
  });
  expect((await admin.syncOnce()).push?.rejected ?? []).toEqual([]);
  const miaId = await createPerson(p, `Mia ${p.tag}`, "manager", { site_id: siteA });
  const tomId = await createPerson(p, `Tom ${p.tag}`, "technician", { site_id: siteA });
  const olga = await pairPerson(p, `Olga ${p.tag}`, "operator", { site_id: siteA });
  const tom = await nodeFor(p, tomId, `Tom ${p.tag} phone`);
  const mia = await nodeFor(p, miaId, `Mia ${p.tag} phone`);

  // The plant: a line with a child machine, a category whose responsible person is Tom, a template.
  const lineCode = `${p.tag}-L`;
  const lineName = `Line ${p.tag}`;
  const line = await mia.write({
    entity: "asset",
    kind: "create",
    payload: asset(siteA, lineName, lineCode, { kind: "machine" }),
  });
  const child = await mia.write({
    entity: "asset",
    kind: "create",
    payload: asset(siteA, `Press ${p.tag}`, `${p.tag}-P`, { parent_id: line.entity_id }),
  });
  const categoryName = `Electrical ${p.tag}`;
  const category = await mia.write({
    entity: "category",
    kind: "create",
    payload: {
      ...stamps(),
      name: categoryName,
      applies_to: "work_order",
      responsible_id: tomId,
    },
  });
  const templateName = `Inspect ${p.tag}`;
  const templateTitle = `Inspect the press ${p.tag}`;
  const template = await mia.write({
    entity: "work_order_template",
    kind: "create",
    payload: {
      ...stamps(),
      site_id: siteA,
      name: templateName,
      title: templateTitle,
      type: "inspection",
      priority: "low",
    },
  });
  const seeded = await mia.syncOnce();
  expect(seeded.push?.rejected ?? [], "the plant was refused").toEqual([]);

  const desk = await browserFor(browser, p, admin.person_id);
  const techDesk = await browserFor(browser, p, tomId);
  try {
    // 1. The admin adds Route requests from the preset: the line, the category, the technician told.
    const routeName = `Route requests ${p.tag}`;
    await desk.page.goto("/settings/automations");
    await desk.page.getByTestId("automation-preset").click();
    await desk.page.getByTestId("automation-preset-route").click();
    const form = desk.page.getByTestId("automation-form");
    await expect(form).toBeVisible();
    await form.getByTestId("automation-name").fill(routeName);
    await form.getByTestId("automation-site").selectOption({ label: siteName });
    await form
      .getByTestId("automation-asset-add")
      .selectOption({ label: `${lineCode} ${lineName}` });
    await form.getByTestId("automation-set-category").selectOption({ label: categoryName });
    await expect(form.getByTestId("automation-recipients")).toContainText(
      "The category's responsible person",
    );
    await form.getByTestId("automation-save").click();
    await expect(desk.page.getByTestId("automation-form")).toHaveCount(0);
    const routeRow = desk.page.getByTestId("automation-row").filter({ hasText: routeName });
    await expect(routeRow).toHaveCount(1);
    await expect(routeRow.locator("xpath=ancestor::tr")).toContainText("When a request is created");
    const routeHref = (await routeRow.getAttribute("href")) ?? "";
    expect(routeHref).toMatch(/^\/settings\/automations\/[0-9A-Z]{26}$/);

    // 2. Olga's phone files a request on the child machine and syncs: the category arrives within seconds.
    const title = `Sparks from the panel ${p.tag}`;
    const filed = await olga.write({
      entity: "request",
      kind: "create",
      payload: request(olga, siteA, title, { asset_id: child.entity_id }),
    });
    const requestId = filed.entity_id;
    expect((await olga.syncOnce()).push?.rejected ?? [], "the request was refused").toEqual([]);
    await expect
      .poll(
        async () => {
          await olga.syncOnce();
          return olga.get("request", requestId)?.fields.category_id;
        },
        { timeout: 10_000, intervals: [500, 500, 1000] },
      )
      .toBe(category.entity_id);

    // Tom's bell says the rule's line; the request's History says the server did it, by the rule.
    await techDesk.page.goto("/notifications");
    await expect(techDesk.page.getByTestId("notification-list")).toContainText(
      `${routeName}: new request REQ-`,
      { timeout: 15_000 },
    );
    await expect(techDesk.page.getByTestId("notification-list")).toContainText(title);
    await desk.page.goto(`/requests/${requestId}`);
    await desk.page.getByTestId("record-history").click();
    await expect(desk.page.getByTestId("history-rule").first()).toHaveText(
      `Server · rule ${routeName}`,
    );
    await desk.page.getByTestId("history-close").click();

    // The rule's page: one Done run for the request.
    await desk.page.goto(routeHref);
    await expect(desk.page.getByTestId("automation-run")).toHaveCount(1);
    await expect(desk.page.getByTestId("automation-run-status")).toHaveText("Done");
    await expect(desk.page.getByTestId("automation-run-record")).toContainText("REQ-");

    // 3. Line is down: a stop on the child makes a work order from the template, assigned to nobody.
    const downName = `Line is down ${p.tag}`;
    await desk.page.goto("/settings/automations");
    await desk.page.getByTestId("automation-preset").click();
    await desk.page.getByTestId("automation-preset-line_down").click();
    const downForm = desk.page.getByTestId("automation-form");
    await downForm.getByTestId("automation-name").fill(downName);
    await downForm.getByTestId("automation-site").selectOption({ label: siteName });
    await downForm
      .getByTestId("automation-asset-add")
      .selectOption({ label: `${lineCode} ${lineName}` });
    await downForm.getByTestId("automation-template").selectOption({ label: templateName });
    await downForm.getByTestId("automation-save").click();
    await expect(desk.page.getByTestId("automation-form")).toHaveCount(0);
    await expect(desk.page.getByTestId("automation-row").filter({ hasText: downName })).toHaveCount(
      1,
    );
    // and a rule on work orders that raises their priority: it works on a work order a person makes…
    const raiseName = `Raise ${p.tag}`;
    const raise = await p.stand.call<{ rule: { id: string } }>("POST", "/api/automations", {
      token: admin.token,
      body: {
        name: raiseName,
        site_id: siteA,
        active: true,
        trigger: { kind: "event", event: "work_order.created" },
        conditions: {},
        actions: [{ type: "raise_priority", priority: "critical" }],
      },
    });
    expect(raise.status, JSON.stringify(raise.body)).toBe(201);
    const human = await mia.write({
      entity: "work_order",
      kind: "create",
      payload: workOrder({ site_id: siteA, title: `Belt ${p.tag}`, priority: "low" }),
    });
    expect((await mia.syncOnce()).push?.rejected ?? [], "the work order was refused").toEqual([]);
    await expect
      .poll(
        async () => {
          await mia.syncOnce();
          return mia.get("work_order", human.entity_id)?.fields.priority;
        },
        { timeout: 10_000, intervals: [500, 500, 1000] },
      )
      .toBe("critical");

    // …and leaves alone the one the line-is-down rule makes for a stop.
    const stop = await tom.write({
      entity: "downtime_event",
      kind: "create",
      payload: {
        ...stamps(),
        site_id: siteA,
        asset_id: child.entity_id,
        started_at: Date.now(),
        reason: "breakdown",
        reported_by: tomId,
      },
    });
    expect((await tom.syncOnce()).push?.rejected ?? [], "the stop was refused").toEqual([]);
    await expect
      .poll(
        async () => {
          await tom.syncOnce();
          return tom.get("downtime_event", stop.entity_id)?.fields.work_order_id;
        },
        { timeout: 10_000, intervals: [500, 500, 1000] },
      )
      .toBeTruthy();
    const woId = String(tom.get("downtime_event", stop.entity_id)?.fields.work_order_id);
    await mia.syncOnce();
    const wo = mia.get("work_order", woId);
    expect(wo?.fields).toMatchObject({
      title: templateTitle,
      asset_id: child.entity_id,
      site_id: siteA,
      template_id: template.entity_id,
      status: "open",
      // the template's, not raised to critical: a rule's work order triggers no rule
      priority: "low",
    });
    const raiseRuns = await p.stand.call<{ runs: Array<{ entity_id: string }> }>(
      "GET",
      `/api/automations/${raise.body?.rule.id}/runs`,
      { token: admin.token },
    );
    // one run, for the work order Mia made; none for the one the rule made
    expect(raiseRuns.body?.runs.map((r) => r.entity_id)).toEqual([human.entity_id]);

    // 4. Request waits: a new request is watched; once the manager accepts it, nothing is.
    const waitName = `Request waits ${p.tag}`;
    await desk.page.goto("/settings/automations");
    await desk.page.getByTestId("automation-preset").click();
    await desk.page.getByTestId("automation-preset-request_waits").click();
    const waitForm = desk.page.getByTestId("automation-form");
    await waitForm.getByTestId("automation-name").fill(waitName);
    await waitForm.getByTestId("automation-site").selectOption({ label: siteName });
    await waitForm.getByTestId("automation-after").fill("5");
    await waitForm.getByTestId("automation-repeat").fill("5");
    await waitForm.getByTestId("automation-times").fill("2");
    await waitForm.getByTestId("automation-save").click();
    await expect(desk.page.getByTestId("automation-form")).toHaveCount(0);
    const waitRow = desk.page.getByTestId("automation-row").filter({ hasText: waitName });
    await expect(waitRow).toHaveCount(1);
    const waitHref = (await waitRow.getAttribute("href")) ?? "";

    const waiting = await olga.write({
      entity: "request",
      kind: "create",
      payload: request(olga, siteA, `Belt squeaks ${p.tag}`, {}),
    });
    expect((await olga.syncOnce()).push?.rejected ?? [], "the second request was refused").toEqual(
      [],
    );
    await expect
      .poll(
        async () => {
          await desk.page.goto(waitHref);
          return await desk.page.getByTestId("automation-watching").textContent();
        },
        { timeout: 15_000, intervals: [1000, 1000, 2000] },
      )
      .toBe("Watching 1");

    // Mia accepts it in the browser; the rule stops watching it.
    const manager = await browserFor(browser, p, miaId);
    try {
      await manager.page.goto(`/requests/${waiting.entity_id}`);
      const bar = manager.page.getByTestId("req-actions");
      await bar.getByRole("button", { name: "Accept" }).click();
      await bar.getByLabel("Assignee").selectOption({ label: `Tom ${p.tag}` });
      await bar.getByRole("button", { name: "Create work order" }).click();
      await manager.page.waitForURL(/\/work-orders\/[0-9A-Z]{26}$/);
    } finally {
      await manager.context.close();
    }
    await expect
      .poll(
        async () => {
          await desk.page.goto(waitHref);
          return await desk.page.getByTestId("automation-watching").textContent();
        },
        { timeout: 15_000, intervals: [1000, 1000, 2000] },
      )
      .toBe("Watching 0");
  } finally {
    await techDesk.context.close();
    await desk.context.close();
  }
});
