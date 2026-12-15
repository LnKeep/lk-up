// «Same as last time» (contracts §154) against the real server, in the smoke project with people of
// its own. A manager's phone seeds a machine, a problem and a cause code, a part with stock, and a
// corrective work order fixed three days ago (estimate 1:30, a cause, two bearings issued). Ann, a
// technician, starts a new work order on the machine: the note says it was repaired three days ago,
// **Same as last time** fills the estimate, and **Create work order** writes the work order with
// the earlier one's codes and cause, a `related` link to it and a reservation of the two bearings
// in one push the server accepts. The machine's card prints Repeats.

import { expect, test } from "@playwright/test";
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
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("REP", SMOKE_URL, SMOKE_ADMIN_FILE);
const DAY = 86_400_000;

test("a machine fixed three days ago: the note, Same as last time, and the new work order with its codes, link and reserved parts", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const managerId = await createPerson(p, `Repeat manager ${p.tag}`, "manager");
  const annId = await createPerson(p, `Ann ${p.tag}`, "technician");
  const seeder = await nodeFor(p, managerId, `Repeat manager ${p.tag} phone`);

  const press = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, `Filler ${p.tag}`, `${p.tag}-FIL`, { kind: "machine" }),
  });
  const code = (kind: string, short: string, name: string) =>
    seeder.write({
      entity: "failure_code",
      kind: "create",
      payload: { kind, code: `${short}${p.tag}`.slice(0, 20), name, active: true },
    });
  const problem = await code("problem", "BRD", "Breakdown");
  const cause = await code("cause", "WEA", "Wear");
  // The site's default storeroom is its live one with the greatest id (§100.1): use it; a plant
  // that has none gets one.
  const liveRooms = (await statesOf(seeder))
    .filter(
      (r) =>
        r.entity === "storeroom" && r.fields.site_id === p.site_id && r.fields.deleted_at == null,
    )
    .map((r) => r.entity_id)
    .sort();
  const roomId =
    liveRooms.at(-1) ??
    (
      await seeder.write({
        entity: "storeroom",
        kind: "create",
        payload: { site_id: p.site_id, name: `Store ${p.tag}`, code: `S-${p.tag}` },
      })
    ).entity_id;
  const part = await seeder.write({
    entity: "part",
    kind: "create",
    payload: { site_id: p.site_id, code: `P-${p.tag}`, name: `Bearing ${p.tag}`, unit: "pc" },
  });
  const movement = (delta: number, reason: string, workOrderId?: string) =>
    seeder.write({
      entity: "inventory_movement",
      kind: "append",
      payload: {
        site_id: p.site_id,
        part_id: part.entity_id,
        storeroom_id: roomId,
        delta,
        reason,
        ...(workOrderId ? { work_order_id: workOrderId } : {}),
      },
    });
  await movement(10, "receipt");
  const earlierTitle = `Belt slipping ${p.tag}`;
  const earlier = await seeder.write({
    entity: "work_order",
    kind: "create",
    payload: {
      site_id: p.site_id,
      title: earlierTitle,
      status: "open",
      priority: "medium",
      type: "corrective",
      asset_id: press.entity_id,
      estimate_min: 90,
      problem_code_id: problem.entity_id,
    },
  });
  await seeder.write({
    entity: "work_order",
    entity_id: earlier.entity_id,
    kind: "update",
    payload: { status: "in_progress" },
  });
  await movement(-2, "consumption", earlier.entity_id);
  await seeder.write({
    entity: "work_order",
    entity_id: earlier.entity_id,
    kind: "update",
    payload: {
      status: "done",
      closed_at: Date.now() - 3 * DAY,
      cause: "Belt worn",
      cause_code_id: cause.entity_id,
    },
  });
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);

  const ann = await browserFor(browser, p, annId, PHONE);
  try {
    for (const [entity, id] of [
      ["asset", press.entity_id],
      ["work_order", earlier.entity_id],
      ["failure_code", problem.entity_id],
      ["part", part.entity_id],
    ] as const) {
      await waitForRecord(ann.page, entity, id);
    }
    await ann.page.goto(`/work-orders/new?asset=${press.entity_id}`);
    const note = ann.page.getByTestId("repeat-notice");
    await expect(note).toHaveAttribute("data-kind", "same_machine", { timeout: 20_000 });
    await expect(note).toHaveAttribute("data-days", "3");
    await expect(note).toContainText("This machine was repaired recently");
    await expect(note).toContainText("Fixed 3 days ago");
    await expect(note.getByTestId("repeat-link")).toContainText(earlierTitle);

    await note.getByTestId("repeat-copy").click();
    await expect(note.getByTestId("repeat-copied")).toContainText("estimate 1:30");
    await expect(note.getByTestId("repeat-copied")).toContainText("1 part reserved");
    await expect(ann.page.getByTestId("estimate-input")).toHaveValue("1:30");

    const title = `Belt slipping again ${p.tag}`;
    await ann.page.getByLabel("Title").fill(title);
    await ann.page.getByRole("button", { name: "Create work order" }).click();
    await expect(ann.page).toHaveURL(/\/work-orders\/[0-9A-Z]{26}$/);
    await waitForConfirmed(ann.page);

    expect((await seeder.syncOnce()).push?.rejected ?? []).toEqual([]);
    const states = await statesOf(seeder);
    const made = states.find((r) => r.entity === "work_order" && r.fields.title === title);
    expect(made?.fields).toMatchObject({
      status: "open",
      asset_id: press.entity_id,
      problem_code_id: problem.entity_id,
      cause_code_id: cause.entity_id,
      cause: "Belt worn",
      estimate_min: 90,
    });
    const links = states.filter(
      (r) => r.entity === "wo_link" && r.fields.from_id === made?.entity_id,
    );
    expect(links.map((r) => [r.fields.to_id, r.fields.kind])).toEqual([
      [earlier.entity_id, "related"],
    ]);
    const held = states.filter(
      (r) =>
        r.entity === "part_reservation" &&
        r.fields.work_order_id === made?.entity_id &&
        r.fields.deleted_at == null,
    );
    expect(held.map((r) => [r.fields.part_id, r.fields.storeroom_id, r.fields.qty])).toEqual([
      [part.entity_id, roomId, 2],
    ]);

    // The machine's card prints Repeats; one fix and an open work order are no repeat.
    await ann.page.goto(`/assets/${press.entity_id}`);
    await openRow(ann.page, "downtime");
    await expect(ann.page.getByTestId("reliability-repeats")).toContainText("Repeats: 0", {
      timeout: 20_000,
    });
  } finally {
    await ann.context.close();
  }
});
