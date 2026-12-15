// The calendar link (contracts §158) against the real server, in the smoke project with people of
// its own. A manager's phone seeds a machine and two open work orders due in a few days: one for
// Tina the technician, one for somebody else. Tina's browser opens Settings → My notifications,
// presses Create calendar link and copies the address; the browser's own request context then
// reads it like a calendar app would (no header, no session): an iCalendar document with exactly
// one event, hers. Turning the link off makes the same address a 404.

import { expect, test } from "@playwright/test";
import { asset, browserFor, createPerson, nodeFor, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("CAL", SMOKE_URL, SMOKE_ADMIN_FILE);
const DAY = 86_400_000;

test("a technician creates her calendar link, a calendar app reads one event, and turning it off is a 404", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const managerId = await createPerson(p, `Cal manager ${p.tag}`, "manager");
  const techId = await createPerson(p, `Tina ${p.tag}`, "technician");
  const otherId = await createPerson(p, `Omar ${p.tag}`, "technician");
  const seeder = await nodeFor(p, managerId, `Cal manager ${p.tag} phone`);

  const code = `${p.tag}-CAL`.slice(0, 20);
  const machine = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, `Palletizer ${p.tag}`, code, { kind: "machine" }),
  });
  const mine = `Replace belt, drive; ${p.tag}`;
  const theirs = `Omar's job ${p.tag}`;
  for (const [title, assignee] of [
    [mine, techId],
    [theirs, otherId],
  ] as const) {
    await seeder.write({
      entity: "work_order",
      kind: "create",
      payload: {
        site_id: p.site_id,
        title,
        status: "open",
        priority: "high",
        type: "corrective",
        asset_id: machine.entity_id,
        assignee_id: assignee,
        due_at: Date.now() + 3 * DAY,
      },
    });
  }
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);

  const tina = await browserFor(browser, p, techId);
  try {
    await tina.page.goto("/settings/my-notifications");
    await expect(tina.page.getByTestId("calendar-link")).toBeVisible({ timeout: 20_000 });
    await tina.page.getByTestId("calendar-link-create").click();
    const field = tina.page.getByTestId("calendar-link-url");
    await expect(field).toBeVisible();
    const address = await field.inputValue();
    expect(address).toMatch(/\/api\/calendar\/lkup_[A-Za-z0-9_-]{43}\.ics$/);
    const path = new URL(address).pathname;

    // a calendar app: a plain GET of the address, no header, no session
    const read = await tina.page.request.get(path);
    expect(read.status()).toBe(200);
    expect(read.headers()["content-type"]).toContain("text/calendar");
    expect(read.headers()["cache-control"]).toBe("private, max-age=300");
    const body = await read.text();
    expect(body.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(body.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(body.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    expect(body).toContain("DTSTART;VALUE=DATE:");
    // the title's comma and semicolon are escaped; the other technician's order is not in it
    const unfolded = body.replace(/\r\n /g, "");
    expect(unfolded).toContain(`Replace belt\\, drive\\; ${p.tag}`);
    expect(unfolded).not.toContain("Omar");

    // afterwards the page only says the link is on, never the address
    await tina.page.getByTestId("calendar-link-done").click();
    await expect(tina.page.getByTestId("calendar-link-state")).toContainText("On since");
    await expect(tina.page.getByTestId("calendar-link-url")).toHaveCount(0);

    // turning it off ends it
    await tina.page.getByTestId("calendar-link-off").click();
    await tina.page.getByTestId("calendar-link-confirm-yes").click();
    await expect(tina.page.getByTestId("calendar-link-create")).toBeVisible();
    const gone = await tina.page.request.get(path);
    expect(gone.status()).toBe(404);
    expect(await gone.json()).toEqual({ error: "not_found" });
  } finally {
    await tina.context.close();
  }
});
