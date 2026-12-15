// The washdown crew (contracts §172, parts 9a and 9b), against the real server, in the smoke project with people
// of their own: a manager Mia, operators Wes and Olga and a technician Tom, each in a phone-sized browser profile.
//
// 1. Mia uses a procedure of four Yes / No items (Covers closed, Guards in place, Tags removed, Water off)
//    as **A washdown checklist** under **Operator check** (**When to ask** goes away) and picks it as the
//    **Washdown checklist** of a machine whose own check asks **After washdown**. Wes scans: **Washdown
//    done** shows the list's title and opens it; Yes, **No** on Guards in place, Yes, Yes — Done: «Washdown
//    recorded · 1 left». The server holds one run of his (kind `washdown`), the §171 comment 1 ms after it
//    and one remark to the mechanics, and no check. Olga's scan says «Check due: after washdown» and
//    **Washdown left** with Guards in place; Tom has the remark first on his scan and in his bell, taps
//    **Seen**: Olga's line reads «Seen by Tom» and stays; Tom taps **Fixed…** and the line is gone for
//    Olga. Olga checks the machine: the due line goes and «Last» is her check, not the run. The machine's
//    History has one **Washdown done** line, «Wes · 1 No».
// 2. (serial, after 1: its people and its machine) Mia makes a team with Wes a **Washdown crew** in
//    Settings → Teams (the list tags it) and gives a second machine the list. Wes's Home has **Scan a machine**
//    first and **My machines today**: the second machine «Not washed» above the first, «Washed … · Wes» (his
//    washdown of scenario 1); Olga's Home has none and keeps Report a problem first. Wes scans the second machine:
//    **Washdown done** is the first tile; he answers the list with one No — back on the Home the row reads «Washed …
//    · Wes · 1 left» and sits above the first. Mia's **Washdowns** row grew by «1 washed · 1 with a No» (read as a
//    change: the plant is shared with past runs, as §171 8b), Remarks by exactly one sent (the No is a remark and
//    counts once) and Checks by nothing (a run is no check).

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
const rig = usePilot("WDC", SMOKE_URL, SMOKE_ADMIN_FILE);
test.describe.configure({ mode: "serial" });

/** What scenario 1 leaves for scenario 2: its people, its machine (washed today by Wes) and its list. */
interface Scenario1 {
  miaId: string;
  wesId: string;
  olgaId: string;
  filler: { id: string; name: string };
  listId: string;
  listTitle: string;
}
let scenario1: Scenario1 | null = null;

const top = async (locator: ReturnType<Page["getByTestId"]>): Promise<number> =>
  (await locator.boundingBox())?.y ?? Number.NaN;

/** What a scan does: the machine's code into the Scan page's field opens it from a scan. */
async function scan(page: Page, assetId: string, code: string): Promise<void> {
  await waitForRecord(page, "asset", assetId);
  await scanByCode(page, code.toLowerCase());
  await expect(page).toHaveURL(new RegExp(`/assets/${assetId}\\?from=scan$`));
}

