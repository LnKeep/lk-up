// Outgoing webhooks (contracts §116) on the demo plant (the pilot server; the `webhooks` project of
// playwright.config.ts — it adds a site of its own, so the events of other specs never reach its
// webhooks). The admin's desktop adds a JSON webhook for that site through the form, reads the secret
// from the dialog and sends a test event; a technician's node writes a work order offline and syncs:
// the sink gets `work_order.created` with its number and actor, signed. With the sink failing, the
// work order is done: the log shows a Waiting row with `http_500` and its next try; once the sink
// answers the retry arrives by itself, and «Send again» posts the same event again. Paused, a second
// work order is kept («1 waiting») and arrives at Resume. After Rotate, a test verifies only with the
// new secret. A Slack webhook's test posts the English line. The sink is a `node:http` server on an
// ephemeral port (`webhook-sink.ts`); nothing here calls out of the machine.

import { existsSync, readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { PILOT_ADMIN_FILE, PILOT_URL } from "./pilot/env.ts";
import {
  asset,
  browserFor,
  createPerson,
  nodeFor,
  pairPerson,
  statesOf,
  usePilot,
} from "./pilot/pilot.ts";
import { Stand } from "./sync/stand.ts";
import { site, workOrder } from "./sync/world.ts";
import { signatureValid, startWebhookSink, type WebhookSink } from "./webhook-sink.ts";

const pilot = usePilot("WHK");
let sink: WebhookSink;
let runTag = "";

test.beforeAll(async () => {
  sink = await startWebhookSink();
});

// The run's webhooks go whatever happened (a fresh stand: the pilot's own is closed by then).
test.afterAll(async () => {
  await sink?.close();
  if (!runTag || !existsSync(PILOT_ADMIN_FILE)) return;
  const admin = JSON.parse(readFileSync(PILOT_ADMIN_FILE, "utf8")) as { token: string };
  const stand = await Stand.open(PILOT_URL);
  try {
    const listed = await stand.call<{ webhooks: Array<{ id: string; name: string }> }>(
      "GET",
      "/api/admin/webhooks",
      { token: admin.token },
    );
    for (const w of listed.body?.webhooks ?? []) {
      if (!w.name.includes(runTag)) continue;
      await stand.call("DELETE", `/api/admin/webhooks/${w.id}`, { token: admin.token });
    }
  } finally {
    await stand.close();
  }
});

/** How many requests of `event` the sink holds (a failed attempt counts, it was a request). */
const count = (event: string, path = "/erp"): number =>
  sink.received.filter((r) => r.path === path && r.headers["x-lkup-event"] === event).length;

/** The newest request of `event`. */
const last = (event: string, path = "/erp") =>
  sink.received.filter((r) => r.path === path && r.headers["x-lkup-event"] === event).at(-1);

/** The log row of a delivery whose kind label is `label`. */
const logRow = (page: Page, label: string) =>
  page.getByTestId("webhook-delivery").filter({ hasText: label });

test("add, test, deliver, retry, send again, pause and resume, rotate, Slack", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = pilot();
  runTag = p.tag;
  const stamps = () => ({ created_at: Date.now(), updated_at: Date.now() });

  // A site of the run's own: the admin, a manager (Mia) and a technician (Tom) with a phone each.
  const admin = await pairPerson(p, `Admin ${p.tag}`, "admin");
  const siteName = `Site W ${p.tag}`;
  const made = await admin.write({
    entity: "site",
    kind: "create",
    payload: site(p.org_id, siteName, `W-${p.tag}`),
  });
  const siteW = made.entity_id;
  expect((await admin.syncOnce()).push?.rejected ?? []).toEqual([]);
  const miaId = await createPerson(p, `Mia ${p.tag}`, "manager", { site_id: siteW });
  const tomName = `Tom ${p.tag}`;
  const tom = await pairPerson(p, tomName, "technician", { site_id: siteW });
  const mia = await nodeFor(p, miaId, `Mia ${p.tag} phone`);
  // The site has a machine for the work orders to stand on (no need for more).
  const machine = await mia.write({
    entity: "asset",
    kind: "create",
    payload: asset(siteW, `Press ${p.tag}`, `${p.tag}-PR`),
  });
  expect((await mia.syncOnce()).push?.rejected ?? [], "the machine was refused").toEqual([]);

  const desk = await browserFor(browser, p, admin.person_id);
  try {
    // 1. The admin adds a JSON webhook for the site through the form; the secret is shown once.
    const name = `ERP ${p.tag}`;
    await desk.page.goto("/settings/webhooks");
    await desk.page.getByTestId("webhook-add").click();
    await desk.page.getByTestId("webhook-name").fill(name);
    await desk.page.getByTestId("webhook-url").fill(sink.url("/erp"));
    await desk.page.getByTestId("webhook-site").selectOption({ label: siteName });
    // the form starts with work_order.created and work_order.done checked: exactly what the spec needs
    await expect(desk.page.locator("input[data-kind]:checked")).toHaveCount(2);
    await desk.page.getByTestId("webhook-save").click();
    const dialog = desk.page.getByTestId("webhook-secret");
    await expect(dialog).toBeVisible();
    const secret1 = (await dialog.getByTestId("webhook-secret-value").textContent()) ?? "";
    expect(secret1).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    await dialog.getByTestId("webhook-secret-done").click();
    await expect(desk.page.getByTestId("webhook-secret")).toHaveCount(0);
    // the list: its row says the host only and that nothing waits
    const row = desk.page.getByTestId("webhook-row").filter({ hasText: name });
    await expect(row).toHaveCount(1);
    const tr = row.locator("xpath=ancestor::tr");
    await expect(tr).toContainText("127.0.0.1");
    await expect(tr).not.toContainText("/erp");
    await expect(tr).toContainText("2 events");
    await row.click();
    await expect(desk.page.getByTestId("webhook-secret-hint")).toContainText("whsec_…");
    const pageUrl = desk.page.url();

    // 2. A test event: Delivered inline, and the sink verifies the signature with the secret.
    await desk.page.getByTestId("webhook-test").click();
    await expect(desk.page.getByTestId("webhook-test-result")).toContainText(
      /Delivered · 200 · \d+ ms/,
    );
    expect(count("webhook.test")).toBe(1);
    const test1 = last("webhook.test");
    expect(test1).toBeDefined();
    if (!test1) return;
    expect(signatureValid(test1, secret1), "the test event's signature").toBe(true);
    expect(JSON.parse(test1.body)).toMatchObject({ kind: "webhook.test", test: true });

    // 3. Tom writes a work order offline and syncs: work_order.created, with its number and actor.
    await tom.syncOnce();
    const title1 = `Replace the guard ${p.tag}`;
    const wo1 = await tom.write({
      entity: "work_order",
      kind: "create",
      payload: workOrder({ site_id: siteW, title: title1, asset_id: machine.entity_id }),
    });
    expect(count("work_order.created"), "nothing is sent before the phone syncs").toBe(0);
    expect((await tom.syncOnce()).push?.rejected ?? [], "the work order was refused").toEqual([]);
    await expect.poll(() => count("work_order.created"), { timeout: 30_000 }).toBe(1);
    const created = last("work_order.created");
    if (!created) return;
    expect(signatureValid(created, secret1), "the created event's signature").toBe(true);
    const createdBody = JSON.parse(created.body);
    expect(createdBody).toMatchObject({
      v: 1,
      kind: "work_order.created",
      site_id: siteW,
      entity: "work_order",
      actor: { id: tom.person_id, name: tomName, kind: "person" },
      record: { id: wo1.entity_id, title: title1, status: "open" },
      detail: { asset: { id: machine.entity_id, name: `Press ${p.tag}` } },
    });
    expect(createdBody.record.number).toMatch(/^WO-\d+$/);
    expect(Date.parse(createdBody.at)).toBeGreaterThan(Date.now() - 120_000);
    expect(created.headers["x-lkup-event-id"]).toBe(createdBody.id);

    // 4. The receiver fails; the work order is done: a Waiting row with http_500 and a next try.
    sink.failWith(500);
    // The demo plant requires its close fields before Done (contracts §41): Mia fills them.
    const states = await statesOf(mia);
    const org = states.find((s) => s.entity === "org");
    const required = new Set(
      ((org?.fields.settings as { required_close_fields?: string[] } | undefined)
        ?.required_close_fields ?? []) as string[],
    );
    for (const def of states) {
      if (def.entity !== "custom_field_def" || def.fields.deleted_at != null) continue;
      if (def.fields.entity !== "work_order") continue;
      if (def.fields.site_id != null && def.fields.site_id !== siteW) continue;
      const named = required.has(def.entity_id) || required.has(`cf:${def.entity_id}`);
      if (!named && def.fields.required_on_close !== true) continue;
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
          site_id: siteW,
          entity: "work_order",
          entity_id: wo1.entity_id,
          def_id: def.entity_id,
          value,
        },
      });
    }
    await mia.syncOnce();
    for (const [from, to] of [
      ["open", "in_progress"],
      ["in_progress", "done"],
    ] as const) {
      const at = Date.now();
      await mia.write({
        entity: "work_order",
        entity_id: wo1.entity_id,
        kind: "update",
        payload: {
          status: to,
          updated_at: at,
          ...(to === "done" ? { closed_at: at, cause: "Worn guard", action: "Replaced it" } : {}),
        },
      });
      await mia.write({
        entity: "wo_status_transition",
        kind: "append",
        payload: {
          by: miaId,
          at,
          work_order_id: wo1.entity_id,
          from_status: from,
          to_status: to,
        },
      });
    }
    expect((await mia.syncOnce()).push?.rejected ?? [], "the Done was refused").toEqual([]);
    await expect.poll(() => count("work_order.done"), { timeout: 30_000 }).toBe(1);
    await desk.page.goto(pageUrl);
    const waiting = logRow(desk.page, "Work order done");
    await expect(waiting).toHaveCount(1);
    await expect(waiting).toContainText("Waiting");
    await expect(waiting).toContainText("http_500");
    await expect(waiting).toContainText("next try");
    const failedTry = last("work_order.done");
    expect(failedTry && signatureValid(failedTry, secret1)).toBe(true);

    // 5. The receiver recovers: the retry arrives by itself (30 s), the same event, Done in the body.
    sink.failWith(null);
    await expect.poll(() => count("work_order.done"), { timeout: 90_000 }).toBe(2);
    const done = last("work_order.done");
    if (!done || !failedTry) return;
    expect(done.headers["x-lkup-event-id"]).toBe(failedTry.headers["x-lkup-event-id"]);
    expect(done.body).toBe(failedTry.body);
    expect(JSON.parse(done.body).changed.status).toEqual(["in_progress", "done"]);
    expect(JSON.parse(done.body).actor).toMatchObject({ id: miaId, kind: "person" });
    await expect(async () => {
      await desk.page.reload();
      await expect(logRow(desk.page, "Work order done")).toContainText("Delivered");
    }).toPass({ timeout: 30_000 });

    // 6. Send again from a delivered row: the same event and bytes once more.
    await logRow(desk.page, "Work order created").getByRole("button").click();
    await expect(desk.page.getByTestId("webhook-delivery-body")).toContainText(title1);
    await desk.page.getByTestId("webhook-send-again").click();
    await expect.poll(() => count("work_order.created"), { timeout: 30_000 }).toBe(2);
    expect(last("work_order.created")?.body).toBe(created.body);
    expect(last("work_order.created")?.headers["x-lkup-event-id"]).toBe(createdBody.id);

    // 7. Pause; a second work order is kept («1 waiting») and arrives at Resume.
    await desk.page.getByTestId("webhook-pause").click();
    await expect(desk.page.getByTestId("webhook-state")).toHaveText("Paused by an administrator");
    const title2 = `Check the belt ${p.tag}`;
    await tom.write({
      entity: "work_order",
      kind: "create",
      payload: workOrder({ site_id: siteW, title: title2 }),
    });
    expect((await tom.syncOnce()).push?.rejected ?? []).toEqual([]);
    await desk.page.goto("/settings/webhooks");
    await expect(async () => {
      await desk.page.reload();
      await expect(
        desk.page
          .getByTestId("webhook-row")
          .filter({ hasText: name })
          .locator("xpath=ancestor::tr")
          .getByTestId("webhook-waiting"),
      ).toHaveText("1 waiting");
    }).toPass({ timeout: 30_000 });
    expect(count("work_order.created"), "nothing is sent while paused").toBe(2);
    await desk.page.goto(pageUrl);
    await desk.page.getByTestId("webhook-resume").click();
    await expect(desk.page.getByTestId("webhook-resume-send")).toHaveText(
      "Send the 1 waiting event",
    );
    await desk.page.getByTestId("webhook-resume-send").click();
    await expect.poll(() => count("work_order.created"), { timeout: 30_000 }).toBe(3);
    expect(JSON.parse(last("work_order.created")?.body ?? "{}").record.title).toBe(title2);
    await expect(desk.page.getByTestId("webhook-state")).toHaveText("Active");

    // 8. Rotate: the next test verifies with the new secret only.
    await desk.page.getByTestId("webhook-rotate").click();
    await desk.page
      .getByTestId("webhook-rotate-dialog")
      .getByRole("button", { name: "Rotate secret" })
      .click();
    const secret2 = (await desk.page.getByTestId("webhook-secret-value").textContent()) ?? "";
    expect(secret2).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(secret2).not.toBe(secret1);
    await desk.page.getByTestId("webhook-secret-done").click();
    await desk.page.getByTestId("webhook-test").click();
    await expect(desk.page.getByTestId("webhook-test-result")).toContainText("Delivered");
    expect(count("webhook.test")).toBe(2);
    const test2 = last("webhook.test");
    if (!test2) return;
    expect(signatureValid(test2, secret2), "the new secret verifies").toBe(true);
    expect(signatureValid(test2, secret1), "the old secret no longer does").toBe(false);

    // 9. A Slack webhook: its test posts { text } with the English line.
    const slackName = `Slack ${p.tag}`;
    await desk.page.goto("/settings/webhooks");
    await desk.page.getByTestId("webhook-add").click();
    await desk.page.getByTestId("webhook-name").fill(slackName);
    await desk.page.getByTestId("webhook-url").fill(sink.url("/slack"));
    await desk.page.getByTestId("webhook-format").selectOption("slack");
    await desk.page.getByTestId("webhook-site").selectOption({ label: siteName });
    await desk.page.getByTestId("webhook-save").click();
    await desk.page.getByTestId("webhook-secret-done").click();
    await desk.page.getByTestId("webhook-row").filter({ hasText: slackName }).click();
    await desk.page.getByTestId("webhook-test").click();
    await expect(desk.page.getByTestId("webhook-test-result")).toContainText("Delivered");
    const posted = sink.received.filter((r) => r.path === "/slack");
    expect(posted).toHaveLength(1);
    expect(JSON.parse(posted[0]?.body ?? "{}")).toEqual({
      text: `Test from LineKeeper Up: this channel will receive the events of ${slackName}`,
    });
  } finally {
    await desk.context.close();
  }
});
