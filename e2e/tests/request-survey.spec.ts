// The requester's «Did it help?» (contracts §107) against the real smoke server and a fake SMTP
// server (§42's test mailer). In the app: an operator's request is accepted and its work order
// done on the manager's phone → the operator's bell asks «Did it help?» → No with a note → the
// manager's request page shows the answer and the follow-up request, which says where it comes
// from. By email: an anonymous `/report` with an email address → accepted and done → one mail with
// a link → a fresh browser without a session opens `/s/<token>` → Yes → thanks; the link again →
// «answered already». It points the smoke server's email channel at its own SMTP, so it is its own
// project after the other specs that do (playwright.config.ts), and its steps run serially.

import { existsSync, readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { type FakeSmtp, startFakeSmtp } from "./fake-smtp.ts";
import { adminCall, browserFor, createPerson, nodeFor, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForRecord } from "./sync/browser.ts";
import type { EmulatedNode } from "./sync/node.ts";
import type { SavedNode } from "./sync/stand.ts";
import { now } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("SRV", SMOKE_URL, SMOKE_ADMIN_FILE);

test.describe.configure({ mode: "serial" });

let smtp: FakeSmtp | null = null;

test.afterAll(async ({ request }) => {
  // the channel off again, whatever happened above (nothing to undo when the setup did not pair)
  if (!existsSync(SMOKE_ADMIN_FILE)) return;
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  await request.delete(`${SMOKE_URL}/api/admin/email`, {
    headers: { Authorization: `Bearer ${admin.token}` },
  });
  await smtp?.close();
});

/** The manager's phone accepts the request into a work order and finishes it. */
async function acceptAndFinish(
  phone: EmulatedNode,
  siteId: string,
  requestId: string,
  title: string,
): Promise<string> {
  const t = now();
  const wo = await phone.write({
    entity: "work_order",
    kind: "create",
    payload: {
      created_at: t,
      updated_at: t,
      site_id: siteId,
      title,
      type: "corrective",
      status: "open",
      source_request_id: requestId,
    },
  });
  await phone.write({
    entity: "request",
    entity_id: requestId,
    kind: "update",
    payload: { status: "accepted", work_order_id: wo.entity_id, updated_at: t },
  });
  for (const [from, to] of [
    ["open", "in_progress"],
    ["in_progress", "done"],
  ] as const) {
    const at = now();
    await phone.write({
      entity: "work_order",
      entity_id: wo.entity_id,
      kind: "update",
      payload: { status: to, updated_at: at, ...(to === "done" ? { closed_at: at } : {}) },
    });
    await phone.write({
      entity: "wo_status_transition",
      kind: "append",
      payload: {
        by: phone.person_id,
        at,
        work_order_id: wo.entity_id,
        from_status: from,
        to_status: to,
      },
    });
  }
  expect((await phone.syncOnce()).push?.rejected ?? [], "the manager's phone was refused").toEqual(
    [],
  );
  return wo.entity_id;
}

test("the bell asks the reporter; «No» with a note opens a follow-up the manager sees", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  const operatorId = await createPerson(p, `Olga ${p.tag}`, "operator");
  const managerId = await createPerson(p, `Mia ${p.tag}`, "manager");
  const title = `Belt squeals ${p.tag}`;

  // The operator reports on her phone; the manager accepts and finishes it on his.
  const olgaPhone = await nodeFor(p, operatorId, `Olga ${p.tag} phone`);
  const t = now();
  const req = await olgaPhone.write({
    entity: "request",
    kind: "create",
    payload: {
      created_at: t,
      updated_at: t,
      site_id: p.site_id,
      title,
      reporter_id: operatorId,
    },
  });
  expect((await olgaPhone.syncOnce()).push?.rejected ?? []).toEqual([]);
  const miaPhone = await nodeFor(p, managerId, `Mia ${p.tag} phone`);
  const wo = await acceptAndFinish(miaPhone, p.site_id, req.entity_id, title);

  const olga = await browserFor(browser, p, operatorId);
  const mia = await browserFor(browser, p, managerId);
  try {
    // The bell: the done notice asks; No → a note → Send → thanks.
    await olga.page.goto("/notifications");
    const card = olga.page.getByTestId("request-survey");
    await expect(card).toBeVisible({ timeout: 30_000 });
    await card.getByTestId("request-survey-no").click();
    await olga.page.getByTestId("request-survey-note").fill("Still squeals on the night shift");
    await olga.page.getByTestId("request-survey-send").click();
    await expect(olga.page.getByTestId("request-survey-thanks")).toHaveText(
      "Thank you. Maintenance will look at it again.",
    );

    // The manager: the request says what the requester answered and names the follow-up.
    await mia.page.goto(`/requests/${req.entity_id}`);
    await waitForRecord(mia.page, "request", req.entity_id);
    await expect(mia.page.getByTestId("request-survey-answer")).toHaveText(
      "Requester's answer: Did not help — Still squeals on the night shift",
      { timeout: 30_000 },
    );
    const followUp = mia.page.getByTestId("request-survey-follow-up");
    await expect(followUp).toBeVisible({ timeout: 30_000 });
    await followUp.click();
    await expect(mia.page.getByTestId("request-follow-up-of")).toContainText("Follow-up of");
    await expect(mia.page.getByTestId("request-follow-up-of")).toContainText(
      "the requester said it did not help.",
    );
    await expect(mia.page.getByTestId("request")).toContainText("Still squeals on the night shift");
    // the follow-up's work order link leads to the work order that did not help
    await mia.page.getByTestId("request-follow-up-of").getByRole("link").click();
    await expect(mia.page).toHaveURL(new RegExp(`/work-orders/${wo}$`));
  } finally {
    await olga.context.close();
    await mia.context.close();
  }
});