test("a manager uses a procedure as a washdown checklist; an operator answers it on Washdown done with one No: the mechanics get the remark, every scan says what was left until a mechanic fixes it", async ({
  browser,
}) => {
  test.setTimeout(420_000);
  const p = rig();
  const tag = p.tag;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const wesId = await createPerson(p, `Wes ${tag}`, "operator");
  const olgaId = await createPerson(p, `Olga ${tag}`, "operator");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const seeder = await nodeFor(p, miaId, `Mia ${tag} node`);
  const code = `${tag}-WDC`;
  const machine = `Filler ${tag}`;
  const checkTitle = `Start-up check ${tag}`;
  const listTitle = `Washdown checklist ${tag}`;
  const guards = "Guards in place";
  const t0 = Date.now();
  // the machine's own check: one Yes / No item, asked after a washdown
  const check = await seeder.write({
    entity: "procedure",
    kind: "create",
    payload: {
      created_at: t0,
      updated_at: t0,
      site_id: p.site_id,
      title: checkTitle,
      active: true,
      operator_check: true,
      check_when: { moments: ["washdown_done"], since: t0 },
      checklist: {
        version: 1,
        items: [{ id: "guard", label: "Guard intact?", kind: "pass_fail" }],
      },
    },
  });
  // the crew's list, not yet marked as one: four Yes / No items
  const list = await seeder.write({
    entity: "procedure",
    kind: "create",
    payload: {
      created_at: t0,
      updated_at: t0,
      site_id: p.site_id,
      title: listTitle,
      active: true,
      checklist: {
        version: 1,
        items: [
          { id: "covers", label: "Covers closed", kind: "pass_fail" },
          { id: "guards", label: guards, kind: "pass_fail" },
          { id: "tags", label: "Tags removed", kind: "pass_fail" },
          { id: "water", label: "Water off", kind: "pass_fail" },
        ],
      },
    },
  });
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the procedures were refused").toEqual([]);
  const filler = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, code, { check_procedure_id: check.entity_id }),
  });
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the machine was refused").toEqual([]);

  const mia = await browserFor(browser, p, miaId, PHONE);
  const wes = await browserFor(browser, p, wesId, PHONE);
  const olga = await browserFor(browser, p, olgaId, PHONE);
  const tom = await browserFor(browser, p, tomId, PHONE);
  try {
    // Mia: the switch, then «Use it as» a washdown checklist (When to ask goes away) — then the machine's form.
    await waitForRecord(mia.page, "procedure", list.entity_id);
    await mia.page.goto(`/procedures/${list.entity_id}`);
    const procForm = mia.page.getByRole("form", { name: "Procedure" });
    const switchBox = procForm.getByLabel("Operator check");
    await expect(switchBox).not.toBeChecked({ timeout: 20_000 });
    await expect(procForm.getByTestId("procedure-check-kind")).toHaveCount(0);
    await switchBox.check();
    const kind = procForm.getByTestId("procedure-check-kind");
    await expect(kind).toBeVisible();
    await expect(kind).toContainText("Use it as");
    await expect(kind.getByTestId("check-kind-check")).toBeChecked();
    await expect(procForm.getByTestId("procedure-check-when")).toBeVisible();
    await kind.getByTestId("check-kind-washdown").check();
    await expect(procForm.getByTestId("procedure-check-when")).toHaveCount(0);
    await expect(kind).toContainText(
      "The crew answers it at the machine on Washdown done. Every No goes to the mechanics as a remark.",
    );
    await procForm.getByRole("button", { name: "Save changes" }).click();
    await expect(procForm.getByText("Saved.")).toBeVisible({ timeout: 20_000 });
    await waitForConfirmed(mia.page);

    await waitForRecord(mia.page, "asset", filler.entity_id);
    await mia.page.goto(`/assets/${filler.entity_id}/edit`);
    const checkSelect = mia.page.getByTestId("asset-check-procedure");
    const listSelect = mia.page.getByTestId("asset-washdown-procedure");
    await expect(listSelect.locator("option", { hasText: listTitle })).toHaveCount(1, {
      timeout: 20_000,
    });
    // the Operator check select does not offer the list, and this one does not offer the check
    await expect(checkSelect.locator("option", { hasText: listTitle })).toHaveCount(0);
    await expect(listSelect.locator("option", { hasText: checkTitle })).toHaveCount(0);
    await listSelect.selectOption({ label: listTitle });
    await mia.page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(mia.page).toHaveURL(new RegExp(`/assets/${filler.entity_id}$`), {
      timeout: 20_000,
    });
    await waitForConfirmed(mia.page);
    const configured = await statesOf(seeder);
    expect(
      configured.find((s) => s.entity === "procedure" && s.entity_id === list.entity_id)?.fields,
    ).toMatchObject({ operator_check: true, check_kind: "washdown" });
    expect(
      configured.find((s) => s.entity === "asset" && s.entity_id === filler.entity_id)?.fields,
    ).toMatchObject({ check_procedure_id: check.entity_id, washdown_procedure_id: list.entity_id });

    // Wes: Washdown done shows the list's title and opens it.
    await scan(wes.page, filler.entity_id, code);
    const landing = wes.page.getByTestId("scan-landing");
    const tile = landing.getByTestId("landing-washdown");
    await expect(tile).toBeVisible({ timeout: 30_000 });
    await expect(tile).toContainText("Washdown done");
    await expect(tile.getByTestId("landing-washdown-list")).toHaveText(listTitle);
    await expect(landing.getByTestId("washdown-left")).toHaveCount(0);
    await tile.click();
    await expect(wes.page).toHaveURL(
      new RegExp(`/inspections/new\\?asset=${filler.entity_id}&kind=washdown$`),
    );
    await expect(
      wes.page.getByRole("heading", { level: 1, name: `Washdown: ${listTitle}` }),
    ).toBeVisible({ timeout: 20_000 });
    const done = wes.page.getByTestId("check-done");
    await expect(done).toBeDisabled();
    await wes.page.getByTestId("check-yes-covers").click();
    await wes.page.getByTestId("check-no-guards").click();
    await wes.page.getByTestId("check-yes-tags").click();
    await wes.page.getByTestId("check-yes-water").click();
    await expect(done).toBeEnabled();
    await done.click();

    // back on the machine: «Washdown recorded · 1 left», the due line at once, and what is left
    await expect(wes.page.getByTestId("washdown-saved")).toHaveText("Washdown recorded · 1 left", {
      timeout: 20_000,
    });
    await expect(wes.page).toHaveURL(new RegExp(`/assets/${filler.entity_id}\\?from=scan$`));
    await expect(landing.getByTestId("landing-check-due")).toHaveText("Check due: after washdown");
    await expect(landing.getByTestId("landing-check-last")).toHaveCount(0);
    await expect(landing.getByTestId("washdown-left")).toContainText(guards);
    await waitForConfirmed(wes.page);

    // The server: one run of his, the §171 comment 1 ms after it, one remark — and no check.
    const first = await statesOf(seeder);
    const onMachine = (entity: string) =>
      first.filter((s) => s.entity === entity && s.fields.asset_id === filler.entity_id);
    const inspections = onMachine("inspection");
    expect(inspections).toHaveLength(1);
    const run = inspections[0];
    expect(run?.fields).toMatchObject({
      kind: "washdown",
      site_id: p.site_id,
      procedure_id: list.entity_id,
      title: listTitle,
      by: wesId,
      by_name: `Wes ${tag}`,
    });
    const remarks = onMachine("request");
    expect(remarks).toHaveLength(1);
    const remarkId = remarks[0]?.entity_id as string;
    expect(remarks[0]?.fields).toMatchObject({
      kind: "remark",
      floor_only: false,
      status: "new",
      title: guards,
      description: `From the washdown checklist «${listTitle}»`,
      reporter_id: wesId,
      reporter_name: `Wes ${tag}`,
    });
    expect(run?.fields.answers).toEqual([
      { item_id: "covers", label: "Covers closed", kind: "pass_fail", pass: true },
      { item_id: "guards", label: guards, kind: "pass_fail", pass: false, remark_id: remarkId },
      { item_id: "tags", label: "Tags removed", kind: "pass_fail", pass: true },
      { item_id: "water", label: "Water off", kind: "pass_fail", pass: true },
    ]);
    const washdowns = first.filter(
      (s) =>
        s.entity === "comment" &&
        s.fields.entity === "asset" &&
        s.fields.entity_id === filler.entity_id &&
        s.fields.kind === "washdown",
    );
    expect(washdowns).toHaveLength(1);
    expect(washdowns[0]?.fields).toMatchObject({
      body: "Washdown done",
      by: wesId,
      by_name: `Wes ${tag}`,
    });
    expect(Number(washdowns[0]?.fields.at)).toBe(Number(run?.fields.at) + 1);

    // Olga: the washdown asks for her check, and the line says what was left — for the operator too.
    await waitForRecord(olga.page, "request", remarkId);
    await scan(olga.page, filler.entity_id, code);
    const olgaLanding = olga.page.getByTestId("scan-landing");
    await expect(olgaLanding.getByTestId("landing-check-due")).toHaveText(
      "Check due: after washdown",
      { timeout: 30_000 },
    );
    const left = olgaLanding.getByTestId("washdown-left");
    await expect(left).toBeVisible({ timeout: 30_000 });
    await expect(left).toContainText("Washdown left");
    await expect(left.getByTestId("washdown-left-item")).toHaveText(guards);
    await expect(left.getByTestId("washdown-left-item")).toHaveAttribute(
      "href",
      `/requests/${remarkId}`,
    );
    await expect(left.getByTestId("washdown-left-answer")).toHaveCount(0);
    // the line sits above the tiles, and the story has one row for the washdown, with the count
    expect(await top(left)).toBeLessThan(await top(olgaLanding.getByTestId("landing-actions")));
    const feedRow = olgaLanding.getByTestId("landing-feed").locator("[data-kind='washdown']");
    await expect(feedRow).toHaveCount(1, { timeout: 30_000 });
    await expect(feedRow).toContainText(`Wes ${tag}`);
    await expect(feedRow).toContainText("1 No");

    // Tom: the remark with the item's words first on his scan (above his own work) and in his bell.
    await waitForRecord(tom.page, "request", remarkId);
    await scan(tom.page, filler.entity_id, code);
    const tomLanding = tom.page.getByTestId("scan-landing");
    const remarkList = tomLanding.getByTestId("landing-remarks");
    await expect(remarkList).toContainText(guards, { timeout: 30_000 });
    await expect(remarkList).toContainText(`Wes ${tag}`);
    expect(await top(remarkList)).toBeLessThan(await top(tomLanding.getByTestId("landing-mine")));
    // and he sees the same line of what was left
    await expect(tomLanding.getByTestId("washdown-left")).toContainText(guards);
    await tom.page.goto("/notifications");
    await expect(tom.page.getByTestId("notification-list")).toContainText(
      `Remark from Wes ${tag} on ${machine}: ${guards}`,
      { timeout: 30_000 },
    );

    // Tom taps Seen: Olga's line reads «Seen by Tom» — and stays (a guard seen is not a guard back on).
    await scan(tom.page, filler.entity_id, code);
    const row = tomLanding
      .getByTestId("landing-remarks")
      .getByTestId("landing-remark-row")
      .filter({ hasText: guards });
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.getByTestId("landing-remark-seen").click();
    await expect(row.getByTestId("landing-remark-answer")).toContainText(`Seen by Tom ${tag} · `, {
      timeout: 20_000,
    });
    await waitForConfirmed(tom.page);
    await expect(async () => {
      await olga.page.reload();
      await expect(olga.page.getByTestId("washdown-left-answer")).toContainText(
        `Seen by Tom ${tag} · `,
        { timeout: 10_000 },
      );
    }).toPass({ timeout: 90_000, intervals: [1_000] });
    await expect(olga.page.getByTestId("washdown-left")).toContainText(guards);

    // Tom taps Fixed…: 15 minutes, Confirm — the remark is a done quick fix and the line is gone for Olga.
    await row.getByTestId("landing-remark-fixed").click();
    const sheet = tom.page.getByTestId("remark-fixed-sheet");
    await sheet.getByTestId("remark-fixed-min-15").click();
    await sheet.getByTestId("remark-fixed-text").fill(`guard back on ${tag}`);
    await sheet.getByTestId("remark-fixed-confirm").click();
    await expect(tom.page.getByTestId("landing-remark-fixed-saved")).toHaveText(
      "Fixed — work order saved",
      { timeout: 20_000 },
    );
    await waitForConfirmed(tom.page);
    await expect(async () => {
      await olga.page.reload();
      await expect(olga.page.getByTestId("scan-landing")).toBeVisible({ timeout: 10_000 });
      await expect(olga.page.getByTestId("washdown-left")).toHaveCount(0);
    }).toPass({ timeout: 90_000, intervals: [1_000] });
    // …though the due line is still there: only a check clears it
    await expect(olga.page.getByTestId("landing-check-due")).toHaveText(
      "Check due: after washdown",
    );

    // Olga checks the machine: the due line goes, «Last» is her check (the run is none).
    await olga.page.getByTestId("scan-landing").getByTestId("landing-check").click();
    await expect(olga.page.getByTestId("check-form")).toBeVisible({ timeout: 30_000 });
    await olga.page.getByTestId("check-yes-guard").click();
    await olga.page.getByTestId("check-done").click();
    await expect(olga.page.getByTestId("check-saved")).toHaveText("Check saved · all Yes", {
      timeout: 20_000,
    });
    await expect(olga.page.getByTestId("landing-check-due")).toHaveCount(0);
    await expect(olga.page.getByTestId("landing-check-last")).toHaveText(
      new RegExp(`^Last: .+ · Olga ${tag} · all Yes$`),
    );
    await waitForConfirmed(olga.page);

    // The History: one Washdown done line for the washdown, «Wes · 1 No», to the run's page.
    await waitForRecord(mia.page, "inspection", run?.entity_id as string);
    await mia.page.goto(`/assets/${filler.entity_id}`);
    await openRow(mia.page, "history");
    const line = mia.page.getByTestId("asset-history").locator("[data-kind='washdown']");
    await expect(line).toHaveCount(1, { timeout: 30_000 });
    await expect(line).toContainText("Washdown done");
    await expect(line).toContainText(`Wes ${tag} · 1 No`);
    await line.getByRole("link").click();
    await expect(mia.page).toHaveURL(new RegExp(`/inspections/${run?.entity_id}$`));
    await expect(
      mia.page.getByRole("heading", { level: 1, name: `Washdown: ${listTitle}` }),
    ).toBeVisible({ timeout: 20_000 });
    await expect(mia.page.getByTestId("check-result")).toHaveText("1 No");
    await expect(mia.page.getByTestId("check-by")).toHaveText(`Wes ${tag}`);
    scenario1 = {
      miaId,
      wesId,
      olgaId,
      filler: { id: filler.entity_id, name: machine },
      listId: list.entity_id,
      listTitle,
    };
  } finally {
    await mia.context.close();
    await wes.context.close();
    await olga.context.close();
    await tom.context.close();
  }
});

