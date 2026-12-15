// Line and area labels (contracts §39) as the smoke admin against the real server: a location
// with a code, ticked in the Locations view → Print labels → one label with the `/l/` QR of this
// server and the code large; the label's target `/locations/:id?from=scan` opens the landing with
// Report a problem here → a request on the place (no asset), which the request page and the triage
// list name by its location; the code typed into the Scan field opens the same landing.

import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

// One run writes everything under this prefix, so the checks never meet another run's data.
const RUN = Date.now().toString(36).toUpperCase();
const ULID = "[0-9A-HJKMNP-TV-Z]{26}";

function idFrom(page: Page, prefix: string): string {
  return new RegExp(`/${prefix}/(${ULID})`).exec(new URL(page.url()).pathname)?.[1] ?? "";
}

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

test("print a line label, scan it to the landing, report a problem on the place", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const name = `E2E ${RUN} Line 7`;
  const code = `L-${RUN}`;

  // A location with a code (managers and up).
  await page.goto("/locations/new");
  const form = page.getByTestId("location-form");
  await form.getByLabel(/^Name/).fill(name);
  await form.getByLabel(/^Code/).fill(code);
  await form.getByRole("button", { name: "Add location" }).click();
  await expect(page).toHaveURL(new RegExp(`/locations/${ULID}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
  const locationId = idFrom(page, "locations");

  // The Locations view: tick it, Print labels → its label with the /l/ QR and the code large.
  await page.goto("/assets");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Assets", { timeout: 20_000 });
  const tree = page.getByTestId("asset-tree-locations");
  await tree.getByRole("checkbox", { name: `Select ${name} for a label` }).check();
  const selection = page.getByTestId("location-selection");
  await expect(selection).toContainText("1 location selected");
  await selection.getByTestId("location-labels-link").click();
  await expect(page).toHaveURL(new RegExp(`/locations/labels\\?ids=${locationId}$`));
  const label = page.getByTestId("label");
  await expect(label).toHaveCount(1);
  await expect(label.locator(".lbl__code")).toHaveText(code);
  await expect(label.locator(".lbl__name")).toHaveText(name);
  await expect(label.locator("[data-qr]")).toHaveAttribute(
    "data-qr",
    new RegExp(`^https://qr\\.linekeeper\\.net/l/${locationId}\\?s=${ULID}$`),
  );
  await expect(page.getByTestId("label-summary")).toContainText("1 label · 1 Letter sheet");

  // The code field takes the location's code (any case) and opens the landing, as a scan does
  // (the field on /assets: /scan opens the camera dialog first where the browser has a detector).
  await page.goto("/assets");
  await page.getByLabel("Asset code").fill(code.toLowerCase());
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/locations/${locationId}\\?from=scan$`));
  const landing = page.getByTestId("scan-landing");
  await expect(landing).toBeVisible();
  await expect(landing.getByTestId("landing-machines")).toContainText(
    "No machine is placed here yet.",
  );

  // Report a problem here → a request on the place with no asset.
  await landing.getByTestId("landing-report-here").click();
  await expect(page).toHaveURL(new RegExp(`/requests/new\\?location=${locationId}$`));
  await expect(page.getByTestId("request-target")).toHaveText(`At ${name}`);
  const report = page.getByTestId("request-form");
  await expect(report.getByLabel(/^Where/)).toHaveValue(locationId);
  await expect(report.getByLabel(/^Asset/)).toHaveValue("");
  const title = `Oil on the floor ${RUN}`;
  await report.getByLabel("What is wrong?").fill(title);
  await report.getByRole("button", { name: "Send report" }).click();
  await expect(page).toHaveURL(new RegExp(`/requests/${ULID}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  await expect(page.getByTestId("req-location")).toHaveText(name);
  await expect(page.getByTestId("req-location").getByRole("link")).toHaveAttribute(
    "href",
    `/locations/${locationId}`,
  );
  await expect(page.getByText(/^REQ-\d+$/)).toBeVisible({ timeout: 30_000 });

  // The triage list names the place where it would name the machine.
  await page.goto("/requests");
  const row = page.getByRole("tabpanel").getByRole("row").filter({ hasText: title });
  await expect(row).toHaveCount(1, { timeout: 20_000 });
  await expect(row).toContainText(`Location: ${name}`);
});
