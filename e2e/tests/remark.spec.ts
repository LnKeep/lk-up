// An operator's remark, «Tell the mechanic» (contracts §165), against the real server, in the smoke
// project with people of its own: operators Olga and Omar, a technician Tom, a manager Mia and an
// administrator Ada, each in a phone-sized browser profile of their own.
//
// 1. Olga scans a machine, sees two tiles, taps Tell the mechanic, types a few words, records a
//    voice note (the microphone is a tone handed to `getUserMedia` by an init script, as in
//    voice-note.spec.ts; Stop waits until the recorder has really been handed audio, not for a
//    fixed second and a half) and sends: her remark's page says «Sent to the mechanics» and plays the note.
//    Tom's scan of the same machine lists the remark above his own work, with Olga's name, and his
//    bell holds «Remark from Olga on …». Mia has the notice and the remark on the machine's page, and
//    it is not in her To triage (the Requests page, the New tab); the remark's page has no Accept,
//    Merge or Reject.
// 2. Olga sends a «Floor only» remark. Omar (another operator) and Ada (the administrator) and Tom
//    see it, with its tag (Omar also under Requests → Remarks, the operator's My requests | Remarks
//    switch, task I.1c); Mia's bell, her scan of the machine and her search have nothing, and her
//    emulated node — by a pull and by a fresh bootstrap — never receives it, while it holds the first
//    remark.
// 3. The Remarks tab and the machine page's button (task I.1b): Mia opens Requests → Remarks and sees
//    the remark for everyone, not the floor-only one; Tom's Requests | Remarks switch lists both, the
//    floor-only one tagged; Tom opens the machine's page (not a scan), taps Tell the mechanic and
//    lands on the form.
// 4. The mechanic's answer (task I.2a, contracts §166): Olga's emulated phone sends a remark; Tom
//    scans the machine and taps Seen on its row (the button reads pressed, a second tap writes
//    nothing); Olga's page of the remark reads «Seen by Tom …», her bell «Tom … saw your remark: …»;
//    she has no Seen button herself; the server holds exactly one `seen` comment.
// 5. The mechanic fixes it (task I.2b, contracts §166.3): Tom taps Fixed… on the row, 15 minutes and
//    a line, Confirm; the row leaves with «Fixed — work order saved»; the work order is a done Quick
//    fix with 15 minutes of labour, the remark accepted into it; Olga's page reads «Fixed by Tom … —
//    <line>» with no link, her bell says «Tom … fixed “…”: <line>». (The voice note of the sheet is
//    the unit tests'; the recorder of scenario 1 is slow and cold-start sensitive.)
// 6. A Floor only remark fixed from its own page: the manager's work order page says «Quick fix on
//    <machine>» and «From a floor remark» with no link and none of the remark's words; her node holds
//    neither the remark nor its answer.
// 7. Make a work order (task I.2c, contracts §166.7): Tom taps it on the row after a scan, the New
//    work order form opens with the machine, title and text of the remark, he saves; the remark is
//    accepted with that open work order (not a Quick fix), Olga's page and bell say it was accepted.
// 8. Quick fix without a remark (task I.3, contracts §166.8): the machine is stopped; Tom scans it, taps
//    Quick fix beside New work order, finds 15 minutes picked and the running-again switch on, writes a
//    line and confirms; the work order is a done Quick fix titled «Quick fix on <machine>: <line>» with
//    15 minutes of labour and no remark behind it, and the machine's stop ended naming it.
// 9. The machine's feed (task I.4, contracts §167): Olga's remark; Tom taps Seen, then Fixed… with 15
//    minutes and a line; Olga scans the machine and reads «Fixed by Tom …» under What happened here (the
//    remark has left her open list), Mia's scan lists the remark and the Quick fix of 15 minutes by Tom,
//    and the machine page's History has a Remarks chip with the remark, Seen and Fixed.
// 10. The manager observes (task I.6, contracts §169): three remarks on one machine, one of them «Floor
//    only»; Mia's Home says «Today on the floor» with the number of floor-only remarks and not a word
//    of them (the page, the route's answer), lists the machine under Repeated remarks with the plain
//    form on the machine (a hidden remark may be the latest); Tom's Home has no such block.