/**
 * The figures of Mia's Home: washdowns washed, with a No, the remarks sent and the checks done; zeros while the
 * Washdowns row is hidden — `known`: the row must be there (a washdown of today is known to exist), so the replica
 * is waited for instead of read half-loaded.
 */
async function floorFigures(
  page: Page,
  known = false,
): Promise<{
  washed: number;
  withNo: number;
  sent: number;
  checks: number;
  checksNo: number;
}> {
  await page.goto("/");
  await expect(page.getByTestId("home-floor")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("floor-checks")).toBeVisible();
  if (known) await expect(page.getByTestId("floor-washdowns")).toBeVisible({ timeout: 30_000 });
  let washed = 0;
  let withNo = 0;
  if ((await page.getByTestId("floor-washdowns").count()) > 0) {
    const text = (await page.getByTestId("floor-washdowns-figures").textContent()) ?? "";
    const found = /^(\d+) washed · (\d+) with a No$/.exec(text);
    if (!found) throw new Error(`unexpected Washdowns figures: ${text}`);
    washed = Number(found[1]);
    withNo = Number(found[2]);
  }
  const remarks = (await page.getByTestId("floor-remarks").textContent()) ?? "";
  const sent = /(\d+) sent/.exec(remarks);
  const checks = (await page.getByTestId("floor-checks-figures").textContent()) ?? "";
  const done = /^(\d+) done · (\d+) No$/.exec(checks);
  if (!sent || !done) throw new Error(`unexpected floor figures: ${remarks} / ${checks}`);
  return {
    washed,
    withNo,
    sent: Number(sent[1]),
    checks: Number(done[1]),
    checksNo: Number(done[2]),
  };
}