test("an anonymous report with an email gets one mailed link; the answer works once, without a session", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  smtp = await startFakeSmtp();
  await adminCall(p, "PUT", "/api/admin/email", {
    host: "127.0.0.1",
    port: smtp.port,
    security: "none",
    user: null,
    from_address: "cmms@plant.example",
    from_name: null,
  });
  const email = `rita.${p.tag.toLowerCase()}@example.com`;
  const title = `Light flickers ${p.tag}`;
  const reported = await p.stand.expect<{ request_id: string; number: string }>(
    "POST",
    "/api/report",
    { body: { title, site_id: p.site_id, name: "Rita", contact: email } },
  );
  const managerId = await createPerson(p, `Max ${p.tag}`, "manager");
  const phone = await nodeFor(p, managerId, `Max ${p.tag} phone`);
  await acceptAndFinish(phone, p.site_id, reported.request_id, title);

  // One mail, both languages, with the link.
  await expect
    .poll(() => smtp?.received.filter((m) => m.to.includes(email)).length, { timeout: 30_000 })
    .toBe(1);
  const message = smtp.received.find((m) => m.to.includes(email));
  // the fake SMTP joins two folded encoded-words of a long subject with a space: compare words
  expect(message?.subject.replace(/\s+/g, " ")).toBe("Did the fix help? / ¿Sirvió la reparación?");
  expect(message?.text).toContain(`Your request ${reported.number}`);
  const link = /(https?:\/\/\S+\/s\/[A-Za-z0-9_-]{43})/.exec(message?.text ?? "")?.[1];
  expect(link, message?.text).toBeTruthy();
  const path = new URL(link ?? "").pathname;

  const outside = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: SMOKE_URL });
  try {
    const page = await outside.newPage();
    await page.goto(path);
    await expect(page.getByTestId("survey-title")).toHaveText(title);
    await expect(page.getByTestId("survey")).toContainText(`Request ${reported.number}`);
    expect(await page.evaluate(() => localStorage.getItem("lkup.session_token"))).toBeNull();
    await page.getByTestId("survey-yes").click();
    await expect(page.getByTestId("survey-thanks")).toHaveText("Thank you for telling us.");
    // the link again: the thanks only, and the API refuses a second answer
    await page.reload();
    await expect(page.getByTestId("survey-thanks")).toHaveText("Thank you, you answered already.");
    const again = await outside.request.post(`/api/survey/${path.slice("/s/".length)}`, {
      data: { helped: false },
    });
    expect(again.status()).toBe(409);
    expect(await again.json()).toEqual({ error: "already_answered" });
    // an unknown link: the plain sentence
    await page.goto(`/s/${"x".repeat(43)}`);
    await expect(page.getByTestId("survey-inactive")).toHaveText("This link is no longer active.");
  } finally {
    await outside.close();
  }
});
