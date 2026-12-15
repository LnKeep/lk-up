// Store screenshots for the LK Up phone app, taken from the web bundle the app embeds (the same
// `apps/web/dist`), rendered by headless Chromium at the geometry Apple wants:
//   iPhone 6.9"  440×956 CSS px × 3 = 1320×2868   (set APP_IPHONE_67)
//   iPad 13"     1032×1376 CSS px × 2 = 2064×2752 (set APP_IPAD_PRO_3GEN_129)
// Same approach as LK Go (lk-go/store/tools/shots.js); no status bar, like those.
//
// Why not the simulator: GoogleMLKit 7 ships no arm64 simulator slice (EXCLUDED_ARCHS in the pods
// xcconfig), and the iOS 26 simulator runtime no longer runs x86_64 apps, so the app cannot be
// installed in a simulator on this Mac (2026-10-07).
//
// Needs a demo server (LKUP_DEMO=1 on a fresh data directory) and FOUR unused demo invites: the
// client keeps its device key in storage Playwright cannot export, so every browser context is a
// new device and a demo invite is one-time. The demo prints them at start.
//
//   node store/ios/tools/shots.mjs https://192.168.1.68:8498 <kim> <alex> <tom> <maria> [outDir]
//
// Kim (technician, nine open work orders) makes the home screen; Alex (admin) the dashboard,
// requests and the full work-order list; Tom and Maria do the same on the iPad.

import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const [BASE, KIM, ALEX, TOM, MARIA, OUT = "store/ios"] = process.argv.slice(2);
if (!BASE || !KIM || !ALEX || !TOM || !MARIA) {
  console.error("usage: node shots.mjs <https://server:port> <kim> <alex> <tom> <maria> [outDir]");
  process.exit(2);
}
const DEV = {
  phone: {
    dir: "iphone-6.9",
    wheel: { wo: 900, asset: 1600, calendar: 700, parts: 560, pm: 420 },
    ctx: {
      ignoreHTTPSErrors: true,
      viewport: { width: 440, height: 956 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      locale: "en-US",
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
    },
  },
  ipad: {
    dir: "ipad-13",
    wheel: { wo: 1200, asset: 1000, calendar: 0, parts: 0, pm: 0 },
    ctx: {
      ignoreHTTPSErrors: true,
      viewport: { width: 1032, height: 1376 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      locale: "en-US",
      userAgent:
        "Mozilla/5.0 (iPad; CPU OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
    },
  },
};

const browser = await chromium.launch();

async function signIn(dev, code) {
  const ctx = await browser.newContext(DEV[dev].ctx);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/sign-in`);
  await page.waitForTimeout(1500);
  await page.getByText("Invite code", { exact: true }).first().click();
  await page.locator("input").first().fill(code);
  await page
    .getByRole("button", { name: /sign in/i })
    .first()
    .click();
  await page.waitForTimeout(4500);
  if (/sign-in/.test(page.url()))
    throw new Error(`${dev}: invite ${code} did not sign in (used or expired?)`);
  console.log(dev, code, "->", page.url());
  return { ctx, page };
}

async function shot(dev, page, name, wheel = 0) {
  if (wheel) await page.mouse.wheel(0, wheel);
  await page.waitForTimeout(2200);
  const dir = path.join(OUT, DEV[dev].dir);
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`) });
  console.log("  ", dev, name, page.url());
}

/** href of the first list link whose text matches, skipping the "new"/"import" buttons. */
const hrefByText = (page, prefix, re) =>
  page.locator(`a[href^="${prefix}"]`).evaluateAll((as, src) => {
    const r = new RegExp(src);
    const real = as.filter((x) => !/\/(new|import)$/.test(x.getAttribute("href")));
    const a = real.find((x) => r.test(x.textContent)) || real[0];
    return a ? a.getAttribute("href") : null;
  }, re.source);

const clickAll = async (page) => {
  const all = page.getByRole("button", { name: "All", exact: true }).first();
  if (await all.count()) {
    await all.click();
    await page.waitForTimeout(1500);
  }
};

for (const [dev, tech, admin] of [
  ["phone", KIM, ALEX],
  ["ipad", TOM, MARIA],
]) {
  const w = DEV[dev].wheel;
  let { ctx, page } = await signIn(dev, tech);
  await shot(dev, page, "01-technician-home");
  await page.goto(`${BASE}/work-orders`);
  await page.waitForTimeout(3000);
  await clickAll(page);
  const wo = await hrefByText(page, "/work-orders/", /Forklift 2 hydraulic leak/);
  await page.goto(BASE + wo);
  await shot(dev, page, "04-work-order");
  // the typed-code fallback of Scan (since the 0.21 frame the phone's Assets page has only the search)
  await page.goto(`${BASE}/scan`);
  await page.waitForTimeout(2500);
  // headless Chromium has no camera: the page says so in a dialog; Cancel it and type the code
  await page
    .getByRole("button", { name: "Cancel", exact: true })
    .first()
    .click({ timeout: 3000 })
    .catch(() => {});
  await page.waitForTimeout(500);
  await page.getByPlaceholder(/Code, e\.g\./).fill("A-0019");
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await shot(dev, page, "05-asset-scanned");
  await shot(dev, page, "06-asset-reliability", w.asset);
  await page.goto(`${BASE}/calendar`);
  await page.waitForTimeout(2500);
  await shot(dev, page, "08-calendar", w.calendar);
  await page.goto(`${BASE}/pm`);
  await page.waitForTimeout(2500);
  await shot(dev, page, "09-pm", w.pm);
  await page.goto(`${BASE}/parts`);
  await page.waitForTimeout(2500);
  await shot(dev, page, "10-parts", w.parts);
  await ctx.close();

  ({ ctx, page } = await signIn(dev, admin));
  await shot(dev, page, "02-dashboard");
  await page.goto(`${BASE}/work-orders`);
  await page.waitForTimeout(2500);
  await clickAll(page);
  await shot(dev, page, "03-work-orders");
  await page.goto(`${BASE}/requests`);
  await page.waitForTimeout(3000);
  await shot(dev, page, "07-requests");
  await ctx.close();
}
await browser.close();
