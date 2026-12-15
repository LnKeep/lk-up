// The blob queue (contracts §23, plan 5.2 "operations first, then blobs"): a technician on a
// browser attaches a photo to a work order while the browser is offline — through the app's own
// `lib/blobs.ts` `attach`, driven by the test hook because no screen attaches yet on this branch.
// The op and the bytes wait on the device ("Photos waiting: 1" on /sync, nothing on the server);
// when the network comes back the loop pushes the op, then uploads the bytes, and the manager's
// node can read the photo through the attachment link.

import { createHash } from "node:crypto";
import type { Op } from "@lkup/sync";
import { expect, type Page, test } from "@playwright/test";
import { goToSyncPage, hooks, openBrowserAs, waitForRecord } from "./browser.ts";
import { newWorkOrder, useWorld } from "./world.ts";

const world = useWorld("s23");

/** The parts of `window.__lkup` this file adds to the ones `browser.ts` types. */
interface BlobHooks {
  attach(input: {
    entity: string;
    entity_id: string;
    kind: string;
    mime: string;
    bytes: number[];
  }): Promise<{ sha: string; pending: boolean; op: Op }>;
  node: { pendingBlobs(): Array<{ sha: string; attempts: number }> } | null;
}

type BlobHookWindow = Window & { __lkup?: BlobHooks };

function attachOffline(page: Page, workOrderId: string, bytes: number[]) {
  return page.evaluate(
    async ({ workOrderId, bytes }) => {
      const hook = (window as BlobHookWindow).__lkup;
      if (!hook) throw new Error("window.__lkup is not installed");
      const res = await hook.attach({
        entity: "work_order",
        entity_id: workOrderId,
        kind: "photo",
        mime: "image/jpeg",
        bytes,
      });
      return { sha: res.sha, pending: res.pending, op_id: res.op.op_id };
    },
    { workOrderId, bytes },
  );
}

function pendingBlobs(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const hook = (window as BlobHookWindow).__lkup;
    if (!hook) throw new Error("window.__lkup is not installed");
    return (hook.node?.pendingBlobs() ?? []).map((b) => b.sha);
  });
}

test("a photo attached offline reaches the server after the browser is back online", async ({
  browser,
}) => {
  const w = world();
  const tech = await w.admin.createPerson("Technician s23 browser", "technician", w.site_id);
  const wo = await newWorkOrder(w, w.manager, { assignee_id: tech, title: "photo taken offline" });
  const { context, page } = await openBrowserAs(browser, await w.admin.createInvite(tech));
  const h = hooks(page);
  await waitForRecord(page, "work_order", wo);

  // 1. Offline: the attach succeeds, the op and the bytes wait on the device.
  await context.setOffline(true);
  const bytes = Array.from({ length: 300_000 }, (_, i) => (i * 7 + (i >> 8)) & 0xff);
  const sha = createHash("sha256").update(Buffer.from(bytes)).digest("hex");
  const res = await attachOffline(page, wo, bytes);
  expect(res).toMatchObject({ sha, pending: true });
  expect((await h.pending()).map((o) => o.op_id)).toEqual([res.op_id]);
  expect(await pendingBlobs(page)).toEqual([sha]);
  await goToSyncPage(page); // inside the SPA: a document load fails offline
  await expect(page.getByTestId("photos-waiting")).toHaveText("1");
  expect((await w.manager.headBlob(sha)).status).toBe(404);

  // 2. Online: the op goes, then the bytes; the board empties.
  await context.setOffline(false);
  await expect
    .poll(() => pendingBlobs(page), {
      timeout: 45_000,
      message: "the photo never left the browser",
    })
    .toEqual([]);
  expect(await h.pending()).toEqual([]);
  await expect(page.getByTestId("photos-waiting")).toHaveText("0");

  // 3. The manager sees the link and reads the same bytes through it.
  await w.manager.syncOnce();
  const links = w.manager.client.replica
    .states()
    .filter((s) => s.entity === "attachment_link" && s.fields.blob_sha === sha);
  expect(links.map((s) => s.fields.entity_id)).toEqual([wo]);
  const got = await w.manager.getBlob(sha);
  expect(got.status).toBe(200);
  const body = await got.response.body();
  expect(body.byteLength).toBe(bytes.length);
  expect(createHash("sha256").update(body).digest("hex")).toBe(sha);
  await context.close();
});
