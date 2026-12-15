// Google Play screenshots for the LK Up Android app, taken from the web bundle the app embeds (the same
// `apps/web/dist`), rendered by headless Chromium at the geometry Apple wants:
//   phone        360×640 CSS px × 3 = 1080×1920   (9:16, "Phone screenshots")
//   7-inch tablet 600×960 CSS px × 2 = 1200×1920; 10-inch tablet 800×1280 CSS px × 2 = 1600×2560
// Same approach as the iOS set (store/ios/tools/shots.mjs) and LK Go; no status bar, like those.
// The Android WebView renders this same bundle, so the pictures are what the app shows minus the
// system bars (the emulator run of 2026-10-09 confirmed the screens; Play wants plain PNGs).
//
// Needs a demo server (LKUP_DEMO=1 on a fresh data directory) and FOUR unused demo invites: the
// client keeps its device key in storage Playwright cannot export, so every browser context is a
// new device and a demo invite is one-time. The demo prints them at start.
//
//   node store/android/tools/shots.mjs https://192.168.1.68:8498 <kim> <alex> <tom> <maria> [outDir]
//
// Kim (technician, nine open work orders) makes the home screen; Alex (admin) the dashboard,
// requests and the full work-order list; Tom and Maria do the same on the two tablets (one
// sign-in each, the 7-inch and the 10-inch set come from the same session at two viewports).

import fs, { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Bun's isolated installer keeps playwright under node_modules/.bun (nothing is hoisted to the root);
// resolve it from the e2e package's real location, so `node store/android/tools/shots.mjs` runs
// from the repository root with plain Node.
const req = createRequire(
  realpathSync(
    fileURLToPath(
      new URL("../../../e2e/node_modules/@playwright/test/package.json", import.meta.url),
    ),
  ),
);
const pw = await import(pathToFileURL(req.resolve("playwright")).href);
const chromium = pw.chromium ?? pw.default.chromium;

const [BASE, KIM, ALEX, TOM, MARIA, OUT = "store/android"] = process.argv.slice(2);
if (!BASE || !KIM || !ALEX || !TOM || !MARIA) {
  console.error("usage: node shots.mjs <https://server:port> <kim> <alex> <tom> <maria> [outDir]");
  process.exit(2);
}
const UA =
  "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36";
const UA_TABLET =
  "Mozilla/5.0 (Linux; Android 16; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const ctx = (width, height, deviceScaleFactor, userAgent) => ({
  ignoreHTTPSErrors: true,
  viewport: { width, height },
  deviceScaleFactor,
  isMobile: true,
  hasTouch: true,
  locale: "en-US",
  userAgent,
});
const DEV = {
  phone: {
    dirs: [["phone", { width: 360, height: 640 }]],
    wheel: { wo: 900, asset: 1400, calendar: 600, parts: 500, pm: 380 },
    ctx: ctx(360, 640, 3, UA),
  },
  // One sign-in serves both tablet sets: a demo invite is one-time and the two sizes share a scale.
  tablet: {
    dirs: [
      ["tablet-7", { width: 600, height: 960 }],
      ["tablet-10", { width: 800, height: 1280 }],
    ],
    wheel: { wo: 1000, asset: 1000, calendar: 0, parts: 0, pm: 0 },
    ctx: ctx(600, 960, 2, UA_TABLET),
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
  for (const [sub, viewport] of DEV[dev].dirs) {
    await page.setViewportSize(viewport);
    if (wheel) {
      await page.mouse.move(viewport.width / 2, viewport.height / 2);
      await page.mouse.wheel(0, wheel);
    }
    await page.waitForTimeout(2200);
    const dir = path.join(OUT, sub);
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`) });
    console.log("  ", sub, name, page.url());
    if (wheel) await page.mouse.wheel(0, -wheel);
  }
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
  ["tablet", TOM, MARIA],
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
  await page.goto(`${BASE}/assets`);
  await page.waitForTimeout(2500);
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