import { expect, type Locator, type Page, test } from "@playwright/test";
import { openRow } from "./asset-rows.ts";
import {
  asset,
  browserFor,
  createPerson,
  idFromUrl,
  nodeFor,
  PHONE,
  statesOf,
  usePilot,
} from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { scanByCode, waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import { request } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("RMK", SMOKE_URL, SMOKE_ADMIN_FILE);

/** What the init script below keeps in the page: the bytes the recorder was handed, and a log of how. */
interface VoiceWindow {
  __voice: { bytes: number; log: string[] };
}

/**
 * How long Stop waits for the recorder to be handed its first audio. The tone reaches the recorder
 * when the audio output of the machine runs, which is not the form's business and not instant: on a
 * cold Chromium (the first AudioContext of the browser) or a busy sound card it can lag past the
 * 1.5 s this scenario used to record for, and then the recorder says «Nothing was recorded» and
 * `voice-save` never appears (the click waited out the whole 300 s of the test, 2026-10-21/22).
 */
const VOICE_AUDIO_WAIT_MS = 30_000;

/**
 * The microphone as a tone, so the recorder has a stream without a device or a permission prompt.
 * The same init script counts the bytes of every `dataavailable` of the page's recorders and logs
 * when they came, with the audio clock, so a recording that gets none can say why.
 */
async function toneAsMicrophone(page: Page): Promise<void> {
  await page.context().addInitScript(() => {
    const voice: VoiceWindow["__voice"] = { bytes: 0, log: [] };
    (window as unknown as VoiceWindow).__voice = voice;
    const t0 = performance.now();
    const note = (what: string) =>
      voice.log.push(`${Math.round(performance.now() - t0)} ms ${what}`);
    // the stub keeps its own reference to the context: nothing else holds the oscillator's graph
    let context: AudioContext | null = null;
    const start = MediaRecorder.prototype.start;
    MediaRecorder.prototype.start = function (this: MediaRecorder, timeslice?: number): void {
      this.addEventListener("dataavailable", (event) => {
        const size = (event as BlobEvent).data.size;
        voice.bytes += size;
        note(`data ${size} B, audio clock ${context?.currentTime.toFixed(2) ?? "none"} s`);
      });
      this.addEventListener("stop", () => note("recorder stopped"));
      note(`recorder start (${this.mimeType})`);
      start.call(this, timeslice);
    };
    navigator.mediaDevices.getUserMedia = async () => {
      note("getUserMedia");
      context = new AudioContext();
      await context.resume();
      note(`audio context ${context.state}`);
      const tone = context.createOscillator();
      const out = context.createMediaStreamDestination();
      tone.connect(out);
      tone.start();
      return out.stream;
    };
  });
}

/**
 * Record a voice note and press Stop: the review is on screen. Stop waits until the recorder has
 * been handed audio (its first non-empty chunk, about a second after the start), so the take can
 * never be empty; the wait is bounded, and a recorder that gets nothing fails here with the log of
 * what it saw instead of burning the test's whole budget on the Save button.
 */
async function recordVoiceNote(page: Page, form: Locator): Promise<void> {
  await form.getByTestId("voice-record").click();
  await expect(form.getByTestId("voice-live")).toBeVisible({ timeout: 10_000 });
  try {
    await page.waitForFunction(
      () => (window as unknown as VoiceWindow).__voice.bytes > 0,
      undefined,
      { timeout: VOICE_AUDIO_WAIT_MS, polling: 250 },
    );
  } catch (error) {
    const log = await page.evaluate(() => (window as unknown as VoiceWindow).__voice.log);
    throw new Error(
      `the recorder was handed no audio in ${VOICE_AUDIO_WAIT_MS / 1000} s:\n${log.join("\n")}`,
      { cause: error },
    );
  }
  await form.getByTestId("voice-stop").click();
  await expect(form.getByTestId("voice-review")).toBeVisible({ timeout: 10_000 });
}

/** What a scan does: the machine's code into the Scan page's field opens it from a scan. */
async function scan(page: Page, assetId: string, code: string): Promise<void> {
  await waitForRecord(page, "asset", assetId);
  await scanByCode(page, code.toLowerCase());
  await expect(page).toHaveURL(new RegExp(`/assets/${assetId}\\?from=scan$`));
}

const top = async (locator: ReturnType<Page["getByTestId"]>): Promise<number> =>
  (await locator.boundingBox())?.y ?? Number.NaN;

test("an operator tells the mechanic with words and a voice note: the technician sees it first on the scan and in the bell, the manager has the notice and the remark is not in To triage", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = rig();
  // Both tests run side by side on one site: every name and word of this one ends in A, the other's in B.
  const tag = `${p.tag}A`;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const olgaId = await createPerson(p, `Olga ${tag}`, "operator");
  const seeder = await nodeFor(p, miaId, `Mia ${tag} node`);
  const code = `${tag}-PRS`;
  const machine = `Press ${tag}`;
  const press = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, code),
  });
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);
  const words = `Belt squeaks ${tag}`;

  const olga = await browserFor(browser, p, olgaId, PHONE);
  const tom = await browserFor(browser, p, tomId, PHONE);
  const mia = await browserFor(browser, p, miaId, PHONE);
  try {
    // Olga: two tiles on the scan, the form, words and a voice note, Send.
    await toneAsMicrophone(olga.page);
    await scan(olga.page, press.entity_id, code);
    const landing = olga.page.getByTestId("scan-landing");
    await expect(landing).toHaveAttribute("data-role", "operator");
    await expect(landing.getByTestId("landing-report")).toBeVisible();
    await landing.getByTestId("landing-remark").click();
    await expect(olga.page).toHaveURL(new RegExp(`/remarks/new\\?asset=${press.entity_id}$`));
    const form = olga.page.getByTestId("remark-form");
    await expect(olga.page.getByTestId("remark-target")).toContainText(machine);
    // the Floor only switch is on offer to an operator; she leaves it off here
    await expect(form.getByTestId("remark-floor-switch")).toBeVisible();
    await form.getByLabel(/What did you notice/).fill(words);
    await recordVoiceNote(olga.page, form);
    await form.getByTestId("voice-save").click();
    await expect(form.getByTestId("remark-take")).toBeVisible({ timeout: 10_000 });
    await form.getByRole("button", { name: "Send" }).click();
    await expect(olga.page.getByTestId("remark-sent")).toHaveText("Sent to the mechanics", {
      timeout: 20_000,
    });
    const remarkId = idFromUrl(olga.page, "requests");
    const own = olga.page.getByTestId("request");
    await expect(own.getByTestId("remark-eyebrow")).toContainText("Remark");
    await expect(own.getByTestId("remark-floor-only")).toHaveCount(0);
    await expect(own.getByTestId("voice-player")).toHaveCount(1, { timeout: 30_000 });
    await waitForConfirmed(olga.page);

    // Tom: the remark first on the scan, above his own work, with Olga's name.
    await scan(tom.page, press.entity_id, code);
    const tomLanding = tom.page.getByTestId("scan-landing");
    await expect(tomLanding).toHaveAttribute("data-role", "technician");
    const list = tomLanding.getByTestId("landing-remarks");
    await expect(list).toContainText(words, { timeout: 30_000 });
    await expect(list).toContainText(`Olga ${tag}`);
    expect(await top(list)).toBeLessThan(await top(tomLanding.getByTestId("landing-mine")));
    // his bell
    await tom.page.goto("/notifications");
    const tomBell = tom.page.getByTestId("notification-list");
    await expect(tomBell).toContainText(`Remark from Olga ${tag} on ${machine}: ${words}`, {
      timeout: 30_000,
    });
    await tomBell.getByRole("link", { name: new RegExp(`${machine}: ${words}`) }).click();
    await expect(tom.page).toHaveURL(new RegExp(`/requests/${remarkId}$`));
    // the note plays for the mechanic once Olga's device has uploaded it (a reload asks again)
    await expect(async () => {
      await tom.page.reload();
      await expect(tom.page.getByTestId("voice-player")).toHaveCount(1, { timeout: 10_000 });
    }).toPass({ timeout: 90_000, intervals: [1_000] });
    // no triage bar for a mechanic either
    await expect(tom.page.getByRole("button", { name: "Accept" })).toHaveCount(0);

    // Mia: the notice, the remark on the machine, and nothing in To triage.
    await mia.page.goto("/notifications");
    await expect(mia.page.getByTestId("notification-list")).toContainText(
      `Remark from Olga ${tag} on ${machine}: ${words}`,
      { timeout: 30_000 },
    );
    await waitForRecord(mia.page, "request", remarkId);
    await mia.page.goto("/requests");
    await expect(mia.page.getByRole("tablist", { name: "Request status" })).toBeVisible({
      timeout: 20_000,
    });
    await expect(mia.page.getByRole("table", { name: "Requests" })).not.toContainText(words);
    await scan(mia.page, press.entity_id, code);
    const miaLanding = mia.page.getByTestId("scan-landing");
    await expect(miaLanding.getByTestId("landing-remarks")).toContainText(words, {
      timeout: 20_000,
    });
    await mia.page.goto(`/requests/${remarkId}`);
    const page = mia.page.getByTestId("request");
    await expect(page.getByTestId("remark-eyebrow")).toContainText("Remark", { timeout: 20_000 });
    for (const name of ["Accept", "Merge", "Reject"]) {
      await expect(page.getByRole("button", { name })).toHaveCount(0);
    }
    // the server holds one remark of kind remark, not floor-only, by Olga
    const state = (await statesOf(seeder)).find(
      (s) => s.entity === "request" && s.entity_id === remarkId,
    );
    expect(state?.fields).toMatchObject({
      kind: "remark",
      floor_only: false,
      title: words,
      reporter_id: olgaId,
      asset_id: press.entity_id,
    });
  } finally {
    await olga.context.close();
    await tom.context.close();
    await mia.context.close();
  }
});

