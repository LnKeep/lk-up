import { defineConfig, devices } from "@playwright/test";

/**
 * Acceptance run against a real installation (the macOS app on this Mac, plan 5.5): no servers
 * are started here. `LKUP_ACCEPT_URL` is the "Open web app" link the app produced
 * (`https://<LAN IP>:<port>/sign-in?code=XXXX-XXXX`, e.g. from the autopilot's `web` step).
 *
 *   LKUP_ACCEPT_URL='https://192.168.1.20:8434/sign-in?code=ABCD-EFGH' \
 *     bunx playwright test -c e2e/acceptance/playwright.config.ts
 */
const link = process.env.LKUP_ACCEPT_URL;
if (!link) throw new Error("LKUP_ACCEPT_URL is required (the Open web app link)");
const baseURL = new URL(link).origin;

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: "list",
  timeout: 90_000,
  outputDir: "../test-results/acceptance",
  use: {
    baseURL,
    ignoreHTTPSErrors: true,
    locale: "en-US",
    trace: "retain-on-failure",
    ...devices["Desktop Chrome"],
  },
});
