# Site screenshots — LineKeeper Up (the product page lnkeep.tech/up)

The "See it at work" gallery of the page has two kinds of pictures:

| Pictures | Where they come from |
|---|---|
| 14 desktop screens: technician (home, a work order, an asset after a scan), manager (dashboard, work orders, calendar, PM, assets, parts, reports — framed on PM on time, downtime by reason and reliability), administrator (settings, people, roles, security) | `shots.mjs` here: the web app in headless Chromium at 1600×1000 CSS px @2×, taken from a demo plant, one browser profile per role |
| six iPhone screens | the App Store set in `store/ios/iphone-6.9/`, resized with `cwebp` (below) |

Every desktop shot is written in two sizes in `<outDir>/webp`: `<name>.webp` (2000 px wide: the gallery's big view and its
zoom) and `<name>-t.webp` (480 px: the thumbnail). The files are copied by hand into the site repository
(`site/site/assets/img/up/g/`): this project never writes into `../site`.

## Retake

```sh
# 1. a demo plant on a scratch folder; it prints one-time invites for Alex (admin), Maria (manager), Kim and Tom (technicians)
LKUP_DEMO=1 LKUP_PORT=8498 LKUP_HOST=127.0.0.1 LKUP_DATA_DIR=<scratch>/demo-data \
  apps/server/dist/lkup-server-bun-darwin-arm64 serve
# 2. the screens (the first run of a role needs its invite; a profile keeps the session for the next run)
node store/site/shots.mjs https://127.0.0.1:8498 <outDir> \
  tech=<scratch>/p-kim=<invite> manager=<scratch>/p-maria=<invite> admin=<scratch>/p-alex=<invite>
# 3. the phone screens, from the App Store set
for f in 01-technician-home 04-work-order 05-asset-scanned 02-dashboard 08-calendar 09-pm; do
  cwebp -quiet -q 80 -resize 900 0 store/ios/iphone-6.9/$f.png -o <outDir>/phone-$f.webp
  cwebp -quiet -q 78 -resize 300 0 store/ios/iphone-6.9/$f.png -o <outDir>/phone-$f-t.webp
done
```

Needs `cwebp` (`brew install webp`) and the Chromium that `bunx playwright install chromium` fetches; Playwright is the
one in `e2e/`, so run `bun install` in the checkout first. The window is 1600 px wide because the lists scroll sideways
below that and cut their columns. Look at every picture before it goes to the site; the demo plant seeds the same data
every time (seed 408), so a retake after a UI change is the same pictures with the new screens.

`shots.mjs` names the plant's own titles (WO-141 "Forklift 2 hydraulic leak", asset A-0019): change them in `SHOTS` if the
demo plant's data changes. The gallery's captions live in the site's `up/index.html`.