test("a floor-only remark: another operator, the mechanic and the administrator see it; the manager never receives it", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = rig();
  const tag = `${p.tag}B`;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const olgaId = await createPerson(p, `Olga ${tag}`, "operator");
  const omarId = await createPerson(p, `Omar ${tag}`, "operator");
  const adaId = await createPerson(p, `Ada ${tag}`, "admin");
  const manager = await nodeFor(p, miaId, `Mia ${tag} node`);
  const code = `${tag}-FLR`;
  const machine = `Lathe ${tag}`;
  const lathe = await manager.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, code),
  });
  expect((await manager.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);
  const open = `Belt squeaks ${tag}`;
  const floor = `Guard is loose ${tag}`;

  const olga = await browserFor(browser, p, olgaId, PHONE);
  const omar = await browserFor(browser, p, omarId, PHONE);
  const tom = await browserFor(browser, p, tomId, PHONE);
  const ada = await browserFor(browser, p, adaId, PHONE);
  const mia = await browserFor(browser, p, miaId, PHONE);
  try {
    // Olga sends one remark for everyone and one «Floor only».
    await scan(olga.page, lathe.entity_id, code);
    const send = async (text: string, floorOnly: boolean): Promise<string> => {
      await olga.page.getByTestId("scan-landing").getByTestId("landing-remark").click();
      const form = olga.page.getByTestId("remark-form");
      await form.getByLabel(/What did you notice/).fill(text);
      if (floorOnly) {
        await form.getByLabel(/Floor only/).check();
        await expect(form.getByText("Operators and mechanics see it.")).toBeVisible();
      }
      await form.getByRole("button", { name: "Send" }).click();
      await expect(olga.page.getByTestId("remark-sent")).toBeVisible({ timeout: 20_000 });
      const id = idFromUrl(olga.page, "requests");
      await waitForConfirmed(olga.page);
      await scan(olga.page, lathe.entity_id, code);
      return id;
    };
    const openId = await send(open, false);
    const floorId = await send(floor, true);
    await expect(
      olga.page.getByTestId("scan-landing").getByTestId("landing-remarks"),
    ).toContainText(floor);

    // Omar, Tom and Ada see it on the scan, the floor-only one with its tag.
    for (const [who, label] of [
      [omar, "Omar"],
      [tom, "Tom"],
      [ada, "Ada"],
    ] as const) {
      await scan(who.page, lathe.entity_id, code);
      const remarks = who.page.getByTestId("scan-landing").getByTestId("landing-remarks");
      await expect(remarks, label).toContainText(floor, { timeout: 30_000 });
      await expect(remarks, label).toContainText(open);
      const row = remarks.getByTestId("landing-remark-row").filter({ hasText: floor });
      await expect(row.getByTestId("remark-floor-only"), label).toHaveText("Floor only");
      await expect(
        remarks
          .getByTestId("landing-remark-row")
          .filter({ hasText: open })
          .getByTestId("remark-floor-only"),
        label,
      ).toHaveCount(0);
    }
    // Omar (an operator) opens Requests → Remarks (the My requests | Remarks switch, §165.7, I.1c): the
    // site's remarks, Olga's too, the floor-only one tagged
    await omar.page.goto("/requests");
    const omarSwitch = omar.page.getByRole("tablist", { name: "Requests or remarks" });
    await expect(omarSwitch.getByRole("tab", { name: "My requests" })).toBeVisible({
      timeout: 20_000,
    });
    await omarSwitch.getByRole("tab", { name: "Remarks" }).click();
    const omarTable = omar.page.getByRole("table", { name: "Remarks" });
    await expect(omarTable).toContainText(open, { timeout: 20_000 });
    await expect(
      omarTable.getByRole("row").filter({ hasText: floor }).getByTestId("remark-floor-only"),
    ).toHaveText("Floor only");
    // Tom's and Ada's bells carry both notices; Omar, an operator, is not told
    for (const who of [tom, ada]) {
      await who.page.goto("/notifications");
      await expect(who.page.getByTestId("notification-list")).toContainText(
        `Remark from Olga ${tag} on ${machine}: ${floor}`,
        { timeout: 30_000 },
      );
    }

    // Mia: she has the remark for everyone — and not a trace of the other.
    await mia.page.goto("/notifications");
    await expect(mia.page.getByTestId("notification-list")).toContainText(open, {
      timeout: 30_000,
    });
    await expect(mia.page.getByTestId("notification-list")).not.toContainText(floor);
    await waitForRecord(mia.page, "request", openId);
    await scan(mia.page, lathe.entity_id, code);
    const miaRemarks = mia.page.getByTestId("scan-landing").getByTestId("landing-remarks");
    await expect(miaRemarks).toContainText(open, { timeout: 20_000 });
    await expect(miaRemarks).not.toContainText(floor);
    // search: the remark for everyone is found (the control), the floor-only one is not on her device
    await mia.page.goto(`/search?q=${encodeURIComponent(open)}`);
    await expect(mia.page.getByTestId("search-results")).toContainText(open, { timeout: 20_000 });
    await mia.page.goto(`/search?q=${encodeURIComponent(floor)}`);
    await expect(mia.page.getByText("Nothing found for", { exact: false })).toBeVisible({
      timeout: 20_000,
    });
    // her emulated phone: a pull and a fresh bootstrap hold the first remark and never the second
    await manager.syncOnce();
    expect(manager.replicaIds("request")).toContain(openId);
    expect(manager.replicaIds("request")).not.toContain(floorId);
    const fresh = (await statesOf(manager)).filter((s) => s.entity === "request");
    expect(fresh.map((s) => s.entity_id)).toContain(openId);
    expect(fresh.map((s) => s.entity_id)).not.toContain(floorId);
  } finally {
    for (const who of [olga, omar, tom, ada, mia]) await who.context.close();
  }
});

