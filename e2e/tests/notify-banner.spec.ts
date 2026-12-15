// The open app shows a notification at once (contracts §175), against the real server, in the smoke
// project with people of its own: a manager Mia (an emulated node) and a technician Tom (a phone-sized
// browser profile on Home).
//
// 1. Mia assigns Tom a work order. Within 2 seconds of her push Tom's page shows a banner under the
//    top rail with the site's name and «WO-n assigned to you: …», and the server lists his device
//    among its notification streams (`via: app`).
// 2. A second work order stacks above the first. Tom's pulls are held meanwhile, so his replica has
//    no notification row yet: his bell (the badge on the rail's bell) says 2 all the same, and says 2 after the
//    pulls are let through and the rows arrive (one count per id).
// 3. A tap on the first banner opens its work order, the banner leaves, the other stays, the bell
//    says 1 and the row is read in Tom's list while the other is not.
// 4. With «Banners in the app» off on Tom's screen (contracts §175.6, the key Settings writes) a third
//    work order is counted by the bell and shows no banner.

import { expect, type Route, test } from "@playwright/test";
import {
  adminCall,
  browserFor,
  createPerson,
  nodeFor,
  PHONE,
  sessionToken,
  usePilot,
} from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { hooks, waitForConfirmed } from "./sync/browser.ts";
import { workOrder } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("NBN", SMOKE_URL, SMOKE_ADMIN_FILE);

/** Contracts §175: a banner is on the page this long after the push at the latest. */
const BANNER_WITHIN_MS = 2_000;

interface Plant {
  sites: Array<{ id: string; name: string }>;
}

test("a notification shows at once as a banner on the open page; a second one stacks, the bell counts both before the sync, a tap opens the work order and reads the row", async ({
  browser,
}, testInfo) => {
  test.setTimeout(240_000);
  const p = rig();
  const tag = `${p.tag}A`;
  const plant = await adminCall<Plant>(p, "GET", "/api/admin/plant");
  const siteName = plant.sites.find((s) => s.id === p.site_id)?.name;
  if (!siteName) throw new Error("the pilot site has no name");
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const mia = await nodeFor(p, miaId, `Mia ${tag} node`);
  const tom = await browserFor(browser, p, tomId, PHONE);
  const assign = async (title: string) => {
    const made = await mia.write({
      entity: "work_order",
      kind: "create",
      payload: workOrder({ site_id: p.site_id, title, priority: "high", assignee_id: tomId }),
    });
    const before = Date.now();
    expect((await mia.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);
    return { id: made.entity_id, before, pushed: Date.now() };
  };
  try {
    await tom.page.goto("/");
    await expect(
      tom.page
        .getByRole("navigation", { name: "Quick actions" })
        .getByRole("link", { name: "My work · 0" }),
    ).toBeVisible({ timeout: 30_000 });

    // His open page is on the server's list of streams before Mia pushes (a frame written earlier
    // would reach nobody: a first connect has no backlog).
    const token = await sessionToken(tom.page);
    const streams = async (): Promise<string[]> => {
      const res = await tom.page.request.get("/api/session/notifications", {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status(), "GET /api/session/notifications").toBe(200);
      return ((await res.json()) as { streams: Array<{ via: string }> }).streams.map((s) => s.via);
    };
    await expect.poll(streams, { timeout: 15_000 }).toEqual(["app"]);

    // The pulls wait, so that what Tom sees now can only have come by the stream.
    const held: Route[] = [];
    let letThrough = false;
    await tom.page.route("**/sync/pull**", (route) => {
      if (letThrough) return route.continue();
      held.push(route);
      return undefined;
    });

    // 1. The banner, within 2 s of the push.
    const first = `Banner pump ${tag}`;
    const one = await assign(first);
    const banners = tom.page.getByTestId("notify-banner");
    await expect(banners).toHaveCount(1, { timeout: BANNER_WITHIN_MS });
    const latency = Date.now() - one.pushed;
    testInfo.annotations.push({
      type: "banner-latency",
      description: `${latency} ms after the push answered (${Date.now() - one.before} ms with the push itself)`,
    });
    const banner = banners.first();
    await expect(banner).toContainText(siteName);
    await expect(banner.getByRole("link")).toContainText(
      new RegExp(`WO-\\d+ assigned to you: ${first}$`),
    );
    expect((await banner.boundingBox())?.y ?? 0, "under the top rail").toBeGreaterThanOrEqual(56);

    // 2. A second one stacks above it; the bell counts both with no row in the replica.
    const second = `Banner lathe ${tag}`;
    await assign(second);
    await expect(banners).toHaveCount(2, { timeout: BANNER_WITHIN_MS });
    await expect(banners.first()).toContainText(second);
    await expect(banners.last()).toContainText(first);
    const bell = tom.page.getByTestId("rail-bell").getByTestId("count-badge");
    await expect(bell).toHaveText("2");
    const notificationRows = async () =>
      (await hooks(tom.page).replicaKeys()).filter((k) => k.startsWith("notification/"));
    expect(await notificationRows(), "no pull has reached the replica").toEqual([]);

    // The pulls go through: both rows arrive, the count stays 2.
    letThrough = true;
    for (const route of held.splice(0)) await route.continue();
    await expect.poll(async () => (await notificationRows()).length, { timeout: 30_000 }).toBe(2);
    await expect(bell).toHaveText("2");

    // 3. A tap on the older banner opens its work order and reads its row.
    await banners.filter({ hasText: first }).getByRole("link").click();
    await expect(tom.page).toHaveURL(new RegExp(`/work-orders/${one.id}$`));
    await expect(banners.filter({ hasText: first })).toHaveCount(0);
    await expect(banners.filter({ hasText: second })).toHaveCount(1);
    await expect(bell).toHaveText("1");
    await waitForConfirmed(tom.page);
    await tom.page.goto("/notifications");
    const list = tom.page.getByTestId("notification-list");
    await expect(list.getByRole("link", { name: new RegExp(first) })).toHaveAttribute(
      "data-unread",
      "false",
      { timeout: 30_000 },
    );
    await expect(list.getByRole("link", { name: new RegExp(second) })).toHaveAttribute(
      "data-unread",
      "true",
    );

    // 4. Banners in the app off for this screen: the stream still counts, nothing is drawn. The page
    // was loaded afresh by the goto above: wait for its stream, switch, then Mia assigns the third.
    await expect.poll(streams, { timeout: 15_000 }).toEqual(["app"]);
    await tom.page.evaluate(() => localStorage.setItem("lkup.notify.banners", "off"));
    await assign(`Banner press ${tag}`);
    await expect(bell).toHaveText("2", { timeout: BANNER_WITHIN_MS });
    await expect(banners).toHaveCount(0);
  } finally {
    await tom.context.close();
  }
});
