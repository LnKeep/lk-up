// The operator's check of a machine (contracts §170, part 7a), against the real server, in the smoke
// project with people of its own: a manager Mia, operators Olga and Omar and a technician Tom, each in a
// phone-sized browser profile.
//
// 1. Mia turns on **Operator check** on a procedure (two Yes / No items and a number 5–7) and picks it
//    in the machine's form. Olga scans the machine and sees a third tile, **Check the machine**; it
//    opens the one screen: Yes on the first item, No on the second, 6 bar — Done. The machine says
//    «Check saved · 1 No», the tile reads «Last: … · Olga … · 1 No», the server holds exactly one
//    `inspection` of hers with the three answers and nothing else was made (no request, no work
//    order). Omar's scan of the same machine shows the same line, and so does Tom's page of the
//    machine, which also has the **Check the machine** button.
// 2. A No becomes a remark (part 7b): Olga answers Yes on one item and No on another with a photo and a
//    few words; Tom has a remark with the item's words first on his scan and in his bell, the photo on
//    it, and the check as one row of the machine's story and a page of its own; Mia sees the check in
//    the History and Today on the floor counts it; the same No at the next check adds «Still no» to
//    the remark and makes no second one.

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
const rig = usePilot("OPC", SMOKE_URL, SMOKE_ADMIN_FILE);

const top = async (locator: ReturnType<Page["getByTestId"]>): Promise<number> =>
  (await locator.boundingBox())?.y ?? Number.NaN;

/** What a scan does: the machine's code into the Scan page's field opens it from a scan. */
async function scan(page: Page, assetId: string, code: string): Promise<void> {
  await waitForRecord(page, "asset", assetId);
  await scanByCode(page, code.toLowerCase());
  await expect(page).toHaveURL(new RegExp(`/assets/${assetId}\\?from=scan$`));
}

