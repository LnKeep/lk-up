// Checks by moment (contracts §171, parts 8a and 8b), against the real server, in the smoke project with
// people of their own: a manager Mia, an operator Olga and a technician Tom, each in a phone-sized browser
// profile.
//
// 1. Mia turns on **Operator check** on a procedure with one Yes / No item, ticks **After washdown** and
//    **After a stop** under **When to ask**, saves, and picks the procedure in the machine's form. Olga
//    records that the machine stopped 20 minutes ago (the "Stopped at" field of the stop sheet) and that it
//    runs again; she scans: the tile **Check the machine** says «Check due: after a stop» — she checks,
//    Yes, Done, and the line is gone. **Washdown done** on the same scan says «Washdown recorded» and the
//    tile says «Check due: after washdown»; Tom's page of the machine shows it among the facts under
//    Operator check; Olga checks again and it is gone for both. The machine's History and the feed of the
//    scan show **Washdown done**. The server holds the washdown as a comment of kind `washdown` and no
//    work order, request or remark came of any of it. Mia's Today on the floor then counts both moments of
//    the machine, asked and on time, none missed (8b).
// 2. (8b) On a machine of its own Mia ticks **After a stop** and types **Count a check missed after 5 min**
//    on the procedure. The editor stamps `since` = now and a moment before it asks nothing, so the e2e then
//    back-dates `since` and writes the stop that ended 30 minutes ago itself: no check came in its 5 minutes,
//    so Mia's **Checks asked** row grows by one asked and one missed. Olga's scan says «Check due: after a
//    stop» for it (never «missed» — nothing on the floor says that word); she records a stop of 20 minutes
//    that ends now and checks at once: that moment is on time, the older one stays missed although her check
//    cleared the line. Real minutes are never waited for: the smallest N (5), a back-dated `since` and the
//    stop sheet's own «Stopped at». The row is read as a change from what it said before (the plant is shared
//    with scenario 1 and with earlier runs).

import { expect, type Page, test } from "@playwright/test";
import { openRow } from "./asset-rows.ts";
import {
  asset,
  browserFor,
  createPerson,
  nodeFor,
  PHONE,
  statesOf,
  usePilot,
} from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { scanByCode, waitForConfirmed, waitForRecord } from "./sync/browser.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("CTR", SMOKE_URL, SMOKE_ADMIN_FILE);
// The scenarios share the plant and the manager's one row of it (Checks asked): one after the other.
test.describe.configure({ mode: "serial" });

/** What a scan does: the machine's code into the Scan page's field opens it from a scan. */
async function scan(page: Page, assetId: string, code: string): Promise<void> {
  await waitForRecord(page, "asset", assetId);
  await scanByCode(page, code.toLowerCase());
  await expect(page).toHaveURL(new RegExp(`/assets/${assetId}\\?from=scan$`));
}

/** `minutes` ago on the browser's own clock, as the `datetime-local` field takes it. */
function minutesAgo(page: Page, minutes: number): Promise<string> {
  return page.evaluate((m) => {
    const d = new Date(Date.now() - m * 60_000);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }, minutes);
}

/** The figures of Mia's «Checks asked» row on her Home: asked, on time, missed; zeros while the row is hidden. */
async function checksAsked(page: Page): Promise<[number, number, number]> {
  await page.goto("/");
  await expect(page.getByTestId("home-floor")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("floor-checks")).toBeVisible();
  if ((await page.getByTestId("floor-checks-asked").count()) === 0) return [0, 0, 0];
  const text = (await page.getByTestId("floor-checks-asked-figures").textContent()) ?? "";
  const found = /^(\d+) · (\d+) on time · (\d+) missed$/.exec(text);
  if (!found) throw new Error(`unexpected Checks asked figures: ${text}`);
  return [Number(found[1]), Number(found[2]), Number(found[3])];
}

