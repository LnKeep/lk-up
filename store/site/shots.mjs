// Desktop screenshots of the LK Up web app for the product page (lnkeep.tech/up), taken from a
// demo plant (a server started with LKUP_DEMO=1 on an empty data folder: the same "Riverside plant"
// the App Store screenshots come from), one browser profile per role, and turned into two webp sizes
// each in <outDir>/webp: `<name>.webp` (2000 px wide, for the gallery's big view and its zoom) and
// `<name>-t.webp` (480 px, the thumbnail). The files are copied into the site repository by hand
// (`site/site/assets/img/up/`): this project never writes into ../site. The phone screens of the
// page are the App Store set (`store/ios`), see README.md.
//
//   node store/site/shots.mjs <https://127.0.0.1:8498> <outDir> <role>=<profileDir>[=<invite>] ...
//   roles: tech (Kim Nguyen), manager (Maria Lopez), admin (Alex Admin)
//
// A profile (a Playwright persistent context) keeps the signed-in session between runs: the web
// client holds its device key in IndexedDB, and a demo invite works once, so the first run of a
// role needs `=<invite>` (the demo server prints them when it starts) and later runs do not.
// The window is 1600x1000 CSS px at 2x: wide enough for the lists to show most of their columns.
//
// Needs `cwebp` (brew install webp) and the Chromium that `bunx playwright install chromium` fetches.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(new URL("../../e2e/package.json", import.meta.url));
const { chromium } = require("@playwright/test");

const VIEWPORT = { width: 1600, height: 1000 }; // 16:10, like the gallery's stage; shot at 2x
const BIG = 2000; // webp widths
const THUMB = 480;

/** What each role shoots: a page, and what to press on it before the picture. */
const SHOTS = {
  tech: [
    {
      name: "tech-home",
      path: "/",
      // the overdue toasts a fresh sign-in raises would cover the header
      run: async (p) => {
        for (const b of await p.getByRole("button", { name: /^(close|dismiss)$/i }).all())
          await b.click().catch(() => {});
        await p
          .getByRole("alert")
          .locator("button")
          .all()
          .then(async (bs) => {
            for (const b of bs) await b.click().catch(() => {});
          });
      },
    },
    {
      name: "tech-work-order",
      path: "/work-orders",
      run: (p) => p.getByText("Forklift 2 hydraulic leak", { exact: true }).first().click(),
    },
    {
      name: "tech-asset-scan",
      path: "/assets",
      run: async (p) => {
        await p.getByPlaceholder(/Code, e\.g\./).fill("A-0019");
        await p.getByRole("button", { name: "Open", exact: true }).click();
      },
    },
  ],
  manager: [
    { name: "manager-dashboard", path: "/" },
    {
      name: "manager-work-orders",
      path: "/work-orders",
      run: (p) => p.getByRole("button", { name: "All", exact: true }).first().click(),
    },
    { name: "manager-calendar", path: "/calendar" },
    { name: "manager-pm", path: "/pm" },
    { name: "manager-assets", path: "/assets" },
    { name: "manager-parts", path: "/parts" },
    {
      name: "manager-reports",
      path: "/reports",
      // the period select, then the downtime and reliability blocks in the frame
      run: async (p) => {
        try {
          await p
            .getByLabel(/group by/i)
            .first()
            .selectOption({ label: "Reason" });
        } catch {}
        await p.evaluate(() => {
          const el = [...document.querySelectorAll("h2, h3")].find(
            (e) => e.textContent.trim() === "PM on time",
          );
          el.scrollIntoView({ block: "start" });
          window.scrollBy(0, -96);
        });
        await p.waitForTimeout(400);
      },
    },
  ],
  admin: [
    { name: "admin-settings", path: "/settings" },
    { name: "admin-people", path: "/settings/people" },
    { name: "admin-roles", path: "/settings/roles" },
    { name: "admin-security", path: "/settings/security" },
  ],
};

const [BASE, OUT, ...roleArgs] = process.argv.slice(2);
if (!BASE || !OUT || roleArgs.length === 0) {
  console.error(
    "usage: node shots.mjs <https://127.0.0.1:8498> <outDir> <role>=<profileDir>[=<invite>] ...",
  );
  process.exit(2);
}
const WEBP = path.join(OUT, "webp");
fs.mkdirSync(WEBP, { recursive: true });

async function openRole(profile, invite) {
  const ctx = await chromium.launchPersistentContext(path.resolve(profile), {
    ignoreHTTPSErrors: true,
    viewport: VIEWPORT,
    deviceScaleFactor: 2,
    locale: "en-US",
  });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(`${BASE}/`);
  await page.waitForTimeout(2500);
  if (/sign-in/.test(page.url())) {
    if (!invite) throw new Error(`${profile}: not signed in and no invite given`);
    await page.getByText("Invite code", { exact: true }).first().click();
    await page.locator("input").first().fill(invite);
    await page
      .getByRole("button", { name: /sign in/i })
      .first()
      .click();
    await page.waitForTimeout(5000);
    if (/sign-in/.test(page.url()))
      throw new Error(`${profile}: the invite did not sign in (used?)`);
  }
  // a fresh device waits for its first sync until "Sync now" is pressed (background tabs do not sync)
  for (let i = 0; i < 8; i++) {
    const text = await page.locator("body").innerText();
    if (!/Waiting for the first sync/.test(text)) break;
    await page
      .getByRole("button", { name: "Sync now" })
      .first()
      .click()
      .catch(() => {});
    await page.waitForTimeout(3000);
  }
  return { ctx, page };
}

for (const arg of roleArgs) {
  const [role, profile, invite] = arg.split("=");
  const shots = SHOTS[role];
  if (!shots) throw new Error(`unknown role ${role}`);
  const { ctx, page } = await openRole(profile, invite);
  for (const s of shots) {
    await page.goto(`${BASE}${s.path}`);
    await page.waitForTimeout(3500);
    if (s.run) {
      await s.run(page);
      await page.waitForTimeout(2500);
    }
    const png = path.join(OUT, `${s.name}.png`);
    await page.screenshot({ path: png });
    for (const [suffix, width, quality] of [
      ["", BIG, "82"],
      ["-t", THUMB, "78"],
    ]) {
      const webp = path.join(WEBP, `${s.name}${suffix}.webp`);
      execFileSync("cwebp", [
        "-quiet",
        "-q",
        quality,
        "-resize",
        String(width),
        "0",
        png,
        "-o",
        webp,
      ]);
    }
    const kb = (f) => (fs.statSync(path.join(WEBP, f)).size / 1024).toFixed(0);
    console.log(
      role,
      s.name,
      `${kb(`${s.name}.webp`)} KB + ${kb(`${s.name}-t.webp`)} KB`,
      page.url(),
    );
  }
  await ctx.close();
}
