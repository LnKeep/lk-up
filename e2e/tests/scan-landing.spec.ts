// The scan landing by role and the machine's pinned note (contracts §39, §153) against the real
// server, in the smoke project with people of its own. A manager's phone seeds a machine with a
// note, a work order assigned to Ann (a technician), another assigned to Bob, and a request. Ann's
// phone types the machine's code into **Asset code** on `/scan` (what a scan does) and lands on
// `/assets/<id>?from=scan`: the **Machine note** comes first, above the landing, whose «My work»
// holds her order with **Start** and not Bob's (his sits under «Other open work»); she presses
// Start, then **Edit note** and saves a new text, which the server holds after the sync. An
// operator's phone scans the same label: the edited note first, read-only, above **Report a
// problem**; an operator's note write pushed from a node is refused by the server's matrix, and the
// note is as Ann left it.

import { expect, test } from "@playwright/test";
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
const rig = usePilot("TLS", SMOKE_URL, SMOKE_ADMIN_FILE);

const NOTE = "Belt slips cold. Run it empty for two minutes first.";
const NEW_NOTE = "Belt slips cold. Run it empty for two minutes, then check the guard.";

test("a scan lands on the machine note first, then the technician's own order with Start; the technician edits the note, the operator reads it", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const managerId = await createPerson(p, `Landing manager ${p.tag}`, "manager");
  const annId = await createPerson(p, `Ann ${p.tag}`, "technician");
  const bobId = await createPerson(p, `Bob ${p.tag}`, "technician");
  const olgaId = await createPerson(p, `Olga ${p.tag}`, "operator");
  const seeder = await nodeFor(p, managerId, `Landing manager ${p.tag} phone`);
  const code = `${p.tag}-FIL`;
  const press = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, `Filler ${p.tag}`, code, { machine_note: NOTE }),
  });
  const wo = (title: string, assignee: string) =>
    seeder.write({
      entity: "work_order",
      kind: "create",
      payload: {
        site_id: p.site_id,
        title,
        status: "open",
        priority: "medium",
        assignee_id: assignee,
        asset_id: press.entity_id,
      },
    });
  const mine = await wo(`Change the seal ${p.tag}`, annId);
  await wo(`Bob's guard ${p.tag}`, bobId);
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);

  const ann = await browserFor(browser, p, annId, PHONE);
  const olga = await browserFor(browser, p, olgaId, PHONE);
  /** What a scan does: the code into the Scan page's field opens the machine from a scan. */
  const scan = async (phone: typeof ann) => {
    await waitForRecord(phone.page, "asset", press.entity_id);
    await scanByCode(phone.page, code.toLowerCase());
    await expect(phone.page).toHaveURL(new RegExp(`/assets/${press.entity_id}\\?from=scan$`));
  };
  const top = async (locator: ReturnType<typeof ann.page.getByTestId>) =>
    (await locator.boundingBox())?.y ?? Number.NaN;
  try {
    // Ann: the note first, then her own order with Start; Bob's order is Other open work.
    await scan(ann);
    const note = ann.page.getByTestId("machine-note");
    const landing = ann.page.getByTestId("scan-landing");
    await expect(note.getByTestId("machine-note-text")).toHaveText(NOTE, { timeout: 20_000 });
    await expect(landing).toHaveAttribute("data-role", "technician");
    expect(await top(note)).toBeLessThan(await top(landing));
    const my = landing.getByTestId("landing-mine");
    await expect(my.getByTestId("landing-wo")).toHaveCount(1);
    await expect(my).toContainText(`Change the seal ${p.tag}`);
    await expect(my).not.toContainText(`Bob's guard ${p.tag}`);
    await expect(landing.getByTestId("landing-others")).toContainText(`Bob's guard ${p.tag}`);
    await my.getByTestId("landing-start").click();
    await expect(my.getByTestId("landing-start")).toHaveCount(0);

    // Ann edits the note.
    await note.getByTestId("machine-note-edit").click();
    await note.getByTestId("machine-note-input").fill(`  ${NEW_NOTE}  `);
    await note.getByTestId("machine-note-save").click();
    await expect(note.getByTestId("machine-note-text")).toHaveText(NEW_NOTE);
    await waitForConfirmed(ann.page);
    expect((await seeder.syncOnce()).push?.rejected ?? []).toEqual([]);
    const states = await statesOf(seeder);
    const row = (entity: string, id: string) =>
      states.find((r) => r.entity === entity && r.entity_id === id);
    expect(row("asset", press.entity_id)?.fields.machine_note).toBe(NEW_NOTE);
    expect(row("work_order", mine.entity_id)?.fields.status).toBe("in_progress");

    // Olga: the edited note first and read-only, above Report a problem.
    await scan(olga);
    const olgaNote = olga.page.getByTestId("machine-note");
    await expect(olgaNote.getByTestId("machine-note-text")).toHaveText(NEW_NOTE, {
      timeout: 20_000,
    });
    await expect(olga.page.getByTestId("scan-landing")).toHaveAttribute("data-role", "operator");
    await expect(olgaNote.getByRole("button")).toHaveCount(0);
    expect(await top(olgaNote)).toBeLessThan(
      await top(olga.page.getByRole("link", { name: "Report a problem" }).first()),
    );

    // The server's matrix, not only the button: an operator's note write is refused.
    const olgaNode = await nodeFor(p, olgaId, `Olga ${p.tag} node`);
    await olgaNode.write({
      entity: "asset",
      entity_id: press.entity_id,
      kind: "update",
      payload: { machine_note: "Operator was here" },
    });
    const refused = (await olgaNode.syncOnce()).push?.rejected ?? [];
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason).toMatch(/operator may not update asset/);
    expect((await seeder.syncOnce()).push?.rejected ?? []).toEqual([]);
    const after = await statesOf(seeder);
    expect(
      after.find((r) => r.entity === "asset" && r.entity_id === press.entity_id)?.fields
        .machine_note,
    ).toBe(NEW_NOTE);
  } finally {
    await ann.context.close();
    await olga.context.close();
  }
});