test("a manager makes a procedure the machine's check; an operator answers it on one screen from the scan and the others read «Last»", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = rig();
  const tag = p.tag;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const olgaId = await createPerson(p, `Olga ${tag}`, "operator");
  const omarId = await createPerson(p, `Omar ${tag}`, "operator");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const seeder = await nodeFor(p, miaId, `Mia ${tag} node`);
  const code = `${tag}-FIL`;
  const machine = `Filler ${tag}`;
  const title = `Start-up check ${tag}`;
  const t0 = Date.now();
  const filler = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, code),
  });
  // a procedure that is not yet an operator check: two Yes / No items and a number with limits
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
        items: [
          { id: "guard", label: "Guard intact?", kind: "pass_fail" },
          { id: "leak", label: "No oil on the floor?", kind: "pass_fail" },
          { id: "bar", label: "Air pressure", kind: "number", unit: "bar", min: 5, max: 7 },
        ],
      },
    },
  });
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);

  const mia = await browserFor(browser, p, miaId, PHONE);
  const olga = await browserFor(browser, p, olgaId, PHONE);
  const omar = await browserFor(browser, p, omarId, PHONE);
  const tom = await browserFor(browser, p, tomId, PHONE);
  try {
    // Mia: the switch on the procedure, then the select on the machine's form.
    await waitForRecord(mia.page, "procedure", procedure.entity_id);
    await mia.page.goto(`/procedures/${procedure.entity_id}`);
    const procForm = mia.page.getByRole("form", { name: "Procedure" });
    const switchBox = procForm.getByLabel("Operator check");
    await expect(switchBox).not.toBeChecked({ timeout: 20_000 });
    await switchBox.check();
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
    expect(
      configured.find((s) => s.entity === "procedure" && s.entity_id === procedure.entity_id)
        ?.fields,
    ).toMatchObject({ operator_check: true });
    expect(
      configured.find((s) => s.entity === "asset" && s.entity_id === filler.entity_id)?.fields,
    ).toMatchObject({ check_procedure_id: procedure.entity_id });

    // Olga: the third tile on the scan, no «Last» line yet, the one screen.
    await scan(olga.page, filler.entity_id, code);
    const landing = olga.page.getByTestId("scan-landing");
    await expect(landing).toHaveAttribute("data-role", "operator");
    const tile = landing.getByTestId("landing-check");
    await expect(tile).toBeVisible({ timeout: 30_000 });
    await expect(tile).toContainText("Check the machine");
    await expect(landing.getByTestId("landing-actions")).toHaveAttribute("data-count", "3");
    await expect(landing.getByTestId("landing-check-last")).toHaveCount(0);
    await tile.click();
    await expect(olga.page).toHaveURL(new RegExp(`/inspections/new\\?asset=${filler.entity_id}$`));
    await expect(
      olga.page.getByRole("heading", { level: 1, name: `Check: ${title}` }),
    ).toBeVisible();
    await expect(olga.page.getByTestId("check-target")).toContainText(machine);
    const done = olga.page.getByTestId("check-done");
    await expect(done).toBeDisabled();
    await expect(olga.page.getByTestId("check-hint")).toHaveText("Answer every item");
    await olga.page.getByTestId("check-yes-guard").click();
    await olga.page.getByTestId("check-no-leak").click();
    await olga.page.getByTestId("check-value-bar").fill("6");
    await expect(olga.page.getByTestId("check-out-bar")).toHaveCount(0);
    await expect(done).toBeEnabled();
    await done.click();

    // back on the machine: the saved line and the tile's «Last» line
    await expect(olga.page.getByTestId("check-saved")).toHaveText("Check saved · 1 No", {
      timeout: 20_000,
    });
    await expect(olga.page).toHaveURL(new RegExp(`/assets/${filler.entity_id}\\?from=scan$`));
    const last = olga.page.getByTestId("landing-check-last");
    await expect(last).toHaveText(new RegExp(`^Last: .+ · Olga ${tag} · 1 No$`));
    await waitForConfirmed(olga.page);

    // the server holds one check, hers, born complete
    const states = await statesOf(seeder);
    const checks = states.filter(
      (s) => s.entity === "inspection" && s.fields.asset_id === filler.entity_id,
    );
    expect(checks).toHaveLength(1);
    expect(checks[0]?.fields).toMatchObject({
      site_id: p.site_id,
      procedure_id: procedure.entity_id,
      title,
      version: 1,
      by: olgaId,
      by_name: `Olga ${tag}`,
    });
    // the No on «No oil on the floor?» is a remark to the mechanics (part 7b); nothing else came of it
    const remarks = states.filter(
      (s) => s.entity === "request" && s.fields.asset_id === filler.entity_id,
    );
    expect(remarks).toHaveLength(1);
    expect(remarks[0]?.fields).toMatchObject({
      kind: "remark",
      floor_only: false,
      status: "new",
      title: "No oil on the floor?",
      reporter_id: olgaId,
    });
    expect(checks[0]?.fields.answers).toEqual([
      { item_id: "guard", label: "Guard intact?", kind: "pass_fail", pass: true },
      {
        item_id: "leak",
        label: "No oil on the floor?",
        kind: "pass_fail",
        pass: false,
        remark_id: remarks[0]?.entity_id,
      },
      {
        item_id: "bar",
        label: "Air pressure",
        kind: "number",
        pass: true,
        value: 6,
        unit: "bar",
        min: 5,
        max: 7,
      },
    ]);
    expect(
      states.filter((s) => s.entity === "work_order" && s.fields.asset_id === filler.entity_id),
    ).toEqual([]);

    // Omar, a second operator, reads the same line on his scan (he holds no row of Olga's: the check
    // carries her name).
    await scan(omar.page, filler.entity_id, code);
    const omarLast = omar.page.getByTestId("scan-landing").getByTestId("landing-check-last");
    await expect(omarLast).toHaveText(await last.innerText(), { timeout: 30_000 });
    await expect(omarLast).toContainText(`Olga ${tag}`);

    // Tom, a technician: the same line among the machine's facts, and the button
    await waitForRecord(tom.page, "asset", filler.entity_id);
    await tom.page.goto(`/assets/${filler.entity_id}`);
    await expect(tom.page.getByTestId("asset-check-last")).toHaveText(await last.innerText(), {
      timeout: 30_000,
    });
    await expect(tom.page.getByTestId("asset-check-procedure")).toContainText(title);
    // (contracts §183.4: the fifth button, so in the bar's ⋯ on a phone)
    await tom.page.getByTestId("asset-more").click();
    await expect(tom.page.getByTestId("asset-more-sheet").getByTestId("asset-check")).toHaveText(
      "Check the machine",
    );
    await tom.page.keyboard.press("Escape");
    // …and the check in the machine's History, one line
    await openRow(tom.page, "history");
    await expect(tom.page.getByTestId("asset-history").locator("[data-kind='check']")).toHaveCount(
      1,
      { timeout: 30_000 },
    );
  } finally {
    await mia.context.close();
    await olga.context.close();
    await omar.context.close();
    await tom.context.close();
  }
});

// A pixel: the photo Olga takes of the leak (the camera is a file handed to the input).
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