test("a manager marks a team the Washdown crew: its member's Home lists the machines with a washdown checklist and what was washed today, the washer's scan starts with Washdown done, and the manager counts the washdowns", async ({
  browser,
}) => {
  test.setTimeout(420_000);
  const p = rig();
  const tag = p.tag;
  if (scenario1 === null) throw new Error("scenario 1 left nothing to build on");
  const { miaId, wesId, olgaId, filler, listId, listTitle } = scenario1;
  const seeder = await nodeFor(p, miaId, `Mia ${tag} node 2`);
  const code = `${tag}-CAP`;
  const capper = `Capper ${tag}`;
  const teamName = `Washdown ${tag}`;
  const guards = "Guards in place";
  // the second machine, with the first scenario's list (Mia gives it in the machine's form, as scenario 1 showed)
  const second = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, capper, code, { washdown_procedure_id: listId }),
  });
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the second machine was refused").toEqual(
    [],
  );

  const mia = await browserFor(browser, p, miaId, PHONE);
  const wes = await browserFor(browser, p, wesId, PHONE);
  const olga = await browserFor(browser, p, olgaId, PHONE);
  try {
    // Mia's Today before this scenario adds anything (it reads as a change: the plant is shared).
    await waitForRecord(mia.page, "asset", second.entity_id);
    await waitForConfirmed(mia.page);
    const before = await floorFigures(mia.page, true);
    expect(before.washed).toBeGreaterThanOrEqual(1); // scenario 1's washdown, today
    expect(before.withNo).toBeGreaterThanOrEqual(1);

    // Mia: Settings → Teams → New team, Wes a member, the switch Washdown crew.
    await mia.page.goto("/settings/teams");
    await mia.page.getByTestId("team-new").click();
    const form = mia.page.getByTestId("team-form");
    await form.getByTestId("team-name").fill(teamName);
    await form.getByTestId("team-scope").selectOption(p.site_id);
    await form
      .getByTestId("team-members")
      .getByLabel(`Wes ${tag}`, { exact: true })
      .check({ timeout: 20_000 });
    const crewSwitch = form.getByTestId("team-washdown");
    await expect(crewSwitch).not.toBeChecked();
    await expect(form).toContainText(
      "Its members' Home lists the machines with a washdown checklist and what was washed today.",
    );
    await crewSwitch.check();
    await form.getByTestId("team-save").click();
    await expect(mia.page.getByTestId("team-form")).toHaveCount(0, { timeout: 20_000 });
    await waitForConfirmed(mia.page);
    const row = mia.page.getByTestId("teams").locator("tr", { hasText: teamName });
    await expect(row.getByTestId("team-crew-tag")).toContainText("Washdown crew", {
      timeout: 20_000,
    });
    const crew = (await statesOf(seeder)).find(
      (s) => s.entity === "team" && s.fields.name === teamName,
    );
    expect(crew?.fields).toMatchObject({
      kind: "washdown",
      site_id: p.site_id,
      member_ids: [wesId],
    });

    // Wes's Home: Scan a machine first; My machines today — the second machine not washed, above the first.
    await waitForRecord(wes.page, "team", crew?.entity_id as string);
    await waitForRecord(wes.page, "asset", second.entity_id);
    await wes.page.goto("/");
    const tiles = wes.page.getByTestId("home-actions").getByRole("link");
    await expect(tiles.first()).toHaveText("Scan a machine", { timeout: 30_000 });
    await expect(tiles.nth(1)).toHaveText("Report a problem");
    const section = wes.page.getByTestId("machines-today");
    await expect(section).toBeVisible({ timeout: 30_000 });
    await expect(section.getByRole("heading", { name: "My machines today" })).toBeVisible();
    const secondRow = section.locator(`[data-asset-id="${second.entity_id}"]`);
    const firstRow = section.locator(`[data-asset-id="${filler.id}"]`);
    await expect(secondRow).toBeVisible({ timeout: 30_000 });
    await expect(secondRow).toHaveAttribute("data-state", "not-washed");
    await expect(secondRow.getByTestId("machine-today-state")).toHaveText("Not washed");
    await expect(secondRow).toContainText(capper);
    await expect(firstRow).toHaveAttribute("data-state", "washed");
    await expect(firstRow.getByTestId("machine-today-state")).toHaveText(
      new RegExp(`^Washed \\d{2}:\\d{2} · Wes ${tag}$`),
    );
    expect(await top(secondRow)).toBeLessThan(await top(firstRow));
    // above My requests
    expect(await top(section)).toBeLessThan(await top(wes.page.getByTestId("my-requests")));
    await expect(section.getByTestId("machines-today-count")).toHaveText(/^\d+ of \d+ washed$/);

    // Olga is in no crew: her Home is as before.
    await olga.page.goto("/");
    await expect(olga.page.getByTestId("my-requests")).toBeVisible({ timeout: 30_000 });
    await waitForConfirmed(olga.page);
    await expect(olga.page.getByTestId("machines-today")).toHaveCount(0);
    await expect(olga.page.getByTestId("home-actions").getByRole("link").first()).toHaveText(
      "Report a problem",
    );

    // Wes scans the second machine: Washdown done is the first tile; the list, one No.
    await scan(wes.page, second.entity_id, code);
    const landing = wes.page.getByTestId("scan-landing");
    await expect(landing.getByTestId("landing-washdown")).toBeVisible({ timeout: 30_000 });
    const order = await landing
      .getByTestId("landing-actions")
      .locator("> *")
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
    expect(order[0]).toBe("landing-washdown");
    await expect(landing.getByTestId("landing-washdown-list")).toHaveText(listTitle);
    await landing.getByTestId("landing-washdown").click();
    await expect(
      wes.page.getByRole("heading", { level: 1, name: `Washdown: ${listTitle}` }),
    ).toBeVisible({ timeout: 20_000 });
    await wes.page.getByTestId("check-yes-covers").click();
    await wes.page.getByTestId("check-no-guards").click();
    await wes.page.getByTestId("check-yes-tags").click();
    await wes.page.getByTestId("check-yes-water").click();
    await wes.page.getByTestId("check-done").click();
    await expect(wes.page.getByTestId("washdown-saved")).toHaveText("Washdown recorded · 1 left", {
      timeout: 20_000,
    });
    await waitForConfirmed(wes.page);

    // Back on Wes's Home: the second machine washed, with one left, and now above the first (washed, nothing left).
    await wes.page.goto("/");
    await expect(secondRow).toHaveAttribute("data-state", "left", { timeout: 30_000 });
    await expect(secondRow.getByTestId("machine-today-state")).toHaveText(
      new RegExp(`^Washed \\d{2}:\\d{2} · Wes ${tag} · 1 left$`),
    );
    await expect(firstRow).toHaveAttribute("data-state", "washed");
    expect(await top(secondRow)).toBeLessThan(await top(firstRow));
    await secondRow.getByRole("link").click();
    await expect(wes.page).toHaveURL(new RegExp(`/assets/${second.entity_id}\\?from=scan$`));
    await expect(wes.page.getByTestId("washdown-left")).toContainText(guards, { timeout: 20_000 });

    // The server: one washdown comment, one run with a No and one remark on the second machine.
    const states = await statesOf(seeder);
    const onSecond = (entity: string) =>
      states.filter((s) => s.entity === entity && s.fields.asset_id === second.entity_id);
    expect(onSecond("inspection")).toHaveLength(1);
    expect(onSecond("request")).toHaveLength(1);

    // Mia's Today: one more washed, one more with a No; the No is a remark and counts once; Checks is as it was.
    await expect(async () => {
      const after = await floorFigures(mia.page);
      expect(after).toEqual({
        washed: before.washed + 1,
        withNo: before.withNo + 1,
        sent: before.sent + 1,
        checks: before.checks,
        checksNo: before.checksNo,
      });
    }).toPass({ timeout: 90_000, intervals: [1_500] });
    const line = mia.page.getByTestId("floor-washdowns");
    await expect(line).toContainText("Washdowns");
    await expect(line.locator("a")).toHaveCount(0);

    // Olga's Home still has none (a crew is its members').
    await olga.page.reload();
    await expect(olga.page.getByTestId("my-requests")).toBeVisible({ timeout: 30_000 });
    await expect(olga.page.getByTestId("machines-today")).toHaveCount(0);
  } finally {
    await mia.context.close();
    await wes.context.close();
    await olga.context.close();
  }
});
