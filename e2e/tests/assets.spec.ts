// Assets and locations (plan 4.2, 5.8; contracts §21) as the smoke admin against the real server:
// a location and an asset in it (the server numbers the asset), the asset page with its QR, a
// photo attached online, the code field on /assets. The 150-row import and the label sheets are
// in assets-import.spec.ts (their own project, after the smoke tests).

import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

// One run writes everything under this prefix, so the checks never meet another run's data.
const RUN = Date.now().toString(36).toUpperCase();

/** A valid 8 × 8 PNG (a red square). */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFTEMLQkAk/g/wQnDjsgAAAAASUVORK5CYII=",
  "base64",
);

async function openAssets(page: Page): Promise<void> {
  await page.goto("/assets");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Assets", { timeout: 20_000 });
}

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

test("add a location and an asset, open it, attach a photo, find it by its code", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await openAssets(page);
  await page.getByRole("link", { name: "Add location" }).click();
  await expect(page).toHaveURL(/\/locations\/new$/);
  const locationForm = page.getByTestId("location-form");
  await locationForm.getByLabel(/^Name/).fill(`E2E ${RUN} Hall A`);
  await locationForm.getByRole("button", { name: "Add location" }).click();
  await expect(page).toHaveURL(/\/locations\/[0-9A-Z]{26}$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`E2E ${RUN} Hall A`);

  await page.getByRole("link", { name: "Add asset here" }).click();
  const assetForm = page.getByTestId("asset-form");
  await assetForm.getByLabel(/^Name/).fill(`Press ${RUN}`);
  await assetForm.getByLabel(/^Manufacturer/).fill("Schuler");
  await assetForm.getByLabel(/^Criticality/).selectOption("high");
  await assetForm.getByRole("button", { name: "Add asset" }).click();
  await expect(page).toHaveURL(/\/assets\/[0-9A-Z]{26}$/);
  const assetUrl = page.url();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Press ${RUN}`);
  // no code in the form: the server numbers the asset and the receipt brings the code back
  await expect(page.getByTestId("asset-code")).toHaveText(/^A-\d{4,}$/, { timeout: 30_000 });
  const code = (await page.getByTestId("asset-code").textContent()) ?? "";
  await expect(page.getByTestId("asset-location")).toHaveText(`E2E ${RUN} Hall A`);
  // contracts §183.3: «A-0001 · Machine», and a high criticality reads «critical to the line»
  await expect(page.getByTestId("asset-code")).toHaveText(code);
  await expect(page.getByText("· critical to the line")).toBeVisible();
  // the QR names this asset on this server
  const qr = page.getByRole("img", { name: `QR code of Press ${RUN}` });
  await expect(qr).toBeVisible();
  const id = assetUrl.split("/").pop() ?? "";
  await expect(qr).toHaveAttribute(
    "data-qr",
    new RegExp(`^https://qr\\.linekeeper\\.net/a/${id}\\?s=[0-9A-Z]{26}$`),
  );
  const bar = page.getByTestId("asset-actions");
  // contracts §183.4: from 900 px the bar shows the first three buttons (Quick fix is the second)
  // and ⋯ for the rest — «Tell the mechanic» (contracts §165) is the first of them; Edit is a link
  // in the header
  await expect(bar.getByRole("link")).toHaveText(["New work order", "Report a problem"]);
  await expect(bar.getByTestId("asset-primary")).toHaveText("New work order");
  await bar.getByTestId("asset-more").click();
  await expect(page.getByTestId("asset-more-sheet").getByRole("menuitem")).toHaveText([
    "Tell the mechanic",
    "Print label",
  ]);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("asset-edit")).toBeVisible();

  // a photo, online: uploaded, linked, shown from the server
  await expect(page.getByText("No photo yet.")).toBeVisible();
  await page.getByTestId("asset-photo-input").setInputFiles({
    name: "press.png",
    mimeType: "image/png",
    buffer: PNG,
  });
  const photo = page.getByTestId("asset-photo");
  await expect(photo).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(() => photo.evaluate((img) => (img as HTMLImageElement).naturalWidth), {
      timeout: 15_000,
    })
    .toBe(8);
  await expect(page.getByRole("button", { name: "Replace photo" })).toBeVisible();
  await page.getByRole("button", { name: "Enlarge the photo" }).click();
  await expect(page.getByRole("dialog", { name: `Press ${RUN}` })).toBeVisible();
  await page.keyboard.press("Escape");

  // after a reload the photo comes from the confirmed replica and the server's blob
  await page.reload();
  await expect(page.getByTestId("asset-photo")).toBeVisible({ timeout: 20_000 });

  // the code field on /assets opens it (any case), as a scan does (`?from=scan`, contracts §39)
  await openAssets(page);
  await page.getByLabel("Asset code").fill(code.toLowerCase());
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(`${assetUrl}?from=scan`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Press ${RUN}`);
});