test("the Remarks tab of Requests lists the remarks a manager may read; a technician reaches the form from the machine's page", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = rig();
  const tag = `${p.tag}C`;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const olgaId = await createPerson(p, `Olga ${tag}`, "operator");
  const manager = await nodeFor(p, miaId, `Mia ${tag} node`);
  const machine = `Saw ${tag}`;
  const saw = await manager.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, `${tag}-SAW`),
  });
  expect((await manager.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);
  // Olga's emulated phone writes what her browser would (the form is scenario 1): one remark for
  // everyone and one «Floor only».
  const olgaNode = await nodeFor(p, olgaId, `Olga ${tag} node`);
  const open = `Blade wobbles ${tag}`;
  const floor = `Fence is loose ${tag}`;
  const remark = (text: string, floorOnly: boolean) =>
    olgaNode.write({
      entity: "request",
      kind: "create",
      payload: request(olgaNode, p.site_id, text, {
        asset_id: saw.entity_id,
        kind: "remark",
        floor_only: floorOnly,
        reporter_name: `Olga ${tag}`,
      }),
    });
  const openRemark = await remark(open, false);
  await remark(floor, true);
  expect((await olgaNode.syncOnce()).push?.rejected ?? [], "the remarks were refused").toEqual([]);

  const mia = await browserFor(browser, p, miaId, PHONE);
  const tom = await browserFor(browser, p, tomId, PHONE);
  try {
    // Mia: Requests → Remarks holds the remark for everyone; the floor-only one is not on her device.
    await waitForRecord(mia.page, "request", openRemark.entity_id);
    await mia.page.goto("/requests");
    const tabs = mia.page.getByRole("tablist", { name: "Request status" });
    await expect(tabs).toBeVisible({ timeout: 20_000 });
    await tabs.getByRole("tab", { name: "Remarks" }).click();
    await expect(mia.page).toHaveURL(/\/requests\?kind=remark$/);
    const table = mia.page.getByRole("table", { name: "Remarks" });
    await expect(table).toContainText(open, { timeout: 20_000 });
    await expect(table).toContainText(`Olga ${tag}`);
    await expect(table).toContainText(machine);
    await expect(table).not.toContainText(floor);
    await expect(table.getByTestId("remark-floor-only")).toHaveCount(0);
    // the New tab holds no remark
    await tabs.getByRole("tab", { name: /^New/ }).click();
    await expect(mia.page.getByRole("table", { name: "Requests" })).not.toContainText(open);
    // a row opens the remark's page
    await tabs.getByRole("tab", { name: "Remarks" }).click();
    await mia.page
      .getByRole("table", { name: "Remarks" })
      .getByRole("link", { name: open })
      .click();
    await expect(mia.page).toHaveURL(new RegExp(`/requests/${openRemark.entity_id}$`));

    // Tom: the switch lists both, the floor-only one with its tag.
    await waitForRecord(tom.page, "request", openRemark.entity_id);
    await tom.page.goto("/requests");
    const switcher = tom.page.getByRole("tablist", { name: "Requests or remarks" });
    await expect(switcher).toBeVisible({ timeout: 20_000 });
    await switcher.getByRole("tab", { name: "Remarks" }).click();
    const tomTable = tom.page.getByRole("table", { name: "Remarks" });
    await expect(tomTable).toContainText(open, { timeout: 20_000 });
    await expect(tomTable).toContainText(floor, { timeout: 20_000 });
    await expect(
      tomTable.getByRole("row").filter({ hasText: floor }).getByTestId("remark-floor-only"),
    ).toHaveText("Floor only");
    await expect(
      tomTable.getByRole("row").filter({ hasText: open }).getByTestId("remark-floor-only"),
    ).toHaveCount(0);

    // Tom on the machine's own page (no scan): Tell the mechanic beside Report a problem.
    await waitForRecord(tom.page, "asset", saw.entity_id);
    await tom.page.goto(`/assets/${saw.entity_id}`);
    // contracts §183.4: on a phone the bar is New work order and ⋯, which holds both
    const actions = tom.page.getByTestId("asset-actions");
    await expect(actions.getByTestId("asset-primary")).toHaveText("New work order", {
      timeout: 20_000,
    });
    await actions.getByTestId("asset-more").click();
    const more = tom.page.getByTestId("asset-more-sheet");
    await expect(more.getByTestId("asset-report")).toHaveText("Report a problem");
    await more.getByTestId("asset-remark").click();
    await expect(tom.page).toHaveURL(new RegExp(`/remarks/new\\?asset=${saw.entity_id}$`));
    await expect(tom.page.getByTestId("remark-form")).toBeVisible();
    await expect(tom.page.getByTestId("remark-target")).toContainText(machine);
  } finally {
    await mia.context.close();
    await tom.context.close();
  }
});

test("a mechanic taps Seen on the scan: the operator's remark reads Seen by him and her bell says so; a second tap changes nothing", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = rig();
  const tag = `${p.tag}D`;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const olgaId = await createPerson(p, `Olga ${tag}`, "operator");
  const manager = await nodeFor(p, miaId, `Mia ${tag} node`);
  const code = `${tag}-DRL`;
  const machine = `Drill ${tag}`;
  const drill = await manager.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, code),
  });
  expect((await manager.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);
  // Olga's emulated phone writes what her browser would (the form is scenario 1).
  const olgaNode = await nodeFor(p, olgaId, `Olga ${tag} node`);
  const words = `Chuck wobbles ${tag}`;
  const sent = await olgaNode.write({
    entity: "request",
    kind: "create",
    payload: request(olgaNode, p.site_id, words, {
      asset_id: drill.entity_id,
      kind: "remark",
      floor_only: false,
      reporter_name: `Olga ${tag}`,
    }),
  });
  expect((await olgaNode.syncOnce()).push?.rejected ?? [], "the remark was refused").toEqual([]);
  const remarkId = sent.entity_id;

  const tom = await browserFor(browser, p, tomId, PHONE);
  const olga = await browserFor(browser, p, olgaId, PHONE);
  try {
    // Tom: the remark's row on the scan has Seen; one tap turns it into «Seen by Tom …».
    await waitForRecord(tom.page, "request", remarkId);
    await scan(tom.page, drill.entity_id, code);
    const row = tom.page
      .getByTestId("scan-landing")
      .getByTestId("landing-remarks")
      .getByTestId("landing-remark-row")
      .filter({ hasText: words });
    await expect(row).toBeVisible({ timeout: 30_000 });
    const button = row.getByTestId("landing-remark-seen");
    await expect(button).toHaveText("Seen");
    await expect(button).toHaveAttribute("aria-pressed", "false");
    await button.click();
    await expect(row.getByTestId("landing-remark-answer")).toContainText(`Seen by Tom ${tag} · `, {
      timeout: 20_000,
    });
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect(button).toBeDisabled();
    await waitForConfirmed(tom.page);

    // Olga: the remark reads who saw it; she has no Seen herself; her bell says so.
    await waitForRecord(olga.page, "request", remarkId);
    await olga.page.goto(`/requests/${remarkId}`);
    const page = olga.page.getByTestId("request");
    await expect(page.getByTestId("remark-answer-line")).toContainText(`Seen by Tom ${tag} · `, {
      timeout: 30_000,
    });
    await expect(page.getByTestId("req-history")).toContainText(`Tom ${tag} saw it`);
    await expect(page.getByRole("button", { name: "Seen" })).toHaveCount(0);
    await olga.page.goto("/notifications");
    await expect(olga.page.getByTestId("notification-list")).toContainText(
      `Tom ${tag} saw your remark: ${words}`,
      { timeout: 30_000 },
    );
    // her scan of the machine says it on the row too, with no button
    await scan(olga.page, drill.entity_id, code);
    const hers = olga.page
      .getByTestId("scan-landing")
      .getByTestId("landing-remarks")
      .getByTestId("landing-remark-row")
      .filter({ hasText: words });
    await expect(hers.getByTestId("landing-remark-answer")).toContainText(`Seen by Tom ${tag}`, {
      timeout: 20_000,
    });
    await expect(hers.getByTestId("landing-remark-seen")).toHaveCount(0);

    // The server holds one «Seen» by Tom, with his name and the word.
    await manager.syncOnce();
    const marks = (await statesOf(manager)).filter(
      (c) => c.entity === "comment" && c.fields.entity_id === remarkId && c.fields.kind === "seen",
    );
    expect(marks).toHaveLength(1);
    expect(marks[0]?.fields).toMatchObject({ by: tomId, by_name: `Tom ${tag}`, body: "Seen" });
  } finally {
    await tom.context.close();
    await olga.context.close();
  }
});

