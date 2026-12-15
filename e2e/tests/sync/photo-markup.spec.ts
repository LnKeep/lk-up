// Photo markup (contracts §83): a technician on a phone-sized browser takes a photo on a work
// order while offline, opens it, Mark up → draws an arrow with the finger (the pointer) and puts
// a label, Undo / Redo, Save — still offline: two photos and two links wait on the device. Back
// online, both reach the server; a manager at the desk sees the marked-up photo first with its
// «Marked up» chip and the original beside it, and the viewer switches to the original. The
// server's link names the original in `source_sha`; the saved JPEG keeps the photo's size.

import { expect, type Page, test } from "@playwright/test";
import { hooks, openBrowserAs, waitForRecord } from "./browser.ts";
import { newWorkOrder, useWorld } from "./world.ts";

const world = useWorld("pho");

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };

type BlobHookWindow = Window & {
  __lkup?: { node: { pendingBlobs(): Array<{ sha: string }> } | null };
};

function pendingBlobs(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const hook = (window as BlobHookWindow).__lkup;
    if (!hook) throw new Error("window.__lkup is not installed");
    return (hook.node?.pendingBlobs() ?? []).map((b) => b.sha);
  });
}

/** A 640 × 480 JPEG made by the browser itself (a real picture the canvas can decode). */
async function cameraShot(page: Page): Promise<Buffer> {
  const bytes = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(640, 480);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no 2D context");
    const sky = ctx.createLinearGradient(0, 0, 640, 480);
    sky.addColorStop(0, "#4a6a8a");
    sky.addColorStop(1, "#9ab0c4");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 640, 480);
    ctx.fillStyle = "#333";
    ctx.fillRect(220, 160, 200, 160); // the pump
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  });
  return Buffer.from(bytes);
}

/** A drag with the primary pointer from one point of the canvas to another, in fractions. */
async function drag(page: Page, from: [number, number], to: [number, number]): Promise<void> {
  const box = await page.getByTestId("markup-canvas").boundingBox();
  if (!box) throw new Error("the canvas has no box");
  const at = ([fx, fy]: [number, number]) => [box.x + box.width * fx, box.y + box.height * fy];
  const [x0, y0] = at(from) as [number, number];
  const [x1, y1] = at(to) as [number, number];
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x1, y1, { steps: 10 });
  await page.mouse.up();
}

