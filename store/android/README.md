# Google Play assets — LineKeeper Up (Android)

What the Play listing of the Android app is made of, the scripts that produce it, and what the
owner fills in the Play Console by hand. The step-by-step release pack (bundle, upload, tracks,
status through the API) is `docs/PLAY_SUBMISSION.md`; the iOS counterpart of this folder is
`store/ios/`.

| Folder / file | What |
|---|---|
| `phone/` | ten screenshots, 1080×1920 (9:16; Play accepts 2–8 per set, so pick eight) |
| `tablet-7/` | the same ten at 1200×1920 (7-inch tablet set) |
| `tablet-10/` | the same ten at 1600×2560 (10-inch tablet set) |
| `feature-graphic.png` | 1024×500, required by Play, made by `tools/feature-graphic.mjs` |
| `tools/listing-text.mjs` | title, short description, full description, release notes (EN), and the Spanish set, with their lengths |
| `tools/shots.mjs` | takes the screenshots from a demo server with headless Chromium |
| `tools/feature-graphic.mjs` | renders the feature graphic from the icon master and the site fonts |

The listing icon (512×512, PNG, no alpha needed) is `../../../branding/app-icons/lk-up/android/play-store-512.png`
(outside git, the branding folder; the same master as the in-app launcher icon).

## Retake the pictures

```sh
# a fresh demo server on a scratch directory prints nine one-time invites (LKUP_WEB_DIR absolute:
# the server's cwd is apps/server)
LKUP_DEMO=1 LKUP_PORT=8498 LKUP_HOST=0.0.0.0 LKUP_DATA_DIR=/tmp/lkup-shots \
  LKUP_WEB_DIR=$PWD/apps/web/dist bun run --cwd apps/server start
# four unused invites: Kim (technician), Alex (admin), Tom (technician), Maria (manager)
node store/android/tools/shots.mjs https://127.0.0.1:8498 <kim> <alex> <tom> <maria>
node store/android/tools/feature-graphic.mjs
```

`shots.mjs` resolves `playwright` through the `e2e` package (Bun's isolated install hoists nothing to
the root), so plain `node` from the repository root works; the Chromium it needs is the one the e2e
suite installed. The screens are the same ten as the App Store set, in the same order: technician home
(Kim), dashboard (admin), work-order list, a work order (WO-141 Forklift 2 hydraulic leak), an asset
after a scan (A-0019), the asset's downtime and reliability block, requests, the calendar, PM
schedules, parts. Plain, without a status bar or captions, like LK Go's. The tablet sets come from one
sign-in per person at two viewports (a demo invite is one-time).

## Texts (store listing → Main store listing)

From `tools/listing-text.mjs` (`node store/android/tools/listing-text.mjs` prints the lengths):

| Field | Value | Length |
|---|---|---|
| App name (30) | `LineKeeper Up` | 13 |
| Short description (80) | `Work orders, machine QR codes and preventive maintenance on your plant's server.` | 80 |
| Full description (4000) | the text of `fullDescription` (the App Store description with "a Mac or a Windows PC") | 2059 |
| Release notes (500, per release) | `releaseNotes` — "Everything since the last Android build: …" | 497 |

Spanish (`es`): add the language in the console (Spanish, Latin America `es-419` and Spain `es-ES` can share
one text) and paste `es.shortDescription` (78) and `es.fullDescription`; the app itself is bilingual.

Every claim is *Available* in `docs/FEATURE_STATUS.md`; "a Mac or a Windows PC" is true since the 0.18.2
Windows installer went public (2026-10-08).

## Store settings and questionnaires (console only; answers by the code, same as the iOS App Privacy)