test("a mechanic taps Fixed… on the scan with 15 minutes and a line: a done Quick fix with 15 minutes of labour, the remark accepted, the operator's remark reads Fixed by him and her bell says so", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = rig();
  const tag = `${p.tag}E`;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const olgaId = await createPerson(p, `Olga ${tag}`, "operator");
  const manager = await nodeFor(p, miaId, `Mia ${tag} node`);
  const code = `${tag}-LTH`;
  const machine = `Lathe ${tag}`;
  const lathe = await manager.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, code),
  });
  expect((await manager.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);
  const olgaNode = await nodeFor(p, olgaId, `Olga ${tag} node`);
  const words = `Spindle hums ${tag}`;
  const sent = await olgaNode.write({
    entity: "request",
    kind: "create",
    payload: request(olgaNode, p.site_id, words, {
      asset_id: lathe.entity_id,
      kind: "remark",
      floor_only: false,
      reporter_name: `Olga ${tag}`,
    }),
  });
  expect((await olgaNode.syncOnce()).push?.rejected ?? [], "the remark was refused").toEqual([]);
  const remarkId = sent.entity_id;
  const did = `belt tightened ${tag}`;

  const tom = await browserFor(browser, p, tomId, PHONE);
  const olga = await browserFor(browser, p, olgaId, PHONE);
  try {
    // Tom: Fixed… on the remark's row, 15 minutes, a line, Confirm.
    await waitForRecord(tom.page, "request", remarkId);
    await scan(tom.page, lathe.entity_id, code);
    const row = tom.page
      .getByTestId("scan-landing")
      .getByTestId("landing-remarks")
      .getByTestId("landing-remark-row")
      .filter({ hasText: words });
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.getByTestId("landing-remark-fixed").click();
    const sheet = tom.page.getByTestId("remark-fixed-sheet");
    // no stop on this machine: no switch; the remark is not floor-only: no hint
    await expect(sheet.getByTestId("remark-fixed-running")).toHaveCount(0);
    await expect(sheet.getByTestId("remark-fixed-hint")).toHaveCount(0);
    await sheet.getByTestId("remark-fixed-min-15").click();
    await sheet.getByTestId("remark-fixed-text").fill(did);
    await sheet.getByTestId("remark-fixed-confirm").click();
    const saved = tom.page.getByTestId("landing-remark-fixed-saved");
    await expect(saved).toHaveText("Fixed — work order saved", { timeout: 20_000 });
    await expect(row).toHaveCount(0);
    const workOrderId = (await saved.getByRole("link").getAttribute("href"))?.split("/").pop();
    expect(workOrderId).toBeTruthy();
    await waitForConfirmed(tom.page);
    // the work order: done, marked Quick fix, from the remark
    await saved.getByRole("link").click();
    const page = tom.page.getByTestId("work-order");
    await expect(page.getByTestId("wo-quick-fix")).toHaveText("Quick fix", { timeout: 20_000 });
    await expect(page.getByTestId("wo-status")).toHaveText("Done");
    await expect(page).toContainText(`Quick fix: ${words}`);
    await expect(page.getByTestId("wo-source-request")).toContainText("From remark");

    // Olga: the remark reads who fixed it and what they said; no link to a work order she cannot read.
    await waitForRecord(olga.page, "request", remarkId);
    await olga.page.goto(`/requests/${remarkId}`);
    const own = olga.page.getByTestId("request");
    const line = own.getByTestId("remark-answer-line");
    await expect(line).toContainText(`Fixed by Tom ${tag} · `, { timeout: 30_000 });
    await expect(line).toContainText(`— ${did}`);
    await expect(line.getByRole("link")).toHaveCount(0);
    await expect(own.getByRole("button", { name: "Fixed…" })).toHaveCount(0);
    await expect(own.getByTestId("req-history")).toContainText(`Fixed: ${did}`);
    await olga.page.goto("/notifications");
    await expect(olga.page.getByTestId("notification-list")).toContainText(
      `Tom ${tag} fixed “${words}”: ${did}`,
      { timeout: 30_000 },
    );

    // The server: a done Quick fix with 15 minutes of labour, the remark accepted into it, one «Fixed».
    await manager.syncOnce();
    const states = await statesOf(manager);
    const orders = states.filter((s) => s.entity === "work_order" && s.fields.quick_fix === true);
    const quick = orders.find((s) => s.fields.source_request_id === remarkId);
    expect(quick?.fields).toMatchObject({
      status: "done",
      type: "corrective",
      assignee_id: tomId,
      action: did,
      title: `Quick fix: ${words}`,
    });
    const labour = states.filter(
      (s) => s.entity === "labor_entry" && s.fields.work_order_id === quick?.entity_id,
    );
    expect(labour).toHaveLength(1);
    expect(labour[0]?.fields).toMatchObject({ minutes: 15, person_id: tomId });
    const remark = states.find((s) => s.entity === "request" && s.entity_id === remarkId);
    expect(remark?.fields).toMatchObject({
      status: "accepted",
      work_order_id: quick?.entity_id,
      triaged_by: tomId,
    });
    const marks = states.filter(
      (c) => c.entity === "comment" && c.fields.entity_id === remarkId && c.fields.kind === "fixed",
    );
    expect(marks).toHaveLength(1);
    expect(marks[0]?.fields).toMatchObject({ by: tomId, by_name: `Tom ${tag}`, body: did });
  } finally {
    await tom.context.close();
    await olga.context.close();
  }
});

test("a mechanic fixes a Floor only remark: the manager opens the work order and sees Quick fix on the machine, From a floor remark, and no word of the remark", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = rig();
  const tag = `${p.tag}F`;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const olgaId = await createPerson(p, `Olga ${tag}`, "operator");
  const manager = await nodeFor(p, miaId, `Mia ${tag} node`);
  const code = `${tag}-GRD`;
  const machine = `Grinder ${tag}`;
  const grinder = await manager.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, code),
  });
  expect((await manager.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);
  const olgaNode = await nodeFor(p, olgaId, `Olga ${tag} node`);
  const secret = `Guard is loose ${tag}`;
  const sent = await olgaNode.write({
    entity: "request",
    kind: "create",
    payload: request(olgaNode, p.site_id, secret, {
      asset_id: grinder.entity_id,
      kind: "remark",
      floor_only: true,
      reporter_name: `Olga ${tag}`,
    }),
  });
  expect((await olgaNode.syncOnce()).push?.rejected ?? [], "the remark was refused").toEqual([]);
  const remarkId = sent.entity_id;
  const did = `bolts tightened ${tag}`;

  const tom = await browserFor(browser, p, tomId, PHONE);
  const mia = await browserFor(browser, p, miaId, PHONE);
  try {
    // Tom fixes it from the remark's own page; the hint says only his words go into the work order.
    await waitForRecord(tom.page, "request", remarkId);
    await tom.page.goto(`/requests/${remarkId}`);
    const own = tom.page.getByTestId("request");
    await own.getByRole("button", { name: "Fixed…" }).click();
    const sheet = tom.page.getByTestId("remark-fixed-sheet");
    await expect(sheet.getByTestId("remark-fixed-hint")).toHaveText(
      "Managers read this work order: only what you write or say here goes into it.",
    );
    await sheet.getByTestId("remark-fixed-min-30").click();
    await sheet.getByTestId("remark-fixed-text").fill(did);
    await sheet.getByTestId("remark-fixed-confirm").click();
    await expect(own.getByTestId("remark-answer-line")).toContainText(`Fixed by Tom ${tag} · `, {
      timeout: 20_000,
    });
    const workOrderId = (
      await own.getByTestId("remark-answer-line").getByRole("link").getAttribute("href")
    )
      ?.split("/")
      .pop();
    expect(workOrderId).toBeTruthy();
    await waitForConfirmed(tom.page);

    // Mia: the work order is on her device; the remark is not. Its page names the machine, not the words.
    await waitForRecord(mia.page, "work_order", workOrderId ?? "");
    await mia.page.goto(`/work-orders/${workOrderId}`);
    const page = mia.page.getByTestId("work-order");
    await expect(page.getByTestId("wo-quick-fix")).toHaveText("Quick fix", { timeout: 20_000 });
    await expect(page).toContainText(`Quick fix on ${machine}`);
    await expect(page.getByTestId("wo-source-request")).toHaveText("From a floor remark");
    await expect(page.getByTestId("wo-source-request").getByRole("link")).toHaveCount(0);
    await expect(page).toContainText(did);
    await expect(page).not.toContainText(secret);
    expect(await page.innerHTML()).not.toContain(remarkId);
    // her emulated node never received the remark or its answer
    await manager.syncOnce();
    const states = await statesOf(manager);
    expect(states.some((s) => s.entity_id === remarkId)).toBe(false);
    expect(states.some((s) => s.entity === "comment" && s.fields.entity_id === remarkId)).toBe(
      false,
    );
    const quick = states.find((s) => s.entity_id === workOrderId);
    expect(quick?.fields).toMatchObject({ quick_fix: true, status: "done" });
    expect(quick?.fields.description ?? null).toBeNull();
    expect(JSON.stringify(quick?.fields)).not.toContain(secret);
    expect(
      states.filter((s) => s.entity === "labor_entry" && s.fields.work_order_id === workOrderId),
    ).toHaveLength(1);
  } finally {
    await tom.context.close();
    await mia.context.close();
  }
});

