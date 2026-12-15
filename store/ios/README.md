# App Store assets — LineKeeper Up (iPhone and iPad)

What the App Store listing of the phone app is made of, and the scripts that put it there. The
submission pack with every field, the review notes and the owner's steps is
`docs/APP_STORE_SUBMISSION.md`.

| Folder | What |
|---|---|
| `iphone-6.9/` | ten screenshots, 1320×2868 (set *iPhone 6.9"*), uploaded 2026-10-07 |
| `ipad-13/` | the same ten at 2064×2752 (set *iPad 13"*) |
| `tools/asc.mjs` | App Store Connect API client; key `~/.lkup/AuthKey_<id>.p8` (App Manager) |
| `tools/listing-text.mjs` | subtitle, promotional text, keywords, description, with their lengths |
| `tools/shots.mjs` | takes the screenshots from a demo server with headless Chromium |
| `tools/upload-shots.mjs` | replaces one screenshot set of the en-US localization |

## Retake and upload

```sh
# a fresh demo server on a scratch directory prints nine one-time invites
LKUP_DEMO=1 LKUP_PORT=8498 LKUP_HOST=0.0.0.0 LKUP_DATA_DIR=/tmp/lkup-shots \
  LKUP_EXTRA_SANS=<this Mac's LAN IP> apps/server/dist/lkup-server-bun-darwin-arm64 serve
# four unused invites: Kim (technician), Alex (admin), Tom (technician), Maria (manager)
node store/ios/tools/shots.mjs https://<LAN IP>:8498 <kim> <alex> <tom> <maria>
node store/ios/tools/upload-shots.mjs APP_IPHONE_67 store/ios/iphone-6.9
node store/ios/tools/upload-shots.mjs APP_IPAD_PRO_3GEN_129 store/ios/ipad-13
```

`shots.mjs` imports `playwright-core` from the workspace (`bun install` at the root); run it from
the repository root with Node. The web bundle it renders is whatever the server serves, so start the
server binary of the release being listed. The screenshots are plain, without a status bar or
captions, like LK Go's.
