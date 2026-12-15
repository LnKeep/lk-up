// Voice notes (contracts §161) against the real server and Chromium's real MediaRecorder: on a machine
// the smoke admin records a few seconds, Discard attaches nothing, a second take is saved and listed
// with a player, the server holds an audio blob with `nosniff` that only a signed-in person reads,
// and after a reload the note still plays. A second test saves a note with the network cut: it shows
// with its player from the device's queue at once and reaches the server on reconnect.
//
// The microphone is a Web Audio tone handed to `getUserMedia` by an init script, not Chromium's fake
// device (`--use-fake-device-for-media-stream`): on this Mac that device waits for the system's
// microphone permission for ever, a prompt no test can answer. Everything after the stream is real:
// the recorder, the container bytes the server sniffs, the queue, the upload, the player.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36).toUpperCase();
const ULID_PATH = /\/assets\/([0-9A-HJKMNP-TV-Z]{26})$/;

test.beforeEach(async ({ page }) => {
  serverOnly();
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext();
      await context.resume();
      const tone = context.createOscillator();
      const out = context.createMediaStreamDestination();
      tone.connect(out);
      tone.start();
      return out.stream;
    };
  });
});

/** A machine made in the app; the browser is left on its page. */
async function newMachine(page: Page, label: string): Promise<void> {
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(`E2E ${RUN} ${label}`);
  await form.getByRole("button", { name: "Add asset" }).click();
  await page.waitForURL(ULID_PATH);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`E2E ${RUN} ${label}`, {
    timeout: 20_000,
  });
}

/** Record for a moment and press Stop: the review (player, Save, Discard) is on screen. */
async function takeOne(page: Page): Promise<void> {
  const section = page.getByTestId("voice-notes");
  await section.getByTestId("voice-record").click();
  await expect(section.getByTestId("voice-live")).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(1500);
  await section.getByTestId("voice-stop").click();
  await expect(section.getByTestId("voice-review")).toBeVisible({ timeout: 10_000 });
}

test("a voice note on a machine: Discard attaches nothing, Save lists a player, the server holds an audio blob, and it plays after a reload", async ({
  page,
}) => {
  test.slow();
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  const auth = { Authorization: `Bearer ${admin.token}` };
  await signIn(page);
  await newMachine(page, "Voice press");
  const section = page.getByTestId("voice-notes");
  await expect(section).toBeVisible({ timeout: 20_000 });
  await expect(section.getByText("No voice notes.")).toBeVisible();

  // a first take, heard in the review and thrown away: nothing is attached
  await takeOne(page);
  await expect(section.getByTestId("voice-preview")).toHaveAttribute("src", /^blob:/);
  await section.getByTestId("voice-discard").click();
  await expect(section.getByTestId("voice-review")).toHaveCount(0);
  await expect(section.getByTestId("voice-player")).toHaveCount(0);
  await expect(section.getByText("No voice notes.")).toBeVisible();

  // a second take is saved: a player in the list
  await takeOne(page);
  await section.getByTestId("voice-save").click();
  await expect(section.getByTestId("voice-saved")).toBeVisible({ timeout: 10_000 });
  const player = section.getByTestId("voice-player");
  await expect(player).toHaveCount(1, { timeout: 15_000 });
  const sha = (await player.getAttribute("data-sha")) ?? "";
  expect(sha).toMatch(/^[0-9a-f]{64}$/);

  // the server holds an audio blob: the sniffed container, nosniff, no sign-in no bytes
  await expect
    .poll(async () => (await page.request.head(`/blobs/${sha}`, { headers: auth })).status(), {
      timeout: 20_000,
    })
    .toBe(200);
  const served = await page.request.get(`/blobs/${sha}`, { headers: auth });
  expect(served.headers()["content-type"]).toMatch(/^audio\/(mp4|webm|ogg)$/);
  expect(served.headers()["x-content-type-options"]).toBe("nosniff");
  expect((await served.body()).byteLength).toBeGreaterThan(500);
  expect((await page.request.get(`/blobs/${sha}`)).status()).toBe(401);

  // after a reload the note comes back from the server and the browser opens it
  await page.reload();
  const again = page.getByTestId("voice-notes").getByTestId("voice-player");
  await expect(again).toHaveCount(1, { timeout: 20_000 });
  await expect(again.locator("audio")).toHaveAttribute("src", /^blob:/, { timeout: 20_000 });
  await expect
    .poll(() => again.locator("audio").evaluate((el) => (el as HTMLAudioElement).readyState), {
      timeout: 20_000,
    })
    .toBeGreaterThanOrEqual(1);
  expect(await again.locator("audio").evaluate((el) => (el as HTMLAudioElement).error)).toBeNull();
});

test("a note saved with the network cut shows its player at once and reaches the server on reconnect", async ({
  page,
  context,
}) => {
  test.slow();
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  const auth = { Authorization: `Bearer ${admin.token}` };
  await signIn(page);
  await newMachine(page, "Offline press");
  const section = page.getByTestId("voice-notes");
  await expect(section).toBeVisible({ timeout: 20_000 });

  await context.setOffline(true);
  try {
    await takeOne(page);
    await section.getByTestId("voice-save").click();
    await expect(section.getByTestId("voice-saved")).toBeVisible({ timeout: 10_000 });
    const player = section.getByTestId("voice-player");
    await expect(player).toHaveCount(1, { timeout: 15_000 });
    await expect(player.locator("audio")).toHaveAttribute("src", /^blob:/, { timeout: 15_000 });
    const sha = (await player.getAttribute("data-sha")) ?? "";
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    await context.setOffline(false);
    await expect
      .poll(async () => (await page.request.head(`/blobs/${sha}`, { headers: auth })).status(), {
        timeout: 60_000,
      })
      .toBe(200);
  } finally {
    await context.setOffline(false);
  }
});