test("a mechanic taps Make a work order on the scan: the form opens filled from the remark, saving accepts the remark into an open work order, and the operator's bell says so", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = rig();
  const tag = `${p.tag}G`;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const olgaId = await createPerson(p, `Olga ${tag}`, "operator");
  const manager = await nodeFor(p, miaId, `Mia ${tag} node`);
  const code = `${tag}-GBX`;
  const machine = `Gearbox ${tag}`;
  const gearbox = await manager.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, code),
  });
  expect((await manager.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);
  const olgaNode = await nodeFor(p, olgaId, `Olga ${tag} node`);
  const words = `Gearbox leaks ${tag}`;
  const details = `Oil under the gearbox since the morning shift ${tag}`;
  const sent = await olgaNode.write({
    entity: "request",
    kind: "create",
    payload: request(olgaNode, p.site_id, words, {
      asset_id: gearbox.entity_id,
      description: details,
      kind: "remark",
      floor_only: false,
      reporter_name: `Olga ${tag}`,
    }),
  });
  expect((await olgaNode.syncOnce()).push?.rejected ?? [], "the remark was refused").toEqual([]);
  const remarkId = sent.entity_id;

  const tom = await browserFor(browser, p, tomId, PHONE);
  const olga = await browserFor(browser, p, olgaId, PHONE);
  try {
    // Tom: Make a work order on the remark's row; the form is filled from it.
    await waitForRecord(tom.page, "request", remarkId);
    await scan(tom.page, gearbox.entity_id, code);
    const row = tom.page
      .getByTestId("scan-landing")
      .getByTestId("landing-remarks")
      .getByTestId("landing-remark-row")
      .filter({ hasText: words });
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.getByTestId("landing-remark-make-wo").click();
    await expect(tom.page).toHaveURL(new RegExp(`/work-orders/new\\?remark=${remarkId}$`));
    const form = tom.page.getByRole("form", { name: "Work order" });
    await expect(form.getByLabel("Title")).toHaveValue(words, { timeout: 20_000 });
    await expect(form.getByLabel(/^Description/)).toHaveValue(details);
    await expect(form.getByLabel(/^Asset/)).toHaveValue(gearbox.entity_id);
    await expect(tom.page.getByTestId("wo-form-floor-hint")).toHaveCount(0);
    await form.getByLabel(/^Priority/).selectOption("high");
    await form.getByRole("button", { name: "Create work order" }).click();
    await expect(tom.page).toHaveURL(/\/work-orders\/(?!new)[^/]+$/, { timeout: 20_000 });
    const workOrderId = tom.page.url().split("/").pop() ?? "";
    await waitForConfirmed(tom.page);
    const page = tom.page.getByTestId("work-order");
    await expect(page).toContainText(words, { timeout: 20_000 });
    await expect(page.getByTestId("wo-quick-fix")).toHaveCount(0);
    await expect(page.getByTestId("wo-source-request")).toContainText("From remark");

    // The row left the machine's list: the remark is no longer new.
    await scan(tom.page, gearbox.entity_id, code);
    await expect(
      tom.page.getByTestId("landing-remarks").getByTestId("landing-remark-row").filter({
        hasText: words,
      }),
    ).toHaveCount(0, { timeout: 20_000 });

    // Olga: the remark is accepted (no Fixed line, no survey), her bell says so.
    await waitForRecord(olga.page, "request", remarkId);
    await olga.page.goto(`/requests/${remarkId}`);
    const own = olga.page.getByTestId("request");
    await expect(own.getByTestId("req-status")).toHaveText("Accepted", { timeout: 30_000 });
    await expect(own.getByTestId("remark-answer-line")).toHaveCount(0);
    await expect(own.getByTestId("req-history")).toContainText("Accepted as a work order");
    await expect(own.getByRole("link", { name: "Make a work order" })).toHaveCount(0);
    await olga.page.goto("/notifications");
    await expect(olga.page.getByTestId("notification-list")).toContainText(
      `was accepted: ${words}`,
      { timeout: 30_000 },
    );

    // The server: an open corrective work order from the remark, no labour, the remark accepted into it.
    await manager.syncOnce();
    const states = await statesOf(manager);
    const made = states.find((s) => s.entity === "work_order" && s.entity_id === workOrderId);
    expect(made?.fields).toMatchObject({
      status: "open",
      type: "corrective",
      priority: "high",
      title: words,
      description: details,
      asset_id: gearbox.entity_id,
      source_request_id: remarkId,
    });
    expect(made?.fields.quick_fix ?? false).toBe(false);
    expect(
      states.filter((s) => s.entity === "labor_entry" && s.fields.work_order_id === workOrderId),
    ).toHaveLength(0);
    const remark = states.find((s) => s.entity === "request" && s.entity_id === remarkId);
    expect(remark?.fields).toMatchObject({
      status: "accepted",
      work_order_id: workOrderId,
      triaged_by: tomId,
    });
    expect(
      states.filter(
        (c) =>
          c.entity === "comment" && c.fields.entity_id === remarkId && c.fields.kind === "fixed",
      ),
    ).toHaveLength(0);
  } finally {
    await tom.context.close();
    await olga.context.close();
  }
});