test("a photo marked up offline on the phone reaches the desk beside its original", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const w = world();
  const tech = await w.admin.createPerson("Technician pho phone", "technician", w.site_id);
  const wo = await newWorkOrder(w, w.manager, { assignee_id: tech, title: "pump leak, see photo" });

  // 1. The phone: the work order open, then the network goes.
  const phone = await openBrowserAs(browser, await w.admin.createInvite(tech), { context: PHONE });
  const page = phone.page;
  await waitForRecord(page, "work_order", wo);
  await page.goto(`/work-orders/${wo}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("pump leak, see photo", {
    timeout: 20_000,
  });
  const shot = await cameraShot(page);
  await phone.context.setOffline(true);

  // 2. Offline: the photo, then Mark up on it.
  await page.getByLabel("Add photo").setInputFiles({
    name: "pump.jpg",
    mimeType: "image/jpeg",
    buffer: shot,
  });
  const timeline = page.getByTestId("wo-timeline");
  await expect(timeline.locator("[data-kind=attachment]")).toHaveCount(1);
  await timeline.getByRole("img", { name: "Photo" }).click();
  const viewer = page.getByTestId("photo-viewer");
  await viewer.getByRole("button", { name: "Mark up" }).click();
  const editor = page.getByTestId("photo-markup");
  await expect(editor).toBeVisible();
  await expect(editor.getByText("Opening the photo…")).toHaveCount(0);
  await expect(editor.getByRole("button", { name: "Save" })).toBeDisabled();

  // an arrow with one finger, then a label; Undo takes the label back, Redo returns it
  await expect(editor.getByRole("button", { name: "Arrow" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await drag(page, [0.2, 0.25], [0.48, 0.45]);
  await expect(editor.getByRole("button", { name: "Undo" })).toBeEnabled();
  await editor.getByRole("button", { name: "Text" }).click();
  await editor.getByLabel("Label text").fill("Leak here");
  const box = await page.getByTestId("markup-canvas").boundingBox();
  if (!box) throw new Error("the canvas has no box");
  await page.mouse.click(box.x + box.width * 0.15, box.y + box.height * 0.2);
  await editor.getByRole("button", { name: "Undo" }).click();
  await expect(editor.getByRole("button", { name: "Redo" })).toBeEnabled();
  await editor.getByRole("button", { name: "Redo" }).click();
  await expect(editor.getByRole("button", { name: "Redo" })).toBeDisabled();
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor).toHaveCount(0);
  await expect(viewer).toHaveCount(0);

  // the marked-up copy shows first with its chip, the original after it; all of it on the device
  await expect(timeline.locator("[data-kind=attachment]")).toHaveCount(2);
  const copyEntry = timeline.locator("[data-kind=attachment]").nth(1);
  await expect(copyEntry.getByTestId("photo-chip")).toHaveText("Marked up");
  await expect(copyEntry.getByRole("img")).toHaveCount(2);
  const [copySha, originalSha] = await copyEntry
    .locator("button[data-sha]")
    .evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.sha ?? ""));
  expect(copySha).toMatch(/^[0-9a-f]{64}$/);
  expect(originalSha).toMatch(/^[0-9a-f]{64}$/);
  expect(copySha).not.toBe(originalSha);
  expect((await pendingBlobs(page)).sort()).toEqual([copySha, originalSha].sort());
  const links = (await hooks(page).pending()).filter((o) => o.entity === "attachment_link");
  expect(links.map((o) => [o.payload.blob_sha, o.payload.source_sha ?? null])).toEqual([
    [originalSha, null],
    [copySha, originalSha],
  ]);

  // 3. Online: the ops, then both photos, leave the phone.
  await phone.context.setOffline(false);
  await expect
    .poll(() => pendingBlobs(page), { timeout: 45_000, message: "the photos never left" })
    .toEqual([]);
  expect((await w.manager.headBlob(copySha as string)).status).toBe(200);

  // 4. The server's link names the original.
  await w.manager.syncOnce();
  const serverLinks = w.manager.client.replica
    .states()
    .filter((s) => s.entity === "attachment_link" && s.fields.entity_id === wo)
    .map((s) => [s.fields.blob_sha, s.fields.source_sha ?? null]);
  expect(serverLinks).toEqual(
    expect.arrayContaining([
      [originalSha, null],
      [copySha, originalSha],
    ]),
  );

  // 5. The desk: the marked-up photo first, the original beside it; the viewer switches.
  const deskPerson = await w.admin.createPerson("Manager pho desk", "manager", w.site_id);
  const desk = await openBrowserAs(browser, await w.admin.createInvite(deskPerson));
  await waitForRecord(desk.page, "work_order", wo);
  await desk.page.goto(`/work-orders/${wo}`);
  const deskTimeline = desk.page.getByTestId("wo-timeline");
  await expect(deskTimeline.locator("[data-kind=attachment]")).toHaveCount(2, { timeout: 15_000 });
  const deskCopy = deskTimeline.locator("[data-kind=attachment]").nth(1);
  await expect(deskCopy.getByTestId("photo-chip")).toHaveText("Marked up");
  const marked = deskCopy.getByRole("img", { name: "Marked-up photo" });
  const original = deskCopy.getByRole("img", { name: "Original photo" });
  // both pictures load from the server; the marked-up JPEG keeps the photo's own size
  await expect
    .poll(() => marked.evaluate((img) => (img as HTMLImageElement).naturalWidth))
    .toBe(640);
  expect(await marked.evaluate((img) => (img as HTMLImageElement).naturalHeight)).toBe(480);
  await expect
    .poll(() => original.evaluate((img) => (img as HTMLImageElement).naturalWidth))
    .toBe(640);
  await marked.click();
  const deskViewer = desk.page.getByTestId("photo-viewer");
  await expect(deskViewer.getByTestId("photo-viewer-img")).toHaveAttribute(
    "data-sha",
    copySha as string,
  );
  await deskViewer.getByRole("button", { name: "Show original" }).click();
  await expect(deskViewer.getByTestId("photo-viewer-img")).toHaveAttribute(
    "data-sha",
    originalSha as string,
  );
  await expect(deskViewer.getByRole("heading")).toHaveText("Original photo");

  await phone.context.close();
  await desk.context.close();
});