/** The check screen, answered Yes on its one item and sent. */
async function checkOnce(page: Page): Promise<void> {
  await page.getByTestId("scan-landing").getByTestId("landing-check").click();
  await expect(page.getByTestId("check-form")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("check-yes-guard").click();
  await page.getByTestId("check-done").click();
  await expect(page.getByTestId("check-saved")).toHaveText("Check saved · all Yes", {
    timeout: 20_000,
  });
}

test("a manager has the check asked after a washdown and after a stop; the operator's scan says «Check due» until someone checks, and Washdown done records the washdown", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = rig();
  const tag = p.tag;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const olgaId = await createPerson(p, `Olga ${tag}`, "operator");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const seeder = await nodeFor(p, miaId, `Mia ${tag} node`);
  const code = `${tag}-WSH`;
  const machine = `Filler ${tag}`;
  const title = `Start-up check ${tag}`;
  const t0 = Date.now();
  const filler = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, code),
  });
  // a procedure that is not yet an operator check: one Yes / No item
  const procedure = await seeder.write({
    entity: "procedure",
    kind: "create",
    payload: {
      created_at: t0,
      updated_at: t0,
      site_id: p.site_id,
      title,
      active: true,
      checklist: {
        version: 1,
        items: [{ id: "guard", label: "Guard intact?", kind: "pass_fail" }],
      },
    },
  });
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);

  const mia = await browserFor(browser, p, miaId, PHONE);
  const olga = await browserFor(browser, p, olgaId, PHONE);
  const tom = await browserFor(browser, p, tomId, PHONE);
  try {
    // Mia: the switch, the two moments, then the select on the machine's form.
    await waitForRecord(mia.page, "procedure", procedure.entity_id);
    await mia.page.goto(`/procedures/${procedure.entity_id}`);
    const procForm = mia.page.getByRole("form", { name: "Procedure" });
    const switchBox = procForm.getByLabel("Operator check");
    await expect(switchBox).not.toBeChecked({ timeout: 20_000 });
    // «When to ask» belongs to a check: it shows once the switch is on
    await expect(procForm.getByTestId("procedure-check-when")).toHaveCount(0);
    await switchBox.check();
    const when = procForm.getByTestId("procedure-check-when");
    await expect(when).toBeVisible();
    await expect(when).toContainText("When to ask");
    await expect(when.getByLabel("At shift start")).not.toBeChecked();
    await when.getByTestId("check-moment-washdown_done").check();
    await when.getByTestId("check-moment-after_stop").check();
    await procForm.getByRole("button", { name: "Save changes" }).click();
    await expect(procForm.getByText("Saved.")).toBeVisible({ timeout: 20_000 });
    await waitForConfirmed(mia.page);

    await waitForRecord(mia.page, "asset", filler.entity_id);
    await mia.page.goto(`/assets/${filler.entity_id}/edit`);
    const select = mia.page.getByTestId("asset-check-procedure");
    await expect(select.locator("option", { hasText: title })).toHaveCount(1, { timeout: 20_000 });
    await select.selectOption({ label: title });
    await mia.page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(mia.page).toHaveURL(new RegExp(`/assets/${filler.entity_id}$`), {
      timeout: 20_000,
    });
    await waitForConfirmed(mia.page);
    const configured = await statesOf(seeder);
    const checkWhen = configured.find(
      (s) => s.entity === "procedure" && s.entity_id === procedure.entity_id,
    )?.fields.check_when as { moments: string[]; since: number } | undefined;
    expect(checkWhen?.moments).toEqual(["washdown_done", "after_stop"]);
    expect(checkWhen?.since).toBeGreaterThanOrEqual(t0);

    // Olga: nothing is due yet — the tile has no line — then the machine stopped 20 minutes ago and
    // runs again (the stop sheet back-dates the start).
    await scan(olga.page, filler.entity_id, code);
    const landing = olga.page.getByTestId("scan-landing");
    const tile = landing.getByTestId("landing-check");
    await expect(tile).toBeVisible({ timeout: 30_000 });
    await expect(tile).toHaveAttribute("data-due", "false");
    await expect(landing.getByTestId("landing-check-due")).toHaveCount(0);
    // the check asks after a washdown, so there is a fourth tile
    await expect(landing.getByTestId("landing-actions")).toHaveAttribute("data-count", "4");
    await expect(landing.getByTestId("landing-washdown")).toHaveText("Washdown done");

    // contracts §183.2: on a phone the Downtime row is folded while the machine runs
    await openRow(olga.page, "downtime");
    const downtime = olga.page.getByTestId("downtime");
    await downtime.getByTestId("downtime-stop").click();
    const sheet = olga.page.getByTestId("downtime-sheet");
    await sheet.getByLabel("Stopped at").fill(await minutesAgo(olga.page, 20));
    await sheet.getByRole("button", { name: "Record the stop" }).click();
    await expect(downtime).toHaveAttribute("data-down", "true", { timeout: 20_000 });
    await downtime.getByTestId("downtime-running").click();
    await expect(downtime).toHaveAttribute("data-down", "false", { timeout: 20_000 });
    await waitForConfirmed(olga.page);

    // The stop lasted 20 minutes (15 or more): the tile says so, at once.
    const afterStop = landing.getByTestId("landing-check-due");
    await expect(afterStop).toHaveText("Check due: after a stop", { timeout: 20_000 });
    await expect(tile).toHaveAttribute("data-due", "true");
    await expect(tile).toContainText("Check the machine");

    // She checks it — Yes, Done — and the line is gone.
    await checkOnce(olga.page);
    await expect(olga.page).toHaveURL(new RegExp(`/assets/${filler.entity_id}\\?from=scan$`));
    await expect(landing.getByTestId("landing-check-due")).toHaveCount(0);
    await expect(tile).toHaveAttribute("data-due", "false");
    await expect(landing.getByTestId("landing-check-last")).toHaveText(
      new RegExp(`^Last: .+ · Olga ${tag} · all Yes$`),
    );
    await waitForConfirmed(olga.page);

    // Washdown done: «Washdown recorded», and the tile asks for a check again.
    await landing.getByTestId("landing-washdown").click();
    await expect(olga.page.getByTestId("washdown-saved")).toHaveText("Washdown recorded", {
      timeout: 20_000,
    });
    await expect(landing.getByTestId("landing-check-due")).toHaveText("Check due: after washdown");
    await expect(tile).toHaveAttribute("data-due", "true");
    // the story of the machine says it, for the operator too
    const row = landing.getByTestId("landing-feed").locator("[data-kind='washdown']");
    await expect(row).toHaveCount(1, { timeout: 20_000 });
    await expect(row).toContainText("Washdown done");
    await waitForConfirmed(olga.page);

    // The server holds the washdown as a comment of the machine, Olga's own — and nothing else:
    // no work order, no request, no remark.
    const states = await statesOf(seeder);
    const washdowns = states.filter(
      (s) =>
        s.entity === "comment" &&
        s.fields.entity === "asset" &&
        s.fields.entity_id === filler.entity_id &&
        s.fields.kind === "washdown",
    );
    expect(washdowns).toHaveLength(1);
    expect(washdowns[0]?.fields).toMatchObject({
      body: "Washdown done",
      by: olgaId,
      by_name: `Olga ${tag}`,
    });
    expect(
      states.filter(
        (s) =>
          (s.entity === "work_order" || s.entity === "request") &&
          s.fields.asset_id === filler.entity_id,
      ),
    ).toEqual([]);
    const stops = states.filter(
      (s) => s.entity === "downtime_event" && s.fields.asset_id === filler.entity_id,
    );
    expect(stops).toHaveLength(1);
    expect(stops[0]?.fields).toMatchObject({ reported_by: olgaId });
    expect(typeof stops[0]?.fields.ended_at).toBe("number");

    // Tom, a technician: the same line among the machine's facts, under Operator check.
    await waitForRecord(tom.page, "asset", filler.entity_id);
    await tom.page.goto(`/assets/${filler.entity_id}`);
    const due = tom.page.getByTestId("asset-check-due");
    await expect(due).toHaveText(/^Check due: after washdown · since .+$/, { timeout: 30_000 });
    await expect(tom.page.getByTestId("asset-check-procedure")).toContainText(title);
    // …and Washdown done in the machine's History and in the story on his scan, with her name
    await openRow(tom.page, "history");
    const washLine = tom.page.getByTestId("asset-history").locator("[data-kind='washdown']");
    await expect(washLine).toHaveCount(1, { timeout: 30_000 });
    await expect(washLine).toContainText("Washdown done");
    await expect(washLine).toContainText(`Olga ${tag}`);
    await scan(tom.page, filler.entity_id, code);
    const feedRow = tom.page
      .getByTestId("scan-landing")
      .getByTestId("landing-feed")
      .locator("[data-kind='washdown']");
    await expect(feedRow).toHaveCount(1, { timeout: 30_000 });
    await expect(feedRow).toContainText("Washdown done");
    await expect(feedRow).toContainText(`Olga ${tag}`);
    // …and the technician has the button on the scan too
    await expect(tom.page.getByTestId("scan-landing").getByTestId("landing-washdown")).toHaveText(
      "Washdown done",
    );

    // Olga checks again: the line is gone for her and, once it syncs, for Tom.
    await checkOnce(olga.page);
    await expect(landing.getByTestId("landing-check-due")).toHaveCount(0);
    await waitForConfirmed(olga.page);
    await tom.page.goto(`/assets/${filler.entity_id}`);
    await expect(tom.page.getByTestId("asset-check-last")).toBeVisible({ timeout: 30_000 });
    await expect(async () => {
      await tom.page.reload();
      await expect(tom.page.getByTestId("asset-check-procedure")).toBeVisible({ timeout: 10_000 });
      await expect(tom.page.getByTestId("asset-check-due")).toHaveCount(0);
      const checks = (await statesOf(seeder)).filter(
        (s) => s.entity === "inspection" && s.fields.asset_id === filler.entity_id,
      );
      expect(checks).toHaveLength(2);
    }).toPass({ timeout: 90_000, intervals: [1_000] });

    // 8b: Mia's Today on the floor counts the two moments of this machine — the stop's end and the
    // washdown — both answered in their hour, none missed (earlier runs of the plant may add theirs).
    await expect(async () => {
      const [asked, onTime, missed] = await checksAsked(mia.page);
      expect(asked).toBeGreaterThanOrEqual(2);
      expect(onTime).toBe(asked);
      expect(missed).toBe(0);
    }).toPass({ timeout: 60_000, intervals: [1_500] });
    await expect(mia.page.getByTestId("floor-checks-asked").locator("a")).toHaveCount(0);
  } finally {
    await mia.context.close();
    await olga.context.close();
    await tom.context.close();
  }
});

