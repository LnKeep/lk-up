// The Google Play feature graphic (1024×500, required for the listing): the LK Up icon on the andon
// board of the site (site/site/styles.css: wall #0e0f11, Archivo, one green RUN lamp) with the product
// name and the store subtitle. Rendered by headless Chromium from the HTML below.
//
//   node store/android/tools/feature-graphic.mjs [out.png]
//
// Assets by path, never copied: the icon master ../branding/app-icons/lk-up/master/rounded.png and
// the site fonts ../site/site/assets/fonts/*.woff2 (workspace README: one topic, one home).
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const req = createRequire(
  realpathSync(
    fileURLToPath(
      new URL("../../../e2e/node_modules/@playwright/test/package.json", import.meta.url),
    ),
  ),
);
const pw = await import(pathToFileURL(req.resolve("playwright")).href);
const chromium = pw.chromium ?? pw.default.chromium;

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const workspace = path.resolve(repo, "..");
// Inline data URLs: a page from setContent() is about:blank and may not load file:// images.
const dataUrl = (file, mime) => `data:${mime};base64,${readFileSync(file).toString("base64")}`;
const icon = dataUrl(
  path.join(workspace, "branding/app-icons/lk-up/master/rounded.png"),
  "image/png",
);
const font = (name) => dataUrl(path.join(workspace, "site/site/assets/fonts", name), "font/woff2");
const out = process.argv[2] ?? path.join(repo, "store/android/feature-graphic.png");

const html = `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face { font-family:'Archivo'; font-weight:100 900; font-stretch:62% 125%; src:url(${font("archivo-var-latin.woff2")}) format('woff2-variations'); }
@font-face { font-family:'JetBrains Mono'; font-weight:100 800; src:url(${font("jetbrains-mono-var-latin.woff2")}) format('woff2-variations'); }
html,body{margin:0}
body{width:1024px;height:500px;background:#0e0f11;color:#f2f2ee;font-family:Archivo,system-ui,sans-serif;position:relative;overflow:hidden}
.grid{position:absolute;inset:0;background-image:linear-gradient(#1a1c1f 1px,transparent 1px),linear-gradient(90deg,#1a1c1f 1px,transparent 1px);background-size:64px 64px;opacity:.6}
.icon{position:absolute;left:96px;top:118px;width:264px;height:264px;box-shadow:0 24px 48px rgba(0,0,0,.55)}
.name{position:absolute;left:424px;top:150px;font-size:66px;white-space:nowrap;font-weight:800;font-stretch:112%;letter-spacing:-.02em;line-height:1}
.sub{position:absolute;left:428px;top:244px;font-size:30px;font-weight:500;color:#c9cbc6;letter-spacing:.005em}
.lamp{position:absolute;left:428px;top:328px;display:flex;align-items:center;gap:14px;font-family:'JetBrains Mono',monospace;font-size:20px;font-weight:600;letter-spacing:.12em;color:#3be37f}
.lamp i{width:16px;height:16px;border-radius:50%;background:#3be37f;box-shadow:0 0 18px #3be37f}
.site{position:absolute;right:48px;bottom:36px;font-family:'JetBrains Mono',monospace;font-size:18px;color:#8a8c88;letter-spacing:.06em}
</style></head><body>
<div class="grid"></div>
<img class="icon" src="${icon}" alt="">
<div class="name">LineKeeper Up</div>
<div class="sub">Work orders for your plant</div>
<div class="lamp"><i></i>RUNNING · OFFLINE OK</div>
<div class="site">lnkeep.tech/up</div>
</body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({
  viewport: { width: 1024, height: 500 },
  deviceScaleFactor: 1,
});
await page.setContent(html, { waitUntil: "load" });
await page.evaluate(() => document.fonts.ready);
await page.waitForTimeout(300);
await page.screenshot({ path: out, type: "png" });
await browser.close();
console.log("wrote", out);
