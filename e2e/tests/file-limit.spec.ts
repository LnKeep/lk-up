// The file limit as a setting against the real server (contracts §74.1): the smoke admin sets
// Settings → Organization → Largest file to 1 MB; Add document then refuses a 2 MB file with the
// number before anything is written, the server refuses the same bytes with `413 too_large
// { max_mb: 1 }`, and a 0.5 MB document is added and its file reaches the server. The limit goes
// back to the default at the end. The other smoke specs upload only small PNGs and CSVs, so the
// short 1 MB window never touches them.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const MB = 1024 * 1024;

test.beforeEach(() => {
  serverOnly();
});

/** Waits until the page's queue is empty: what it wrote has reached the server. */
async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
}

/** Sets Largest file on the Organization page and waits for the server to have it. */
async function setLimit(page: Page, mb: number): Promise<void> {
  await page.goto("/settings/organization");
  const form = page.getByTestId("file-limit-setting");
  await expect(form).toBeVisible({ timeout: 15_000 });
  const input = form.getByLabel("Largest file");
  await input.fill(String(mb));
  const save = form.getByTestId("file-limit-save");
  if (await save.isEnabled()) await save.click();
  await expect(input).toHaveValue(String(mb));
  await synced(page);
}

/** Distinct bytes of `size`: a PDF header, then a pattern seeded by `seed`. */
function pdfBytes(size: number, seed: number): Buffer {
  const out = Buffer.alloc(size, seed % 251);
  out.write("%PDF-1.4\n", 0, "latin1");
  out.writeUInt32BE(Date.now() % 0xffffffff, 16);
  return out;
}

test("an admin sets 1 MB: a 2 MB document is refused with the number, a 0.5 MB one uploads", async ({
  page,
}) => {
  test.slow(); // two settings writes, a document with its upload, the blob round trip
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  const auth = { Authorization: `Bearer ${admin.token}` };
  await signIn(page);
  try {
    await setLimit(page, 1);

    // the web refuses before anything is queued, with the number
    await page.goto("/documents/new");
    const form = page.getByRole("form", { name: "Document" });
    await expect(form).toContainText("Up to 1 MB. PDFs open in the app; other files download.");
    await form.getByLabel("Title").fill("Too big for 1 MB");
    const big = pdfBytes(2 * MB, 7);
    await form
      .getByTestId("doc-file")
      .setInputFiles({ name: "big.pdf", mimeType: "application/pdf", buffer: big });
    await form.getByRole("button", { name: "Add document" }).click();
    await expect(form.getByText("The file is larger than 1 MB.")).toBeVisible();
    await expect(page).toHaveURL(/\/documents\/new$/);
    await expect(page.getByTestId("unsynced-badge")).toHaveCount(0);

    // the server refuses the same bytes with its own number
    const bigSha = createHash("sha256").update(big).digest("hex");
    const chunk = await page.request.put(`/blobs/${bigSha}/chunks/0`, {
      headers: { ...auth, "Content-Type": "application/octet-stream" },
      data: big,
    });
    expect(chunk.status()).toBe(200);
    const complete = await page.request.post(`/blobs/${bigSha}/complete`, {
      headers: auth,
      data: { size: big.byteLength, mime: "application/pdf" },
    });
    expect(complete.status()).toBe(413);
    expect(await complete.json()).toEqual({ error: "too_large", max_mb: 1 });

    // half a megabyte is added, and its file reaches the server
    const small = pdfBytes(MB / 2, 11);
    const smallSha = createHash("sha256").update(small).digest("hex");
    await form.getByLabel("Title").fill("Half a megabyte");
    await form
      .getByTestId("doc-file")
      .setInputFiles({ name: "small.pdf", mimeType: "application/pdf", buffer: small });
    await form.getByRole("button", { name: "Add document" }).click();
    await expect(page).toHaveURL(/\/documents\/[0-9A-Z]{26}$/, { timeout: 15_000 });
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Half a megabyte");
    await synced(page);
    await expect
      .poll(
        async () => (await page.request.head(`/blobs/${smallSha}`, { headers: auth })).status(),
        { timeout: 20_000 },
      )
      .toBe(200);
  } finally {
    // the default again, whatever happened above: the other specs' server keeps 25 MB
    await setLimit(page, 25);
  }
});