test("a mechanic taps Quick fix on the scan with nothing written down first: a done Quick fix on the machine with 15 minutes of labour, no remark, and the machine's stop ended", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = rig();
  const tag = `${p.tag}H`;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const manager = await nodeFor(p, miaId, `Mia ${tag} node`);
  const code = `${tag}-SAW`;
  const machine = `Saw ${tag}`;
  const saw = await manager.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, code),
  });
  // the operator said it out loud: the machine is stopped, nothing else is on record
  const stop = await manager.write({
    entity: "downtime_event",
    kind: "create",
    payload: {
      site_id: p.site_id,
      asset_id: saw.entity_id,
      started_at: Date.now() - 3_600_000,
      reason: "breakdown",
      reported_by: miaId,
    },
  });
  expect((await manager.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);
  const did = `blade changed ${tag}`;

  const tom = await browserFor(browser, p, tomId, PHONE);
  try {
    await waitForRecord(tom.page, "downtime_event", stop.entity_id);
    await scan(tom.page, saw.entity_id, code);
    const landing = tom.page.getByTestId("scan-landing");
    // the tile sits beside New work order
    await expect(landing.getByTestId("landing-new-wo")).toBeVisible({ timeout: 30_000 });
    await landing.getByTestId("landing-quick-fix").click();
    const sheet = tom.page.getByTestId("remark-fixed-sheet");
    await expect(sheet).toHaveAttribute("data-mode", "quick-fix");
    // nothing is required: 15 is picked, the switch is on (the machine is stopped), no remark hint
    await expect(sheet.getByTestId("remark-fixed-min-15")).toHaveAttribute("aria-pressed", "true");
    await expect(sheet.getByTestId("remark-fixed-running").getByRole("checkbox")).toBeChecked();
    await expect(sheet.getByTestId("remark-fixed-hint")).toHaveCount(0);
    await sheet.getByTestId("remark-fixed-text").fill(did);
    await sheet.getByTestId("remark-fixed-confirm").click();
    const saved = landing.getByTestId("landing-quick-fix-saved");
    await expect(saved).toHaveText("Quick fix — work order saved", { timeout: 20_000 });
    const workOrderId = (await saved.getByRole("link").getAttribute("href"))?.split("/").pop();
    expect(workOrderId).toBeTruthy();
    await waitForConfirmed(tom.page);

    // the work order: done, marked Quick fix, titled with the machine and the line, no remark
    await saved.getByRole("link").click();
    const page = tom.page.getByTestId("work-order");
    await expect(page.getByTestId("wo-quick-fix")).toHaveText("Quick fix", { timeout: 20_000 });
    await expect(page.getByTestId("wo-status")).toHaveText("Done");
    await expect(page).toContainText(`Quick fix on ${machine}: ${did}`);
    await expect(page.getByTestId("wo-source-request")).toHaveCount(0);

    // The server: one done Quick fix on the machine with 15 minutes of labour, the stop ended naming it.
    await manager.syncOnce();
    const states = await statesOf(manager);
    const orders = states.filter(
      (s) =>
        s.entity === "work_order" &&
        s.fields.quick_fix === true &&
        s.fields.asset_id === saw.entity_id,
    );
    expect(orders).toHaveLength(1);
    const quick = orders[0];
    expect(quick?.entity_id).toBe(workOrderId);
    expect(quick?.fields).toMatchObject({
      status: "done",
      type: "corrective",
      assignee_id: tomId,
      closed_by: tomId,
      action: did,
      title: `Quick fix on ${machine}: ${did}`,
    });
    expect(quick?.fields.source_request_id ?? null).toBeNull();
    const labour = states.filter(
      (s) => s.entity === "labor_entry" && s.fields.work_order_id === quick?.entity_id,
    );
    expect(labour).toHaveLength(1);
    expect(labour[0]?.fields).toMatchObject({ minutes: 15, person_id: tomId });
    const ended = states.find(
      (s) => s.entity === "downtime_event" && s.entity_id === stop.entity_id,
    );
    expect(ended?.fields.ended_at).toBeTruthy();
    expect(ended?.fields.work_order_id).toBe(quick?.entity_id);
    // no remark was answered: no request on this machine, no comment on the work order
    expect(
      states.filter((s) => s.entity === "request" && s.fields.asset_id === saw.entity_id),
    ).toHaveLength(0);
    expect(
      states.filter((s) => s.entity === "comment" && s.fields.entity_id === quick?.entity_id),
    ).toHaveLength(0);
  } finally {
    await tom.context.close();
  }
});

test("the machine's story: after Seen and Fixed… the operator's scan reads Fixed by the mechanic under What happened here, and the manager's lists the quick fix", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = rig();
  const tag = `${p.tag}H`;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const olgaId = await createPerson(p, `Olga ${tag}`, "operator");
  const manager = await nodeFor(p, miaId, `Mia ${tag} node`);
  const code = `${tag}-MLL`;
  const machine = `Mill ${tag}`;
  const mill = await manager.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, code),
  });
  expect((await manager.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);
  const olgaNode = await nodeFor(p, olgaId, `Olga ${tag} node`);
  const words = `Table drifts ${tag}`;
  const sent = await olgaNode.write({
    entity: "request",
    kind: "create",
    payload: request(olgaNode, p.site_id, words, {
      asset_id: mill.entity_id,
      kind: "remark",
      floor_only: false,
      reporter_name: `Olga ${tag}`,
    }),
  });
  expect((await olgaNode.syncOnce()).push?.rejected ?? [], "the remark was refused").toEqual([]);
  const remarkId = sent.entity_id;
  const did = `gib adjusted ${tag}`;

  const tom = await browserFor(browser, p, tomId, PHONE);
  const olga = await browserFor(browser, p, olgaId, PHONE);
  const mia = await browserFor(browser, p, miaId, PHONE);
  try {
    // Tom: Seen, then Fixed… with 15 minutes and a line, on the remark's row.
    await waitForRecord(tom.page, "request", remarkId);
    await scan(tom.page, mill.entity_id, code);
    const row = tom.page
      .getByTestId("scan-landing")
      .getByTestId("landing-remarks")
      .getByTestId("landing-remark-row")
      .filter({ hasText: words });
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.getByTestId("landing-remark-seen").click();
    await expect(row.getByTestId("landing-remark-answer")).toContainText(`Seen by Tom ${tag} · `, {
      timeout: 20_000,
    });
    await row.getByTestId("landing-remark-fixed").click();
    const sheet = tom.page.getByTestId("remark-fixed-sheet");
    await sheet.getByTestId("remark-fixed-min-15").click();
    await sheet.getByTestId("remark-fixed-text").fill(did);
    await sheet.getByTestId("remark-fixed-confirm").click();
    await expect(tom.page.getByTestId("landing-remark-fixed-saved")).toHaveText(
      "Fixed — work order saved",
      { timeout: 20_000 },
    );
    await waitForConfirmed(tom.page);
    // his own story now lists the remark, answered, and his quick fix
    const story = tom.page.getByTestId("scan-landing").getByTestId("landing-feed");
    await expect(story.getByRole("heading")).toHaveText("What happened here");
    await expect(
      story.locator("[data-testid='feed-row'][data-kind='remark']").filter({ hasText: words }),
    ).toContainText(`Fixed by Tom ${tag} · `);

    // Olga: her scan — the remark left the open list and is in the story with its outcome, no link.
    await waitForRecord(olga.page, "request", remarkId);
    await scan(olga.page, mill.entity_id, code);
    const feed = olga.page.getByTestId("scan-landing").getByTestId("landing-feed");
    const hers = feed
      .locator("[data-testid='feed-row'][data-kind='remark']")
      .filter({ hasText: words });
    await expect(hers).toHaveCount(1, { timeout: 30_000 });
    await expect(hers).toHaveAttribute("data-kind", "remark");
    await expect(hers.getByTestId("feed-remark-answer")).toContainText(`Fixed by Tom ${tag} · `);
    await expect(hers.getByTestId("feed-remark-answer")).toContainText(`— ${did}`);
    await expect(hers.getByTestId("feed-remark-answer").getByRole("link")).toHaveCount(0);
    await expect(hers.getByTestId("feed-row-link")).toHaveAttribute(
      "href",
      `/requests/${remarkId}`,
    );
    await expect(olga.page.getByTestId("landing-remarks")).toHaveCount(0);
    // an operator's story is remarks and fixes only
    await expect(feed.locator("[data-testid='feed-row'][data-kind='stop']")).toHaveCount(0);
    await expect(feed.locator("[data-testid='feed-row'][data-kind='request']")).toHaveCount(0);

    // Mia: the story lists the remark and the quick fix — «Quick fix · 15 min · Tom …».
    await scan(mia.page, mill.entity_id, code);
    const hers2 = mia.page.getByTestId("scan-landing").getByTestId("landing-feed");
    const fix = hers2.locator("[data-testid='feed-row'][data-kind='fix']");
    await expect(fix).toHaveCount(1, { timeout: 30_000 });
    await expect(fix.getByTestId("feed-row-link")).toHaveText(`Quick fix · 15 min · Tom ${tag}`);
    await expect(fix).toContainText(`Quick fix: ${words}`);
    await expect(hers2.locator("[data-testid='feed-row'][data-kind='remark']")).toContainText(
      words,
    );
    await expect(hers2.getByTestId("landing-history")).toHaveAttribute(
      "href",
      "#asset-history-title",
    );

    // The machine page's History: the Remarks chip holds the remark, Seen and Fixed.
    await tom.page.goto(`/assets/${mill.entity_id}`);
    await openRow(tom.page, "history");
    const history = tom.page.getByTestId("asset-history");
    await history.locator("[data-filter='remarks']").click();
    const kinds = history.locator("[data-testid='history-items'] > li");
    await expect(kinds).toHaveCount(3, { timeout: 20_000 });
    await expect(kinds.nth(0)).toHaveAttribute("data-kind", "remark_fixed");
    await expect(kinds.nth(0)).toContainText(`Fixed by Tom ${tag}`);
    await expect(kinds.nth(1)).toHaveAttribute("data-kind", "remark_seen");
    await expect(kinds.nth(2)).toHaveAttribute("data-kind", "remark_created");
  } finally {
    await tom.context.close();
    await olga.context.close();
    await mia.context.close();
  }
});

