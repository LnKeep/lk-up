// Requests in the browser (plan 4.1, 4.2, 4.3 item 2a; contracts §22), on the sync stand:
// an operator reports a problem in the app, a manager accepts it from the triage list and the
// work order carries `source_request_id`; an anonymous report in Spanish from `/report`, with a
// camera photo, reaches the manager's triage list — and never the operator.

import { expect, test } from "@playwright/test";
import { openBrowser, openBrowserAs } from "./browser.ts";
import { syncAll, useWorld } from "./world.ts";

const world = useWorld("r01");

/** A 1 × 1 PNG: what a camera capture looks like to the form, minus the megabytes. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const ULID_PATH = (prefix: string) => new RegExp(`/${prefix}/([0-9A-HJKMNP-TV-Z]{26})$`);

test("an operator reports in the app, a manager accepts it, the work order carries source_request_id", async ({
  browser,
}) => {
  const w = world();
  const title = `Belt off the pulley ${Date.now().toString(36)}`;

  // The operator reports from their own browser.
  const operator = await openBrowserAs(browser, await w.admin.createInvite(w.operator.person_id));
  const op = operator.page;
  await op.goto("/requests");
  await expect(op.getByRole("heading", { level: 1 })).toHaveText("My requests", {
    timeout: 20_000,
  });
  await op.getByTestId("report-problem").click();
  await expect(op.getByRole("heading", { level: 1 })).toHaveText("Report a problem");
  await op.getByLabel("What is wrong?").fill(title);
  await op.getByLabel("Details").fill("Line 2 stopped at the transfer.");
  await op.getByLabel("Is the machine stopped?").check();
  await op.getByRole("button", { name: "Send report" }).click();
  await op.waitForURL(ULID_PATH("requests"));
  const requestId = ULID_PATH("requests").exec(new URL(op.url()).pathname)?.[1] ?? "";
  await expect(op.getByRole("heading", { level: 1 })).toHaveText(title);
  await expect(op.getByTestId("req-status")).toHaveText("New");
  // the authority numbers it once the push is confirmed
  await expect(op.getByText(/^REQ-\d+$/)).toBeVisible({ timeout: 15_000 });

  // The manager triages it: New tab → the request → Accept → a work order for the technician.
  const manager = await openBrowserAs(browser, await w.admin.createInvite(w.manager.person_id));
  const mg = manager.page;
  await mg.goto("/requests");
  await expect(mg.getByRole("tab", { name: /^New/ })).toHaveAttribute("aria-selected", "true", {
    timeout: 20_000,
  });
  const row = mg.getByRole("tabpanel").getByRole("row").filter({ hasText: title });
  await expect(row).toHaveCount(1, { timeout: 15_000 });
  await expect(row).toContainText("Critical");
  await expect(row).toContainText("Operator r01");
  await row.getByRole("link", { name: title }).click();
  await expect(mg.getByTestId("req-status")).toHaveText("New");
  const bar = mg.getByTestId("req-actions");
  await bar.getByRole("button", { name: "Accept" }).click();
  await bar.getByLabel("Assignee").selectOption({ label: "Technician r01" });
  await bar.getByRole("button", { name: "Create work order" }).click();
  await mg.waitForURL(ULID_PATH("work-orders"));
  const workOrderId = ULID_PATH("work-orders").exec(new URL(mg.url()).pathname)?.[1] ?? "";
  await expect(mg.getByRole("heading", { level: 1 })).toHaveText(title);

  // The server's truth, through the emulated nodes of the same people.
  await expect
    .poll(
      async () => {
        await w.manager.syncOnce();
        const req = w.manager.get("request", requestId);
        return `${String(req?.fields.status)}/${String(req?.fields.work_order_id)}`;
      },
      { timeout: 15_000 },
    )
    .toBe(`accepted/${workOrderId}`);
  const wo = w.manager.get("work_order", workOrderId);
  expect(wo?.fields).toMatchObject({
    source_request_id: requestId,
    title,
    description: "Line 2 stopped at the transfer.",
    assignee_id: w.technician.person_id,
    priority: "critical",
    status: "open",
  });
  expect(String(wo?.fields.number)).toMatch(/^WO-\d+$/);
  expect(w.manager.get("request", requestId)?.fields.triaged_by).toBe(w.manager.person_id);

  // The technician's phone gets the work order; the operator sees the request accepted and not
  // the work order (it is not assigned to them).
  await syncAll([w.technician, w.operator]);
  expect(w.technician.get("work_order", workOrderId)?.fields.source_request_id).toBe(requestId);
  expect(w.operator.get("request", requestId)?.fields.status).toBe("accepted");
  expect(w.operator.get("work_order", workOrderId)).toBeUndefined();
  await op.reload();
  await expect(op.getByTestId("req-status")).toHaveText("Accepted", { timeout: 15_000 });

  await operator.context.close();
  await manager.context.close();
});

test("an anonymous report in Spanish, with a camera photo, reaches the triage list", async ({
  browser,
}) => {
  const w = world();
  const title = `Fuga de aceite ${Date.now().toString(36)}`;

  // No sign-in: a fresh browser profile on the public page.
  const anonymous = await openBrowser(browser);
  const page = anonymous.page;
  await page.goto("/report");
  await page.getByRole("button", { name: "Español" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Reportar un problema");
  await page.getByLabel("¿Qué falla?").fill(title);
  await page.getByLabel("Detalles").fill("Debajo de la prensa 3.");
  await page.getByLabel("¿La máquina está parada?").check();
  await page
    .getByLabel("Foto", { exact: false })
    .setInputFiles({ name: "fuga.png", mimeType: "image/png", buffer: PNG });
  await expect(page.getByTestId("report-photos").getByRole("listitem")).toHaveCount(1);
  await page.getByLabel("Su nombre").fill("Rosa");
  await page.getByLabel("Teléfono o correo").fill("555-0100");
  await page.getByRole("button", { name: "Enviar reporte" }).click();
  const sent = page.getByTestId("report-sent");
  await expect(sent).toContainText(/Enviado — REQ-\d+/);
  const number = /REQ-\d+/.exec((await sent.textContent()) ?? "")?.[0] ?? "";

  // The manager's triage list (English) has it under New.
  const manager = await openBrowserAs(browser, await w.admin.createInvite(w.manager.person_id));
  const mg = manager.page;
  await mg.goto("/requests");
  const row = mg.getByRole("tabpanel").getByRole("row").filter({ hasText: title });
  await expect(row).toHaveCount(1, { timeout: 15_000 });
  await expect(row).toContainText(number);
  await expect(row).toContainText("Rosa");
  await expect(row).toContainText("Critical");
  await row.getByRole("link", { name: title }).click();
  await expect(mg.getByTestId("req-reporter")).toContainText("without sign-in");
  await expect(mg.getByTestId("req-photos").getByRole("img")).toHaveCount(1);

  // The server's truth: reporter_id null, the photo linked and readable by the manager only.
  await w.manager.syncOnce();
  const req = w.manager.client.replica
    .states()
    .find((s) => s.entity === "request" && s.fields.title === title);
  expect(req?.fields).toMatchObject({
    number,
    reporter_id: null,
    reporter_name: "Rosa",
    reporter_contact: "555-0100",
    priority: "critical",
    status: "new",
    site_id: w.site_id,
  });
  const link = w.manager.client.replica
    .states()
    .find((s) => s.entity === "attachment_link" && s.fields.entity_id === req?.entity_id);
  const sha = String(link?.fields.blob_sha);
  expect((await w.manager.getBlob(sha)).status).toBe(200);
  expect((await w.operator.getBlob(sha)).status).toBe(404);
  await w.operator.syncOnce();
  expect(w.operator.get("request", req?.entity_id ?? "")).toBeUndefined();

  await anonymous.context.close();
  await manager.context.close();
});