test("a No becomes a remark: the mechanic has it with the item's words and the photo, the check shows in the story and the manager's day, and the same No next time adds «Still no» to it", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = rig();
  // Both scenarios run side by side on one site: this one's names and codes end in B.
  const tag = `${p.tag}B`;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const olgaId = await createPerson(p, `Olga ${tag}`, "operator");
  const seeder = await nodeFor(p, miaId, `Mia ${tag} node`);
  const code = `${tag}-CAP`;
  const machine = `Capper ${tag}`;
  const title = `Morning check ${tag}`;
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
        items: [
          { id: "guard", label: "Guard intact?", kind: "pass_fail" },
          { id: "leak", label: `No oil on the floor? ${tag}`, kind: "pass_fail" },
        ],
      },
    },
  });
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the procedure was refused").toEqual([]);
  const capper = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: { ...asset(p.site_id, machine, code), check_procedure_id: procedure.entity_id },
  });
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the machine was refused").toEqual([]);
  const words = `No oil on the floor? ${tag}`;

  const olga = await browserFor(browser, p, olgaId, PHONE);
  const tom = await browserFor(browser, p, tomId, PHONE);
  const mia = await browserFor(browser, p, miaId, PHONE);
  try {
    // Olga: Yes on the guard, No on the leak — with a photo and a few words — Done.
    await scan(olga.page, capper.entity_id, code);
    await olga.page.getByTestId("scan-landing").getByTestId("landing-check").click();
    await expect(olga.page.getByTestId("check-form")).toBeVisible({ timeout: 30_000 });
    // a Yes asks for nothing more
    await olga.page.getByTestId("check-yes-guard").click();
    await expect(olga.page.getByTestId("check-extra-guard")).toHaveCount(0);
    await olga.page.getByTestId("check-no-leak").click();
    const extra = olga.page.getByTestId("check-extra-leak");
    await expect(extra).toBeVisible();
    await expect(extra.getByTestId("check-still-leak")).toHaveCount(0);
    await extra
      .getByTestId("check-photo-leak")
      .setInputFiles({ name: "leak.png", mimeType: "image/png", buffer: PIXEL });
    await expect(extra.getByTestId("check-photo-name-leak")).toHaveText("leak.png");
    await extra.getByLabel(/What did you notice/).fill(`Puddle under the pump ${tag}`);
    await olga.page.getByTestId("check-done").click();
    await expect(olga.page.getByTestId("check-saved")).toHaveText("Check saved · 1 No", {
      timeout: 20_000,
    });
    await waitForConfirmed(olga.page);

    // the server holds one check and one remark of Olga's with the item's words and her own, the
    // photo linked to the remark, and the answer naming it
    const first = await statesOf(seeder);
    const remarks = first.filter(
      (s) => s.entity === "request" && s.fields.asset_id === capper.entity_id,
    );
    expect(remarks).toHaveLength(1);
    const remarkId = remarks[0]?.entity_id as string;
    expect(remarks[0]?.fields).toMatchObject({
      kind: "remark",
      floor_only: false,
      status: "new",
      title: words,
      description: `Puddle under the pump ${tag}`,
      reporter_id: olgaId,
      reporter_name: `Olga ${tag}`,
    });
    expect(
      first.filter(
        (s) =>
          s.entity === "attachment_link" &&
          s.fields.entity === "request" &&
          s.fields.entity_id === remarkId &&
          s.fields.kind === "photo",
      ),
    ).toHaveLength(1);
    const checks = first.filter(
      (s) => s.entity === "inspection" && s.fields.asset_id === capper.entity_id,
    );
    expect(checks).toHaveLength(1);
    const checkId = checks[0]?.entity_id as string;
    expect(checks[0]?.fields.answers).toEqual([
      { item_id: "guard", label: "Guard intact?", kind: "pass_fail", pass: true },
      { item_id: "leak", label: words, kind: "pass_fail", pass: false, remark_id: remarkId },
    ]);

    // Tom: the remark with the item's words first on the scan, above his own work; the bell; the photo
    await scan(tom.page, capper.entity_id, code);
    const tomLanding = tom.page.getByTestId("scan-landing");
    const list = tomLanding.getByTestId("landing-remarks");
    await expect(list).toContainText(words, { timeout: 30_000 });
    await expect(list).toContainText(`Olga ${tag}`);
    expect(await top(list)).toBeLessThan(await top(tomLanding.getByTestId("landing-mine")));
    // the story: the check, one row, to its page
    const row = tomLanding.getByTestId("landing-feed").locator("[data-kind='check']");
    await expect(row).toHaveCount(1, { timeout: 30_000 });
    await expect(row.getByTestId("feed-row-link")).toHaveText("Check · 1 No");
    await expect(row).toContainText(`Olga ${tag}`);
    await expect(row).toContainText(title);
    await tom.page.goto("/notifications");
    await expect(tom.page.getByTestId("notification-list")).toContainText(
      `Remark from Olga ${tag} on ${machine}: ${words}`,
      { timeout: 30_000 },
    );
    await tom.page.goto(`/requests/${remarkId}`);
    await expect(async () => {
      await tom.page.reload();
      await expect(tom.page.getByTestId("req-photos").locator("img.req-photos__img")).toHaveCount(
        1,
        { timeout: 10_000 },
      );
    }).toPass({ timeout: 90_000, intervals: [1_000] });

    // the check's page: who, the answers, the remark; no Remove for a mechanic
    await tom.page.goto(`/inspections/${checkId}`);
    await expect(tom.page.getByRole("heading", { level: 1, name: `Check: ${title}` })).toBeVisible({
      timeout: 20_000,
    });
    await expect(tom.page.getByTestId("check-by")).toHaveText(`Olga ${tag}`);
    await expect(tom.page.getByTestId("check-result")).toHaveText("1 No");
    await expect(tom.page.getByTestId("check-answer-guard")).toContainText("Yes");
    await expect(tom.page.getByTestId("check-answer-leak")).toContainText("No");
    const remarkLink = tom.page.getByTestId("check-remark-leak").getByRole("link");
    await expect(remarkLink).toHaveAttribute("href", `/requests/${remarkId}`);
    await expect(tom.page.getByTestId("check-remove")).toHaveCount(0);

    // Mia: the check in the machine's History, the page with Remove, and her Home counts it
    await waitForRecord(mia.page, "inspection", checkId);
    await mia.page.goto(`/assets/${capper.entity_id}`);
    await openRow(mia.page, "history");
    const line = mia.page
      .getByTestId("asset-history")
      .locator("[data-kind='check']")
      .filter({ hasText: title });
    await expect(line).toHaveCount(1, { timeout: 30_000 });
    await expect(line).toContainText(`Olga ${tag} · 1 No`);
    await line.getByRole("link", { name: title }).click();
    await expect(mia.page).toHaveURL(new RegExp(`/inspections/${checkId}$`));
    await expect(mia.page.getByTestId("check-remove")).toBeVisible({ timeout: 20_000 });
    await mia.page.goto("/");
    const block = mia.page.getByTestId("home-floor");
    await expect(block.getByRole("heading")).toHaveText("Today on the floor", { timeout: 30_000 });
    // the smoke site is shared with scenario 1's check: at least our one check with its one No
    const figures = block.getByTestId("floor-checks-figures");
    await expect(figures).toHaveText(/^\d+ done · \d+ No$/, { timeout: 30_000 });
    const [done, no] = ((await figures.innerText()).match(/\d+/g) ?? []).map(Number);
    expect(done).toBeGreaterThanOrEqual(1);
    expect(no).toBeGreaterThanOrEqual(1);
    await expect(block.getByTestId("floor-checks").getByRole("link")).toHaveCount(0);

    // Olga again, the same No: «Already reported», and the check adds to the remark — no second one
    await scan(olga.page, capper.entity_id, code);
    await olga.page.getByTestId("scan-landing").getByTestId("landing-check").click();
    await expect(olga.page.getByTestId("check-form")).toBeVisible({ timeout: 30_000 });
    await olga.page.getByTestId("check-yes-guard").click();
    await olga.page.getByTestId("check-no-leak").click();
    await expect(olga.page.getByTestId("check-still-leak")).toHaveText(
      "Already reported — this adds to it.",
      { timeout: 20_000 },
    );
    await olga.page.getByTestId("check-done").click();
    await expect(olga.page.getByTestId("check-saved")).toHaveText("Check saved · 1 No", {
      timeout: 20_000,
    });
    await waitForConfirmed(olga.page);
    const second = await statesOf(seeder);
    expect(
      second.filter((s) => s.entity === "request" && s.fields.asset_id === capper.entity_id),
    ).toHaveLength(1);
    const comments = second.filter(
      (s) => s.entity === "comment" && s.fields.entity_id === remarkId,
    );
    expect(comments).toHaveLength(1);
    expect(String(comments[0]?.fields.body)).toMatch(/^Still no — /);
    expect(comments[0]?.fields.kind ?? null).toBeNull();
    const twice = second.filter(
      (s) => s.entity === "inspection" && s.fields.asset_id === capper.entity_id,
    );
    expect(twice).toHaveLength(2);
    // both checks name the one remark
    for (const c of twice) {
      const leak = (c.fields.answers as Array<{ item_id: string; remark_id?: string }>).find(
        (a) => a.item_id === "leak",
      );
      expect(leak?.remark_id).toBe(remarkId);
    }
    // one notice for one remark: Mia's bell holds a single remark_new for it
    const notices = second.filter(
      (s) =>
        s.entity === "notification" &&
        s.fields.kind === "remark_new" &&
        s.fields.entity_id === remarkId,
    );
    expect(notices.length).toBeLessThanOrEqual(1);
    // Tom's story now lists both checks
    await scan(tom.page, capper.entity_id, code);
    await expect(
      tom.page
        .getByTestId("scan-landing")
        .getByTestId("landing-feed")
        .locator("[data-kind='check']"),
    ).toHaveCount(2, { timeout: 30_000 });
  } finally {
    await olga.context.close();
    await tom.context.close();
    await mia.context.close();
  }
});