test("a manager counts a check missed after 5 minutes: the row grows by one asked and one missed, Olga's scan never says «missed», and her check in time is on time while the older moment stays missed", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = rig();
  const tag = p.tag;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const olgaId = await createPerson(p, `Olga ${tag}`, "operator");
  const seeder = await nodeFor(p, miaId, `Mia ${tag} node`);
  const code = `${tag}-MIX`;
  const machine = `Mixer ${tag}`;
  const title = `Mixer check ${tag}`;
  const t0 = Date.now();
  const procedure = await seeder.write({
    entity: "procedure",
    kind: "create",
    payload: {
      created_at: t0,
      updated_at: t0,
      site_id: p.site_id,
      title,
      active: true,
      operator_check: true,
      checklist: {
        version: 1,
        items: [{ id: "guard", label: "Guard intact?", kind: "pass_fail" }],
      },
    },
  });
  const mixer = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, code, { check_procedure_id: procedure.entity_id }),
  });
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);

  const mia = await browserFor(browser, p, miaId, PHONE);
  const olga = await browserFor(browser, p, olgaId, PHONE);
  try {
    // What the row says before this scenario adds anything (the machine is in Mia's replica, so what
    // came before it is too).
    await waitForRecord(mia.page, "asset", mixer.entity_id);
    await waitForRecord(mia.page, "procedure", procedure.entity_id);
    await waitForConfirmed(mia.page);
    const [asked0, onTime0, missed0] = await checksAsked(mia.page);

    // Mia: After a stop, and the minutes — the smallest N (5), typed in the box under the moments.
    await mia.page.goto(`/procedures/${procedure.entity_id}`);
    const form = mia.page.getByRole("form", { name: "Procedure" });
    await expect(form.getByLabel("Operator check")).toBeChecked({ timeout: 20_000 });
    const when = form.getByTestId("procedure-check-when");
    await expect(when.getByTestId("check-missed-min")).toHaveCount(0);
    await when.getByTestId("check-moment-after_stop").check();
    const minutes = when.getByTestId("check-missed-min");
    await expect(minutes).toHaveAttribute("placeholder", "60");
    await minutes.fill("5");
    await expect(when).toContainText("Count a check missed after");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(form.getByText("Saved.")).toBeVisible({ timeout: 20_000 });
    await waitForConfirmed(mia.page);
    const saved = (await statesOf(seeder)).find(
      (s) => s.entity === "procedure" && s.entity_id === procedure.entity_id,
    )?.fields.check_when as { moments: string[]; since: number; missed_min: number } | undefined;
    expect(saved?.moments).toEqual(["after_stop"]);
    expect(saved?.missed_min).toBe(5);
    expect(saved?.since).toBeGreaterThanOrEqual(t0);

    // The editor stamps `since` = now, and a moment before it asks nothing: back-date it by three hours
    // (a manager's own edit of the procedure) and write the stop that ended 30 minutes ago — an hour and
    // a quarter long. Nobody checked in its 5 minutes.
    await seeder.write({
      entity: "procedure",
      entity_id: procedure.entity_id,
      kind: "update",
      payload: {
        check_when: { moments: ["after_stop"], since: t0 - 3 * 3_600_000, missed_min: 5 },
      },
    });
    await seeder.write({
      entity: "downtime_event",
      kind: "create",
      payload: {
        site_id: p.site_id,
        asset_id: mixer.entity_id,
        started_at: Date.now() - 75 * 60_000,
        ended_at: Date.now() - 30 * 60_000,
        reason: "breakdown",
        reported_by: miaId,
      },
    });
    expect((await seeder.syncOnce()).push?.rejected ?? [], "the back-dating was refused").toEqual(
      [],
    );

    // Mia's Today: one more asked, one more missed.
    await expect(async () => {
      const [asked, onTime, missed] = await checksAsked(mia.page);
      expect([asked, onTime, missed]).toEqual([asked0 + 1, onTime0, missed0 + 1]);
    }).toPass({ timeout: 90_000, intervals: [1_500] });
    await expect(mia.page.getByTestId("floor-checks-asked")).toContainText("Checks asked");
    await expect(mia.page.getByTestId("floor-checks-asked").locator("a")).toHaveCount(0);

    // Olga's scan: the old moment is still unanswered, so the line is there — and no word «missed»
    // anywhere on a floor person's page.
    await scan(olga.page, mixer.entity_id, code);
    const landing = olga.page.getByTestId("scan-landing");
    const tile = landing.getByTestId("landing-check");
    await expect(tile).toBeVisible({ timeout: 30_000 });
    await expect(landing.getByTestId("landing-check-due")).toHaveText("Check due: after a stop", {
      timeout: 30_000,
    });
    await expect(landing).not.toContainText(/missed/i);

    // A stop of 20 minutes that ends now: its moment is asked afresh, and she checks at once.
    // contracts §183.2: on a phone the Downtime row is folded while the machine runs
    await openRow(olga.page, "downtime");
    const downtime = olga.page.getByTestId("downtime");
    await downtime.getByTestId("downtime-stop").click();
    const sheet = olga.page.getByTestId("downtime-sheet");
    await sheet.getByLabel("Stopped at").fill(await minutesAgo(olga.page, 20));
    await sheet.getByRole("button", { name: "Record the stop" }).click();
    await expect(downtime).toHaveAttribute("data-down", "true", { timeout: 20_000 });
    await downtime.getByTestId("downtime-running").click();
    await expect(downtime).toHaveAttribute("data-down", "false", { timeout: 20_000 });
    await waitForConfirmed(olga.page);
    await expect(landing.getByTestId("landing-check-due")).toHaveText("Check due: after a stop", {
      timeout: 20_000,
    });
    await checkOnce(olga.page);
    await expect(landing.getByTestId("landing-check-due")).toHaveCount(0);
    await expect(tile).toHaveAttribute("data-due", "false");
    await expect(landing).not.toContainText(/missed/i);
    await waitForConfirmed(olga.page);

    // Mia's Today: the new moment is on time, the old one stays missed though the check cleared the line.
    await expect(async () => {
      const [asked, onTime, missed] = await checksAsked(mia.page);
      expect([asked, onTime, missed]).toEqual([asked0 + 2, onTime0 + 1, missed0 + 1]);
    }).toPass({ timeout: 90_000, intervals: [1_500] });

    // Nothing waited and nothing was made of it: no work order, request or remark on the machine.
    const states = await statesOf(seeder);
    expect(
      states.filter(
        (s) =>
          (s.entity === "work_order" || s.entity === "request") &&
          s.fields.asset_id === mixer.entity_id,
      ),
    ).toEqual([]);
  } finally {
    await mia.context.close();
    await olga.context.close();
  }
});