test("the manager observes: Today on the floor counts the floor-only remark as a number only, and three remarks on a machine suggest a work order", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = rig();
  const tag = `${p.tag}I`;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const olgaId = await createPerson(p, `Olga ${tag}`, "operator");
  const manager = await nodeFor(p, miaId, `Mia ${tag} node`);
  const code = `${tag}-CNV`;
  const machine = `Conveyor ${tag}`;
  const conveyor = await manager.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, code),
  });
  expect((await manager.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);
  const olgaNode = await nodeFor(p, olgaId, `Olga ${tag} node`);
  const open = [`Belt squeaks ${tag}`, `Roller wobbles ${tag}`];
  const secret = `Guard is loose ${tag}`;
  for (const [text, floorOnly] of [
    [open[0] as string, false],
    [open[1] as string, false],
    [secret, true],
  ] as const) {
    await olgaNode.write({
      entity: "request",
      kind: "create",
      payload: request(olgaNode, p.site_id, text, {
        asset_id: conveyor.entity_id,
        kind: "remark",
        floor_only: floorOnly,
        reporter_name: `Olga ${tag}`,
      }),
    });
  }
  expect((await olgaNode.syncOnce()).push?.rejected ?? [], "the remarks were refused").toEqual([]);

  const mia = await browserFor(browser, p, miaId, PHONE);
  const tom = await browserFor(browser, p, tomId, PHONE);
  try {
    // Mia's Home: the block, the number from the route — and the route's answer is numbers only.
    const answer = mia.page.waitForResponse(
      (r) => r.url().includes("/api/floor-remarks") && r.status() === 200,
      { timeout: 60_000 },
    );
    await mia.page.goto("/");
    const block = mia.page.getByTestId("home-floor");
    await expect(block.getByRole("heading")).toHaveText("Today on the floor", { timeout: 30_000 });
    const body = await (await answer).text();
    expect(body).not.toContain(secret);
    expect(body).not.toContain(tag);
    const figures = JSON.parse(body) as { sites: Array<Record<string, unknown>> };
    expect(figures.sites.length).toBeGreaterThan(0);
    for (const site of figures.sites) {
      expect(Object.keys(site).sort()).toEqual(["date", "machines", "site_id", "today"]);
    }
    // The smoke site is shared with the other scenarios, which send floor-only remarks too: the
    // number is at least ours.
    const line = block.getByTestId("floor-only-line");
    await expect(line).toHaveText(/^\d+ floor-only remarks? · text not shown$/, {
      timeout: 30_000,
    });
    const shown = Number(((await line.textContent()) ?? "").match(/^\d+/)?.[0]);
    expect(shown).toBeGreaterThanOrEqual(1);
    // the three counts are there, each a link
    await expect(block.getByTestId("floor-remarks")).toHaveAttribute(
      "href",
      "/requests?kind=remark",
    );
    await expect(block.getByTestId("floor-quick-fixes")).toHaveAttribute(
      "href",
      "/work-orders?fix=quick&sort=-updated",
    );
    await expect(block.getByTestId("floor-free")).toHaveAttribute("href", "/free");
    // not a word of the floor-only remark anywhere on her page
    await expect(mia.page.locator("body")).not.toContainText(secret);

    // Three remarks in 14 days, one of them hidden from her: the machine is named, the form is the
    // plain one on the machine.
    const row = mia.page
      .getByTestId("home-remark-repeats")
      .getByTestId("remark-repeat-row")
      .filter({ hasText: machine });
    await expect(row).toHaveCount(1, { timeout: 30_000 });
    await expect(row).toContainText("3 remarks in 14 days");
    await expect(row.getByRole("link")).toHaveAttribute(
      "href",
      `/work-orders/new?asset=${conveyor.entity_id}`,
    );
    // the machine's own page says it too
    await mia.page.goto(`/assets/${conveyor.entity_id}`);
    await expect(mia.page.getByTestId("asset-remark-repeat")).toHaveText(
      "3 remarks in 14 days — make a work order",
      { timeout: 30_000 },
    );
    await expect(mia.page.locator("body")).not.toContainText(secret);

    // Tom reads every remark himself: no block on his Home, nothing asked of the route.
    const asked: string[] = [];
    tom.page.on("request", (r) => {
      if (r.url().includes("/api/floor-remarks")) asked.push(r.url());
    });
    await tom.page.goto("/");
    await expect(tom.page.getByTestId("assigned-to-me")).toBeVisible({ timeout: 30_000 });
    await expect(tom.page.getByTestId("home-floor")).toHaveCount(0);
    expect(asked).toEqual([]);
  } finally {
    await mia.context.close();
    await tom.context.close();
  }
});