| Console page | Answer | Why |
|---|---|---|
| App category | Application → **Business** (tags: productivity, maintenance) | same as the App Store categories |
| Contact details | the support e-mail of the LK Go listing (required), website `https://lnkeep.tech/up`, no phone | — |
| Privacy policy | `https://lnkeep.tech/privacy.html` | section 2a covers LK Up since 2026-10-06 |
| App access | **All or some functionality is restricted** → one instruction set, see below | the app is empty without a server |
| Ads | **No**, the app contains no ads | no ad SDK in the bundle |
| Content rating (IARC) | category **Utility, Productivity, Communication, or Other**; every content question No; no user interaction with strangers (comments and photos stay inside the customer's own server); no sharing of location; no digital purchases | same answers as the iOS age rating 4+ |
| Target audience and content | **18 and over** only; not designed for children; no ads | a work tool |
| News app | No | — |
| COVID-19 contact tracing / status | No | — |
| Data safety | **Does not collect or share any user data** (no collection, no sharing, no encryption-in-transit claim needed for "no data"); *Is all of the user data collected by your app encrypted in transit?* does not appear when nothing is collected. If the console insists on "data processed ephemerally": the app only talks to the customer's own server, which is not the developer | see the reasoning in `docs/APP_STORE_SUBMISSION.md` §3: photos, names and work records go to the plant's server and the app's own storage; no analytics, no crash reporter, no account with us |
| Government apps | No | — |
| Financial features | No financial features | — |
| Health | No health features | — |
| Advertising ID | **No**, the app does not use the advertising ID | the manifest has no `com.google.android.gms.permission.AD_ID`; `targetSdk 36` makes the declaration mandatory |
| Store presence → Store settings | app, free, Business | — |

### App access — instructions for the reviewer

Written for Google's reviewer the way the App Review notes were written for Apple (`docs/APP_STORE_SUBMISSION.md`
§5.2). Demo server **`https://demo.linekeeper.net`**, fictional plant "Riverside Foods (demo)"; the account and
the invite codes are in `~/.lkup/demo-review/credentials.txt` on the owner's Mac (never in git). Paste this,
filling the three placeholders from that file:

```
LineKeeper Up is the phone app of a maintenance system (CMMS) that a plant runs on its own server, inside the
plant's network. The app shows nothing until it is connected to such a server, so for this review a demo server
with a fictional plant ("Riverside Foods (demo)") runs on the internet: https://demo.linekeeper.net

1. Open the app. On the Connect screen type https://demo.linekeeper.net into "Server address" and tap Connect.
   (In a plant the administrator shows a QR code instead; "Scan plant QR" reads it.)
2. The app shows the server's certificate fingerprint and asks you to trust it: tap "Trust this server". The
   server uses the plant's own certificate authority; the app pins it on first use. Fingerprint of the demo
   server: <the CA fingerprint from https://demo.linekeeper.net/api/health>
3. Sign in. Choose "Password" and use the account below (Alex Admin, administrator). To see the plant as a
   technician, choose "Invite code" and enter <Tom's code>; as an operator, <Ana's code>. An invite code pairs one
   device and works once.
4. Things to try: Work orders -> open one -> Start timer, add a comment or a photo, Done. Assets -> type A-0019 ->
   Open (what scanning a machine's QR label does). Requests -> Report a problem. Airplane mode on, change a work
   order, airplane mode off: the change syncs.

The camera is used to scan QR labels on machines and to attach photos to work orders and requests; nothing is
sent to the developer. No account with the developer, no analytics, no tracking, no in-app purchases.
Username: admin@riverside.example   Password: <from credentials.txt>
```

## What the owner does in the console (the service account cannot)

The service account `linekeeper-analytics` has **release** access to LineKeeper Up (bundles, tracks, release
notes; `tools/release/play-upload.mjs` and `tools/play-listing.mjs --dry-run` work) but **no Store presence
permission** (2026-09-27: a listing `:commit` answered 403; re-check with `node store/android/tools/play-listing.mjs
--dry-run`, which opens an edit, writes the texts and images into it, validates and deletes it without committing).
Either:

1. Play Console → Users and permissions → `linekeeper-analytics@…` → App permissions → LineKeeper Up → tick
   **Manage store presence** (and keep Release) → then `node store/android/tools/play-listing.mjs` writes the
   texts, the graphics and the screenshots in one committed edit; or
2. paste by hand from this folder: Main store listing (texts, icon, feature graphic, phone and tablet
   screenshots), the Spanish listing.

Only by hand in every case (the API has no endpoint): the questionnaires in the table above (App access with the
demo-server notes, Ads, Content rating, Target audience, Data safety, Advertising ID, Government, Financial,
Health), the contact e-mail, the category, and every *Send for review* / *Publish* button. The bundle itself goes up
with `tools/release/play-upload.mjs` on the owner's word («загружай»), `docs/PLAY_SUBMISSION.md`.
