// Opening the local database when someone else holds it (contracts §125), against the real server.
//
// The web replica is wa-sqlite on OPFS in a worker; the worker takes the Web Lock `ahp:/lkup-client`
// and then the access handles of the three database files. Before §125 an open that could not get
// either waited without a limit and said nothing (the lock), or gave up after 2.9 s and fell back to
// an in-memory database, whose new node identity signed the person out (the files). A second page of
// the same browser profile plays the holder: another tab that is frozen or suspended, or a previous
// page whose worker is still letting go.

import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

type HolderWindow = Window & { __holder?: { worker: Worker; events: string[] } };

test.beforeEach(async ({ page }) => {
  serverOnly();
  // `window.__lkup` (the storage backend) for this signed-in browser, as `openBrowser` sets it.
  await page.context().addInitScript(() => {
    localStorage.setItem("lkup.test_hooks", "1");
  });
  await signIn(page);
});

/**
 * A second page of the same profile (a plain JSON document: no app, no database of its own) that
 * holds, from a worker, either the Web Lock (until `release`) or the access handles of the three
 * database files for `holdMs` without the lock. Resolves once it holds.
 */
async function startHolder(
  page: Page,
  mode: "lock" | "files",
  holdMs = 6000,
): Promise<{ holder: Page; release: () => Promise<void> }> {
  const holder = await page.context().newPage();
  await holder.goto("/api/health");
  await holder.evaluate(
    async ({ mode, holdMs }) => {
      const src = `
        self.onmessage = async (e) => {
          const { mode, holdMs } = e.data;
          if (mode === "lock") {
            navigator.locks.request("ahp:/lkup-client", () => new Promise((release) => {
              postMessage("held");
              self.onmessage = () => { release(); postMessage("released"); };
            }));
            return;
          }
          const root = await navigator.storage.getDirectory();
          const handles = [];
          for (const name of ["lkup-client", "lkup-client-journal", "lkup-client-wal"]) {
            const file = await root.getFileHandle(name, { create: true });
            handles.push(await file.createSyncAccessHandle());
          }
          postMessage("held");
          setTimeout(() => {
            for (const h of handles) h.close();
            postMessage("released");
          }, holdMs);
        };`;
      const worker = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
      const events: string[] = [];
      (window as HolderWindow).__holder = { worker, events };
      await new Promise<void>((resolve, reject) => {
        worker.onerror = (e) => reject(new Error(e.message));
        worker.onmessage = (e) => {
          events.push(String(e.data));
          if (e.data === "held") resolve();
        };
        worker.postMessage({ mode, holdMs });
      });
    },
    { mode, holdMs },
  );
  const release = async () => {
    await holder.evaluate(async () => {
      const h = (window as HolderWindow).__holder;
      if (!h) return;
      if (!h.events.includes("released")) h.worker.postMessage("release");
      while (!h.events.includes("released")) await new Promise((r) => setTimeout(r, 50));
    });
  };
  return { holder, release };
}

async function storageBackend(page: Page): Promise<string | null> {
  return page.evaluate(
    () =>
      (window as Window & { __lkup?: { storage: { backend: string } | null } }).__lkup?.storage
        ?.backend ?? null,
  );
}

test("another tab holds the database lock: the splash says so and offers Reload; when it lets go the page opens on OPFS and stays signed in", async ({
  page,
}) => {
  test.setTimeout(90_000);
  // Leave the app: its worker lets go of the lock, the holder takes it.
  await page.goto("/api/health");
  const { release } = await startHolder(page, "lock");

  await page.goto("/parts");
  // Positive first: the page is waiting for its database, nothing else is on it.
  await expect(page.getByText(/opening the local database/i)).toBeVisible();
  // Before §125 this stayed «Opening the local database…» for the whole hold, with no way out.
  await expect(
    page.getByText(
      "Still opening the local database. If LineKeeper Up is open in another tab or window, close it — or reload this page.",
    ),
  ).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("button", { name: "Reload" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/parts");

  await release();
  await expect(page.getByTestId("avatar-menu")).toBeVisible({ timeout: 5_000 });
  expect(await storageBackend(page)).toBe("opfs");
  expect(new URL(page.url()).pathname).toBe("/parts");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Parts");
  await expect(page.getByRole("button", { name: "Reload" })).toHaveCount(0);
});

test("the database files are busy for six seconds without the lock: the open waits and ends on OPFS, never on the sign-in page", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto("/api/health");
  const { release } = await startHolder(page, "files", 6000);

  await page.goto("/parts");
  // Positive first: the page is waiting. Before §125 it gave up after 2.9 s, opened an in-memory
  // database under a new node identity and landed on /sign-in.
  await expect(page.getByText(/opening the local database/i)).toBeVisible();
  // The whole wait is on /parts: sample it for as long as the files are held.
  const visited = new Set<string>();
  const sampling = (async () => {
    const until = Date.now() + 7_000;
    while (Date.now() < until) {
      visited.add(new URL(page.url()).pathname);
      await page.waitForTimeout(100);
    }
  })();
  await release();
  await sampling;
  expect([...visited]).toEqual(["/parts"]);

  await expect(page.getByTestId("avatar-menu")).toBeVisible({ timeout: 10_000 });
  expect(await storageBackend(page)).toBe("opfs");
  expect(new URL(page.url()).pathname).toBe("/parts");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Parts");
});
