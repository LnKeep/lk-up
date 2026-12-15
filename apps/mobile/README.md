# @lkup/mobile — Capacitor 7 shells

Native iOS and Android shells for the **LineKeeper Up** web app (plan 5.1). The same web bundle that
the server serves (`apps/web/dist`, track B) is loaded by Capacitor; native code is limited to what a
WebView cannot do: TOFU certificate trust (plan 5.3), the MLKit scanner (plan 5.8), SQLite for the
replica and the per-person outbox (plan 5.11), secure key storage, and the background-sync hand-off
(plan 5.10).

## Identifiers

| What | Value | Where |
|---|---|---|
| Package | `@lkup/mobile` | `package.json` |
| App id / bundle id | `net.linekeeper.up` | `capacitor.config.ts` (`appId`), `android/app/build.gradle` (`applicationId`, `namespace`), `strings.xml` (`package_name`, `custom_url_scheme`), `ios/App/App.xcodeproj` (`PRODUCT_BUNDLE_IDENTIFIER`, both configurations) |
| Display name | `LineKeeper Up` | `capacitor.config.ts` (`appName`), `strings.xml` (`app_name`, `title_activity_main`), `Info.plist` (`CFBundleDisplayName`, `CFBundleName`) |
| Native class prefix | `LkUp*` | `LkUpBridgeViewController.swift`, `net/linekeeper/up/LkUpWebViewClient.java`; log tags `LkUpTrust`, `LkUpBackground`; `os.Logger` subsystem `net.linekeeper.up`, categories `trust`, `background` |
| Background task id | `net.linekeeper.up.sync` | iOS `BGTaskScheduler` identifier (`Info.plist` `BGTaskSchedulerPermittedIdentifiers`, `LkUpBackgroundPlugin.swift`); Android unique work name `lkup-sync` |
| Preferences key | `lkup.pinned_spki` | `src/trust.ts`, Swift, Java (see TOFU below) |
| Android `versionName` | repo-root `VERSION` | read by `android/app/build.gradle` |
| Android `versionCode` | `LKUP_VERSION_CODE` env, default `1` | idem |
| iOS `MARKETING_VERSION` | `0.1.0` — keep equal to `VERSION` by hand (two configurations in the pbxproj) | `ios/App/App.xcodeproj/project.pbxproj` |
| iOS `CURRENT_PROJECT_VERSION` | `1`, never bumped — Xcode Cloud's build counter replaces it | idem |

The Xcode project, workspace, scheme and target are still called `App`; the product name shown to
people comes from `Info.plist`.

## Prerequisites

| Tool | Version | Notes |
|---|---|---|
| Bun | 1.3 | workspace install (`bun install` at the repo root) |
| Node | 24 | the Capacitor CLI runs on Node (`bunx cap …` honours its shebang) |
| JDK | 21 | Homebrew `openjdk@21`; set `JAVA_HOME=/opt/homebrew/opt/openjdk@21` (`java` is not on PATH; `keytool` and `jarsigner` live in its `bin/`) |
| Android SDK | platforms 34–36, build-tools 36.0.0 (and 34.0.0), platform-tools 37, cmdline-tools 22, NDK 28.2 (unused) | `$HOME/Library/Android/sdk`; `JAVA_HOME=/opt/homebrew/opt/openjdk@21 $ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager --list_installed` (state of 2026-10-08); Gradle downloads anything else. AGP 8.7.2 warns that it was tested up to compileSdk 35 — a warning only, the build is fine |
| Xcode | 27 (16 or newer) | `xcode-select` points at CommandLineTools, so pass `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` to `bun run ios:build`; see the STATUS gotchas (`ENABLE_USER_SCRIPT_SANDBOXING = NO`, pods raised to 15.5) |
| CocoaPods | 1.15+ | `pod --version`; run with `LANG=en_US.UTF-8` |

Android Studio is not needed. The iOS Simulator is not used (CLAUDE.md). The **Android emulator** is: the
2026-10-09 run used `emulator` 37.2.12 with `system-images;android-36;google_apis;arm64-v8a` (Android 16, Google
APIs without the Play Store), AVD `lkup36` from `pixel_7` with `hw.ramSize=3072`, `hw.camera.back=virtualscene`,
started headless (`emulator -avd lkup36 -no-window -no-snapshot -gpu swiftshader_indirect …`); the debug APK by
`adb install -r`, the WebView driven over the Chrome DevTools protocol (`adb forward tcp:9222
localabstract:webview_devtools_remote_<pid>` with `webContentsDebuggingEnabled: true` set locally for the run),
`adb logcat -s LkUpTrust LkUpBackground`, `screencap`, `uiautomator dump`. Note `$ANDROID_HOME/emulator` was a
broken symlink to a removed Homebrew package on this Mac: delete it before `sdkmanager --install emulator`.
What the emulator cannot do: the MLKit barcode module never finishes installing without the Play Store ("The
scanner module is being installed"), there is no camera app for the photo chooser (the photo picker opens, empty),
and the debug signature is not in `assetlinks.json`, so app links verify only with a release-signed build.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `CAP_WEB_DIR` | — | web build to embed; when unset `capacitor.config.ts` uses `../web/dist` if it has an `index.html`, else `./www-placeholder` |
| `JAVA_HOME` | `/opt/homebrew/opt/openjdk@21` | used by the `android:*` scripts |
| `ANDROID_HOME` | `$HOME/Library/Android/sdk` | used by the `android:*` scripts; `android/local.properties` (`sdk.dir=…`) is written locally and never committed |
| `LKUP_VERSION_CODE` | `1` | Android `versionCode`; Play requires a strictly increasing integer per upload |
| `LKUP_UPLOAD_KEYSTORE` | — | path to the upload keystore (absolute, or relative to `apps/mobile/android`); when unset the release build type is **unsigned** |
| `LKUP_UPLOAD_KEYSTORE_PASSWORD` | — | store password |
| `LKUP_UPLOAD_KEY_ALIAS` | — | key alias (`upload`) |
| `LKUP_UPLOAD_KEY_PASSWORD` | — | key password |

Any `LKUP_UPLOAD_*` variable that is unset falls back to `apps/mobile/android/keystore.properties`
(keys `storeFile`, `storePassword`, `keyAlias`, `keyPassword`). That file, `*.jks` and `*.keystore`
are git-ignored (`apps/mobile/.gitignore`, root `.gitignore`).

## Build (debug)

```sh
bun install                                   # repo root; do not commit bun.lock
bun run build:web                             # or: export CAP_WEB_DIR=/path/to/dist
cd apps/mobile
bun run sync                                  # cap sync: copies the web build, regenerates plugin lists
bun run android:build                         # android/app/build/outputs/apk/debug/app-debug.apk
bun run ios:open                              # opens ios/App/App.xcworkspace in Xcode
LANG=en_US.UTF-8 pod install                  # in ios/App, once per plugin change (cap sync runs it too)
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer bun run ios:build   # xcodebuild, generic iOS device, no signing
```

`cap sync` rewrites `android/capacitor.settings.gradle`, `android/app/capacitor.build.gradle` and the
`capacitor_pods` block of `ios/App/Podfile` with absolute-ish paths into `node_modules`. With Bun's
isolated installer those paths point into `node_modules/.bun/<pkg>@<version>+<hash>/…`; they are
committed as generated, and a fresh `bun run sync` after every `bun install` keeps them current.

## Release: Android

### Upload keystore — create once, keep outside the repository

Play App Signing holds the *app signing* key; we only ever hold the *upload* key. Create it once,
anywhere **outside** the repository (nothing under `apps/mobile` — `.gitignore` is a safety net,
not a storage plan). On the owner's Mac it exists since 2026-09-24: **`~/keystores/linekeeper-up-upload.jks`**
with the four `LKUP_UPLOAD_*` variables in `~/keystores/linekeeper-up-upload.env` (mode 0600; the older
`~/keystores/linekeeper-upload.jks` is LK Go's). To create one elsewhere:

```sh
export JAVA_HOME=/opt/homebrew/opt/openjdk@21
mkdir -p ~/keystores && chmod 700 ~/keystores
$JAVA_HOME/bin/keytool -genkeypair -v \
  -keystore ~/keystores/linekeeper-up-upload.jks -storetype PKCS12 \
  -alias upload -keyalg RSA -keysize 2048 -validity 10000 \
  -dname "CN=LineKeeper Up, O=LineKeeper, C=US"
```

`keytool` asks for the store password (PKCS12 uses the same password for the key). Back the file and
the password up in two places that are not this Mac (password manager attachment + offline copy).
Losing the upload key means a support request to Google to reset it; losing the password means a
new key. Never commit it, never paste it into a chat.

Either export the four variables for the build, or write `apps/mobile/android/keystore.properties`:

```properties
storeFile=/Users/<you>/keystores/linekeeper-up-upload.jks
storePassword=…
keyAlias=upload
keyPassword=…
```

### Commands

```sh
bun install && bun run build:web                           # repo root (a task worktree needs its own bun install)
cd apps/mobile && LANG=en_US.UTF-8 bunx cap sync android   # embed the real web app; leaves git clean when node_modules did not move
set -a; . ~/keystores/linekeeper-up-upload.env; set +a     # the four LKUP_UPLOAD_* variables (owner's Mac)
LKUP_VERSION_CODE=<n> bun run android:bundle               # Play upload: android/app/build/outputs/bundle/release/app-release.aab
LKUP_VERSION_CODE=<n> bun run android:apk:release          # side-load / QA: android/app/build/outputs/apk/release/app-release.apk
                                                           # (app-release-unsigned.apk when no keystore is configured)
/opt/homebrew/opt/openjdk@21/bin/jarsigner -verify android/app/build/outputs/bundle/release/app-release.aab   # "jar verified."
python3 tools/elf-page-align.py android/app/build/outputs/bundle/release/app-release.aab                      # 16 KB pages, see below
```

Timing on the owner's Mac (2026-10-08, 0.18.2): `assembleDebug` 5 min 32 s cold (316 tasks); `bundleRelease` right
after it 25 s. One Gradle run at a time (`../../CLAUDE.md`: the Mac is limited).

**versionCode history:** 1–12 = 0.1.0–0.11.0, **13 = 0.12.0** (internal track, 2026-09-29); **14 = 0.18.2**
(internal track, 2026-10-09); **15 = 0.18.2 + the Android fixes of 2026-10-09** (internal track, 2026-10-09 evening). Before an upload run `node tools/release/play-status.mjs` (a throwaway edit: tracks, bundles, the next
code) and take the highest code there plus one; never from memory.

### Play requirements, checked on the 0.18.2 bundle (2026-10-08)

| Requirement | State |
|---|---|
| Target API (36 or newer for new uploads since 2026-08) | OK: `targetSdk 36`, `compileSdk 36`, `minSdk 24` (`android/variables.gradle`) |
| **16 KB page size** (apps targeting Android 15+, required since 2025-11-01) | **OK since 2026-10-09**: `android/variables.gradle` pins CameraX (`androidxCameraCoreVersion`, `…Camera2Version`, `…LifecycleVersion`, `…ViewVersion`) to **1.4.2**; `@capacitor-mlkit/barcode-scanning` 7.5.0 would otherwise pull `androidx.camera 1.1.0`, whose `libimage_processing_util_jni.so` (arm64-v8a, x86_64) is only 4 KB-aligned. CameraX 1.5+/1.6.x needs AGP 8.9.1 (ours is 8.7.2) — raise AGP first if a newer CameraX is ever needed. `libsqlcipher.so`, the 64-bit `libbarhopper_v3.so` (MLKit 17.3.0) and the new `libsurface_util_jni.so` are 16 KB-aligned. Check: `python3 tools/elf-page-align.py <aab>` (reads the ELF program headers; needs no bundletool). The zip-level `zipalign -c -P 16 -v 4 app-debug.apk` also passes, but Play judges the ELF alignment |
| Edge-to-edge (enforced by Android 15+ for `targetSdk 35+`) | **On every Android since 2026-11-24** (contracts §196.3): `MainActivity` calls `EdgeToEdge.enable()` and keeps the WebView between the bars and above the keyboard; `adjustMarginsForEdgeToEdge` is `"disable"`. The WebView reports `env(safe-area-inset-bottom)` = 0 on Android 16, so the page cannot do this itself. `styles.xml` → `android:windowBackground` = `@color/lkupBoard` shows behind the bars |
| Orientation / large screens | The portrait lock and the implied `screen.portrait` feature of ML Kit's scanner activity are removed in the manifest (contracts §196.2) |
| DEX optimisation (R8, Play quality rule from 2027-02) | **Built 2026-11-24** (contracts §196): one `classes.dex` of 3.9 MB instead of 18.1 MB, 91 % of classes renamed (Play asks for 25 %); rules in `android/app/proguard-rules.pro`. A new plugin that reflects on its own classes needs a keep rule there. Crash reports: Play takes `mapping.txt` from the bundle |
| Signing | upload key (`jarsigner`: "jar verified.", certificate valid to 2054); Play App Signing holds the app key |

Gradle prints `LineKeeper Up: versionName=<VERSION> versionCode=<n> release signing=upload keystore`
(or `unsigned`) at configuration time — check it before uploading. `versionName` comes from the
repo-root `VERSION` file; `versionCode` from `LKUP_VERSION_CODE`. Keep a note of the last code used
(Play refuses reused or lower codes) — the simplest scheme is +1 per upload, independent of `VERSION`.

Pre-flight before a release tag (CLAUDE.md): `git tag | sort -V | tail`, the `VERSION` file, CI green
on `main`; bump `MARKETING_VERSION` in the pbxproj when `VERSION` changes.

## Release: iOS (Xcode Cloud)

Xcode Cloud is the single upload channel, as for the LineKeeper phone app: no local archives, no
Transporter. It builds the workspace `apps/mobile/ios/App/App.xcworkspace`, scheme `App`, and runs
`apps/mobile/ios/App/ci_scripts/ci_post_clone.sh` first (the folder must sit next to the workspace).
That script installs Bun 1.3.12 and Node 24, runs `bun install --frozen-lockfile`, `bun run build:web`,
`bunx cap sync ios` and `pod install`, so the archive contains the current web bundle.

Build numbers: `CURRENT_PROJECT_VERSION` stays `1` in the project. Xcode Cloud overrides
`CFBundleVersion` with its own, always increasing build counter, which is what TestFlight shows.
`MARKETING_VERSION` (`CFBundleShortVersionString`) is the SemVer we ship and must equal `VERSION`.

Nothing iOS-related is compiled on the development Mac (no Xcode); the first real compile of the Swift
sources happens in Xcode Cloud, so expect the first workflow run to need a fix-up round.

## Owner steps (once)

### App Store Connect + Xcode Cloud

1. developer.apple.com → Certificates, Identifiers & Profiles → Identifiers → **+** → App IDs →
   explicit bundle ID `net.linekeeper.up`, description "LineKeeper Up"; capabilities can stay default
   (Associated Domains is added later with the deep links, plan 5.8).
2. App Store Connect → Apps → **+** → New App: iOS, name **LineKeeper Up**, primary language English
   (U.S.), bundle ID `net.linekeeper.up`, SKU e.g. `lkup-ios`, full access.
3. The app → **Xcode Cloud** tab → Get Started → connect the GitHub account and grant Xcode Cloud
   access to `zritel17/linekeeper-up` (repository is private: install the Xcode Cloud GitHub App on
   it). When asked for the product, pick the `App` workspace under `apps/mobile/ios/App`.
4. Workflow `Release`: start conditions **Tag Changes**, pattern `v*` (builds every `vX.Y.Z` tag;
   uncheck "Branch Changes" and "Pull Request Changes"); manual start is always available via
   "Start Build" in the Xcode Cloud tab or from Xcode. Environment: latest released Xcode and macOS.
   Actions: **Archive – iOS**, deployment preparation *TestFlight (Internal Testing Only)* until the
   store listing exists, then *TestFlight and App Store*. Post-action: TestFlight Internal Testing
   → an internal tester group. Signing is managed by Xcode Cloud (the project uses
   `CODE_SIGN_STYLE = Automatic`); if the first archive fails with "no team", set
   `DEVELOPMENT_TEAM = <Team ID>` in both `App` target configurations of `project.pbxproj` and commit.
5. Run the workflow manually once before tagging. Its log shows the `ci_post_clone.sh` steps; the
   TestFlight build number is Xcode Cloud's counter.
6. Before the first App Store submission: privacy policy URL, App Privacy answers (camera, photos,
   local network — no tracking), age rating, screenshots, and the App Store icon (the icon set is
   still the Capacitor template).

### Google Play Console

1. Play Console → **Create app**: name **LineKeeper Up**, default language English (United States),
   App, Free; accept the developer programme policies and US export laws declarations.
2. Dashboard → "Set up your app": privacy policy URL, app access (the app needs a plant server —
   provide test instructions), ads (none), content rating questionnaire, target audience (18+),
   data safety, news app (no), government app (no), app category (Business), contact details, store
   listing (512×512 icon, 1024×500 feature graphic, phone screenshots).
3. Testing → **Internal testing** → Create new release. On the first release Play offers
   **Play App Signing**: choose "Use Google-generated key" so Google holds the app signing key and
   our keystore is only the upload key. Upload `app-release.aab` built with
   `LKUP_VERSION_CODE=1`; release name = `VERSION`. This first upload fixes the package name
   `net.linekeeper.up` forever.
4. Testers: create an email list, add the phones, save; share the opt-in link. Roll out.
5. Every later upload: bump `VERSION` (if the release changed) and `LKUP_VERSION_CODE` (+1, always).
6. Launcher icons are the LineKeeper Up product icon on every density (commit `bbeb7a6d`); the splash
   (`drawable*/splash.png`) is checked on the phone.

## Typecheck and tests

```sh
bun run typecheck        # tsc --noEmit (TypeScript 5.9 inside this package, see below)
bun run test             # vitest: src/trust.test.ts (Preferences mocked), src/connect.test.ts (QR parsing,
                         # fingerprint comparison), src/trust-plugin.test.ts and
                         # src/background-plugin.test.ts (the web no-ops of the in-app plugins),
                         # src/notify-service.test.ts (the notification service's facade: Android's service,
                         # the iPhone's APNs registration)
bun run ios:test         # swift test: ios/LKUpPushKit (token hex, push payload, the notification stream's core:
                         # SSE parser, frames, reconnect policy, the engine, the connector against a loopback
                         # server; needs no simulator)
```

Root `bun run lint` covers this package except `ios/` and `android/` (excluded in `biome.json`);
the root `vitest.config.ts` lists `apps/mobile` as a project, so the root `bun run test` runs these
too. The native decision code has no unit tests: it is exercised by the phone probe below.

### Why TypeScript 5 is a devDependency here

The Capacitor CLI loads `capacitor.config.ts` by `require("typescript")` from the app directory and
`ts.transpileModule(...)`. The repo's TypeScript 7 (native `tsc`) ships no JavaScript API, so
`typescript@^5.9` is installed **only in this package** (nested under `apps/mobile/node_modules`).
The root toolchain is unchanged; `bun run typecheck` in this package therefore runs TS 5.9.

## Plugins (Capacitor 7 peer range checked for each)

| Plugin | Version | Used for |
|---|---|---|
| `@capacitor/core`, `@capacitor/cli`, `@capacitor/ios`, `@capacitor/android` | 7.6.x | runtime, CLI, platforms |
| `@capacitor-community/sqlite` | 7.0.x | replica + `outbox_<person>.db` (plan 5.11); SQLCipher available for the outbox |
| `@capacitor-mlkit/barcode-scanning` | 7.5.x | asset / part QR scanner (plan 5.8); pulls GoogleMLKit 7 → iOS 15.5 minimum |
| `@capacitor/camera` | 7.0.x | photos on requests and work orders |
| `@capacitor/filesystem` | 7.1.x | pinned documents, export files (the share path below writes them to the cache) |
| `@capacitor/share` | 7.0.x | the system share sheet for PDF / CSV / Excel exports and the recovery keys file where the WebView has no Web Share API (Android; `src/share.ts`, contracts §3 As built 2026-10-09) |
| `@capacitor/network` | 7.0.x | "N unsynced" / online state (plan 5.10) |
| `@capacitor/app` | 7.1.x | foreground events (sync within a minute of returning), deep-link URL events |
| `@capacitor/preferences` | 7.0.x | small settings, including the trust pin (see below) |
| `@aparajita/capacitor-secure-storage` | 7.1.x | per-person outbox key and session secrets |
| `LkUpTrust` (in-app, no package) | — | TOFU certificate trust: pin, prompts (plan 5.3, see below) |
| `LkUpBackground` (in-app, no package) | — | background sync hand-off: BGTaskScheduler / WorkManager (plan 5.10, see below) |

**Secure storage choice.** `@aparajita/capacitor-secure-storage` 7.1.x targets Capacitor 7
(`@capacitor/core ^7.4`), stores in the iOS Keychain (with an explicit, off-by-default iCloud sync
switch) and on Android encrypts with AES-GCM under an Android Keystore key before writing to
SharedPreferences — exactly the "key of this person from Keychain/Keystore" the plan 5.11 outbox
needs. It has a typed API for JSON values, a key prefix to namespace per person, and is actively
maintained (8.x exists for Capacitor 8, so the upgrade path is clear). The alternatives checked:
`@evva/capacitor-secure-storage-plugin` 4.x (Capacitor 7, smaller API, no prefix/namespace) and
`capacitor-secure-storage-plugin` 0.13 (already requires Capacitor 8).

Platform requirements set by the plugins: Android `minSdk 24` (Play automatic protection), `compileSdk 36` / `targetSdk 36` (Play policy for new apps since 2026-08-31), JDK 21, AGP 8.7.2,
Gradle 8.11.1 (Capacitor 7 template); iOS deployment target **15.5** (raised from the template's 14.0
because GoogleMLKit/BarcodeScanning 7.0.0 requires it; set in `ios/App/Podfile` and the Xcode project).

Permissions in place: Android `CAMERA` (+ camera feature not required), storage permissions capped at
API 32 for `saveToGallery`, `ACCESS_NETWORK_STATE`; iOS `NSCameraUsageDescription`,
`NSPhotoLibraryUsageDescription`, `NSPhotoLibraryAddUsageDescription`, `NSLocalNetworkUsageDescription`,
`NSMicrophoneUsageDescription` (voice notes, contracts §161: the web view's `getUserMedia`; Capacitor's
`WebViewDelegationHandler` grants the capture, the system alert is the only prompt), plus `UIBackgroundModes: [fetch]` and `BGTaskSchedulerPermittedIdentifiers` for background sync (below).

### Client database on the phone (plan 5.11, contracts §15)

`@lkup/db-client` opens `lkup-client` through `@capacitor-community/sqlite` whenever
`Capacitor.isNativePlatform()` is true (`packages/db-client/src/backends/capacitor.ts`:
`createConnection(name, encrypted=false, "no-encryption", 1, readonly=false)`). `capacitor.config.ts`
matches that: `CapacitorSQLite.iosIsEncryption` and `androidIsEncryption` are `false` — whole-database
encryption stays off by decision (contracts §12: the replica is disposable, the queue is per person and
its rows are encrypted by the db-client cipher with the person's Keychain/Keystore key, not by
SQLCipher); `iosDatabaseLocation: "Library/CapacitorDatabase"` puts the file in
`Library/CapacitorDatabase/lkup-clientSQLite.db` (Android: `databases/lkup-clientSQLite.db`). What the
owner should see on **`/sync`** after sign-in: *Local replica* = **Persistent** with the badge
**`capacitor`** (a `memory` badge with *Not persistent* means the plugin failed to open the file — send
the native log). Then the §12 check: write offline, kill the app, reopen — the pending op is still
listed.

`CapacitorHttp` is **disabled** in `capacitor.config.ts` on purpose: enabling it would route `fetch`
through native HTTP clients and bypass the WebView trust hooks below.

## TOFU certificate trust (plan 5.3, phase 1 contracts §4)

The server's `GET /api/health` returns `fingerprint: "sha256:<base64>"` = SHA-256 over the DER
SubjectPublicKeyInfo of the plant **CA** certificate; the TLS chain it serves is leaf + CA. The phone
pins that string under the Preferences key `lkup.pinned_spki` and compares it with the SPKI hash of
every certificate in a presented chain — no hostname binding, so IP changes and Tailscale addresses
keep working; a different fingerprint is an explicit warning. `CapacitorHttp` stays disabled so
every request goes through the WebView and reaches the hooks below.

### The decision, per platform

| | iOS | Android |
|---|---|---|
| Hook | `ServerTrustNavigationDelegate.swift` — a forwarding `WKNavigationDelegate` installed by `LkUpBridgeViewController.capacitorDidLoad()`; `webView(_:didReceive:completionHandler:)` for `NSURLAuthenticationMethodServerTrust` | `LkUpWebViewClient.java` (a `BridgeWebViewClient`) installed by `MainActivity.onCreate`; `onReceivedSslError` |
| What the platform hands over | the whole `SecTrust` chain (`SecTrustCopyCertificateChain`, leaf first) | only the **leaf** (`SslError.getCertificate()`) |
| Pin matches | any chain certificate's SPKI equals the pin → `.useCredential(URLCredential(trust:))`; WebKit then caches the credential for the session | a background thread opens **one TLS handshake** to the same host:port (`SSLSocket`, 5 s budget) through a `PinningTrustManager` that records the chain and enforces the pin: a chain certificate carries the pinned SPKI, the leaf is signed by it (`leaf.verify(anchor.getPublicKey())`), and the captured leaf is byte-for-byte the leaf the WebView complained about. Success → `handler.proceed()` on the main thread |
| Pin exists, no match | `.cancelAuthenticationChallenge` + `certificateChanged` event | `handler.cancel()` + `certificateChanged` event |
| No pin yet | `trustPrompt` event with the chain fingerprints (leaf first, CA last) + `.cancelAuthenticationChallenge` | the chain is still captured (the person must see the CA fingerprint), `trustPrompt` + `handler.cancel()` |
| Caching | WebKit: per session and protection space, once a credential was accepted | this client: per host:port + leaf DER while a pin exists (`decisions`); handlers for the same key that arrive during a check are queued and answered together. WebView itself also remembers a `proceed()` per host and certificate |
| Where the challenge arrives | main thread; answered synchronously | UI thread; the handler is answered later from the main thread (`SslErrorHandler` allows that) |

Both hooks log under the tag `LkUpTrust` (Android `adb logcat -s LkUpTrust`) / the `os.Logger`
subsystem `net.linekeeper.up`, category `trust` (iOS Console.app or
`log stream --predicate 'subsystem == "net.linekeeper.up"'`). On iOS every challenge is numbered
(`challenge #n … host:port`) so the phone log shows whether a WebSocket handshake reaches the
delegate at all — see "Known limitations".

There is no "system default" branch: inside the app every TLS peer is the plant server and the
pin, not the platform store, is the anchor. One pin per install in phase 1: pointing the app at a
*different* plant shows the "certificate changed" screen, and "Forget the old certificate" is the
way to re-pin.

### The `LkUpTrust` plugin (bridge)

An in-app Capacitor plugin on both platforms (`ios/App/App/LkUpTrustPlugin.swift`,
`android/…/LkUpTrustPlugin.java`), registered by hand because Capacitor 7 auto-registers only npm
plugins (`packageClassList` in the generated `capacitor.config.json`): iOS
`bridge?.registerPluginInstance(LkUpTrustPlugin())` in `capacitorDidLoad()`, Android
`registerPlugin(LkUpTrustPlugin.class)` **before** `super.onCreate()` in `MainActivity`.

| Method / event | Payload | Notes |
|---|---|---|
| `getPinned()` | → `{ fingerprint: string \| null }` | reads the same store `@capacitor/preferences` uses |
| `setPinned({ fingerprint })` | rejects unless `sha256:<base64>` | writes the pin, clears the pending prompt |
| `clearPinned()` | | the next connection prompts again |
| `getPending()` | → `{ prompt: { host, port, fingerprints } \| null }` | the last unanswered prompt; the first fetch usually fires before the web listener exists |
| event `trustPrompt` | `{ host, port, fingerprints }` | fingerprints leaf first, CA last; retained until a listener consumes it |
| event `certificateChanged` | `{ host, port, fingerprints, pinned }` | `pinned` = the stored value that did not match |

TypeScript: `src/trust-plugin.ts` (`LkUpTrust`, `hasNativeTrust`, `getPinned`, `setPinned`,
`clearPinned`, `getPendingPrompt`, `onTrustPrompt`, `onCertificateChanged`) is what the web app
imports through `@lkup/mobile`; on the web it resolves to a no-op `WebPlugin`. `src/trust.ts`
(`setPinnedFingerprint` and friends over `@capacitor/preferences`) still works and reads the same
key. `src/connect.ts` holds the pure helpers (`parseConnectQr`, `formatConnectQr`,
`compareFingerprint`, `pinnableFingerprint`); `src/scanner.ts` wraps the MLKit `scan()` UI.

### Plant QR

```
lkup://connect?url=<https url>&fp=<sha256:...>&id=<instance_id>
```

`url` is the server base (`https://host:port`, a path is dropped), `fp` the CA fingerprint from
`/api/health` (optional; a malformed one makes the whole code invalid), `id` the `instance_id`
(optional). A bare `https://host:port` also scans, without a fingerprint. `formatConnectQr` builds
it, `parseConnectQr` reads it.

### Screens (apps/web)

- `/connect` — native only in practice (on the web it says the server is the page origin). Server
  address (validated with `normalizeServerBase`), optional expected fingerprint, "Scan plant QR"
  (MLKit, hidden on the web), "Connect" → `setServerBase(url)` + `GET /api/health`. The first
  fetch fires the TOFU prompt: the CA fingerprint in a cell with a lamp — green when it matches the
  expected one, amber without an expectation, red when it differs — plus the leaf below it, and
  "Trust this server" (`setPinned`, then the fetch is retried) / "Cancel". A `certificateChanged`
  event shows the explanation and "Forget the old certificate", which asks twice, then clears the
  pin and prompts again. "Forget this server" (also twice) clears the pin and the address. An app
  that starts in the shell without a server base is sent to `/connect` (`NativeConnectGate`), and
  the shell's "More" menu shows **Connect** instead of the browser-only "Trust this server".
- `/probe` — the four traffic kinds against the configured server, one lamp per row, "Copy report".

### Running the probe on a phone (what the owner does)

1. Install the build (TestFlight / Play internal). Start the LineKeeper Up server on the plant PC;
   its console prints `fingerprint: sha256:…`, and `/api/health` in a browser shows the same.
2. Open the app. It lands on **Connect**. Type `https://<plant-pc-ip>:8420` (or scan the plant QR)
   and tap **Connect**.
3. **Trust this server?** appears with the fingerprint. Compare with the console; tap **Trust this
   server**. The screen turns to **Connected** (version, mode, instance id).
4. Tap **Sign in**, enter the first-admin invite code from the server log (track C's screen), then
   open **More → Connect** → **Run the connection check** (`/probe`).
5. Tap **Run the check** and wait: API fetch, 9 MB upload (three chunks), PDF (a frame loads; tap
   **Open in a new window** as well, then **Yes, it showed** or **No, it did not**), WebSocket,
   and SSE when the socket failed.
6. Tap **Copy report** and paste it back, with the phone model and OS version. Add the native log
   for the WebSocket row: Android `adb logcat -s LkUpTrust`, iOS Console.app filtered on
   `net.linekeeper.up` (the `challenge #n` lines, with their timestamps relative to the check).
7. Then the negative case: on the PC delete the server's `ca.key`/`ca.crt` (a new CA) and restart
   it, reopen the app → **Certificate changed** must appear; **Forget the old certificate** twice →
   the prompt returns with the new fingerprint.

What the report must show for phase 1 to close: rows a-c PASS on both phones, row d PASS on at
least one channel per phone (WebSocket, or SSE where the socket fails), the PDF answer, and the
challenge/log lines for the socket. What we expect from the platforms and want confirmed:

- **Android WebSocket:** the WebView reports no SSL callback for sockets; the socket should succeed
  only because `proceed()` for the same host + certificate was already remembered by the health
  fetch. If the row fails, SSE is the live channel on Android (plan 5.3).
- **iOS WebSocket:** unknown whether WebKit routes the socket handshake through
  `didReceive challenge`. If the row fails and no `challenge #n` line appears at that moment, the
  socket bypasses the delegate and SSE is the channel on iOS too.
- **PDF inline:** WKWebView renders PDFs in an iframe; Android's WebView does not (expect a blank
  frame and the system viewer from "Open in a new window"). The manual Yes/No records it.

### What the probe needs from the server (track A)

- `GET /blobs/:sha?token=<session>` — the PDF row opens the blob in an `<iframe>` and with
  `window.open`, neither of which can send `Authorization`; the same query-token allowance as
  `/sync/ws` and `/sync/sse` (EventSource cannot set headers either).
- The uploader can read back its own blob: the probe's blobs are not linked to any attachment, so
  `canReadBlob` over `attachment_link` rows alone would answer 404.

### Known limitations

- Android answers `SslErrorHandler` asynchronously: the first request to a new host:port + leaf
  waits for one extra TLS handshake (LAN, well under a second). The cache is per WebView client,
  i.e. per app process.
- iOS cannot tell which request raised a challenge; the numbered log lines are the observation.
- `certificateChanged` fires for every failing request while the old pin stays; the web app shows
  one screen and ignores repeats.
- The "Insecure LAN mode" HTTP switch (plan 5.3) stays out of the native layer; it is a web-app
  setting for a later phase.

## Background sync — best effort (plan 5.10, phase 1 contracts §13)

The sync engine lives in the web bundle, so only a live WebView can push and pull; there is no
headless sync in phase 1. Background execution is therefore a hand-off: the OS gives the app a
slot, the native side passes it to the web app as an event, the web app runs one round of the
same loop within the budget and reports back, the native side ends the OS task and asks for the
next slot. The foreground loop syncs at once whenever the app opens; background sync only shortens
the wait for changes made offline and left in the outbox.

### The `LkUpBackground` plugin (bridge)

An in-app plugin on both platforms (`ios/App/App/LkUpBackgroundPlugin.swift`,
`android/…/LkUpBackgroundPlugin.java` with `SyncWorker.java`), registered by hand next to
`LkUpTrust` (iOS `capacitorDidLoad()`, Android `MainActivity.onCreate` before `super.onCreate()`).

| Method / event | Payload | Notes |
|---|---|---|
| `schedule()` | | iOS: submits a `BGAppRefreshTaskRequest` (earliest +15 min, replaces a pending one); Android: enqueues the unique periodic work `lkup-sync` |
| `cancel()` | | iOS: cancels the pending request; Android: cancels the unique work. A run in flight is not interrupted |
| `complete({ ok })` | | the web app finished its round or gave up: iOS `setTaskCompleted(success: ok)`, Android releases the waiting worker; a no-op when nothing is in flight |
| `setPending({ count })` | | the outbox size after every change; iOS holds the process on resign-active while it is > 0, `0` releases the hold early |
| `getPending()` | → `{ event: { reason, budget_ms } \| null }` | the last event nobody completed; the app may have been launched into the background for it and the web listener attaches late |
| event `backgroundSync` | `{ reason: "refresh" \| "processing", budget_ms }` | the OS gave background time: `refresh` = iOS app refresh (budget 25 000 ms), `processing` = Android WorkManager (540 000 ms). Delivered to a listener when one exists, otherwise kept for `getPending()`; cleared by `complete` |

TypeScript: `src/background-plugin.ts` (`LkUpBackground`, `hasNativeBackground`, `onBackgroundSync`,
`getPendingBackgroundEvent`, `completeBackgroundSync`, `scheduleBackgroundSync`,
`cancelBackgroundSync`, `setPendingCount`), exported from `@lkup/mobile`; on the web the plugin is a
no-op stub. The web glue is `apps/web/src/sync/background.ts`:
`startBackgroundSync({ syncNow, pendingCount, subscribe?, budgetMs?, plugin? })` subscribes, consumes
`getPending()`, calls `schedule()`, runs one round per event with a `budget_ms − 3000` ms timeout
(at least 1 s), calls `complete({ ok })` and `schedule()` again, ignores an event that arrives while a
round runs (same OS grant), and reports `setPending` whenever `pendingCount()` changes (initially and
on every `subscribe` notification). The returned `stop()` removes the listener and calls `cancel()`; a
round in flight still completes but nothing is re-scheduled. `SyncProvider` starts it after sign-in
and stops it on sign-out (`syncNow: () => loop.syncNow()`, `pendingCount: () => loop.state.pending`,
`subscribe: (l) => loop.subscribe(l)`).

### Per platform

| | iOS | Android |
|---|---|---|
| Mechanism | `BGTaskScheduler`, identifier `net.linekeeper.up.sync`, `BGAppRefreshTaskRequest` with `earliestBeginDate = now + 15 min` | WorkManager `PeriodicWorkRequest` (15 min, `NetworkType.CONNECTED`), unique name `lkup-sync`, `ExistingPeriodicWorkPolicy.UPDATE`; `androidx.work:work-runtime` 2.10.5 (`androidxWorkVersion` in `variables.gradle`, dependency in `app/build.gradle`) |
| Declared in | `Info.plist`: `BGTaskSchedulerPermittedIdentifiers` = [`net.linekeeper.up.sync`], `UIBackgroundModes` = [`fetch`]. Xcode's *Background Modes* capability is only a UI over `UIBackgroundModes` (no entitlement), so the committed plist is all it takes; Signing & Capabilities shows *Background fetch* checked | nothing to declare: WorkManager initialises itself through `androidx.startup` from the library manifest |
| Registration | `AppDelegate.application(_:didFinishLaunchingWithOptions:)` → `LkUpBackgroundPlugin.registerTask()`, before the launch finishes as BGTaskScheduler requires | `MainActivity.onCreate` → `registerPlugin(LkUpBackgroundPlugin.class)` before `super.onCreate()` |
| When the slot comes | the launch handler (dispatched to the main thread) submits the next request first, keeps the task, posts `backgroundSync { refresh, 25000 }`; the expiration handler completes the task with `success: false` and drops the event | `SyncWorker.doWork()` asks the plugin for a run: with a live bridge (`MainActivity` alive) it posts `backgroundSync { processing, 540000 }` and blocks on a `CountDownLatch` until `complete` (≤ 9 min; WorkManager stops a worker at 10); without one it returns success without work |
| App not running | iOS launches the app into the background for the slot: the web bundle loads, the provider restores the session and the glue finds the event with `getPending()` | nothing happens — no headless WebView in phase 1; the next foreground start syncs at once |
| Leaving the app | `SceneDelegate.sceneWillResignActive` → `beginBackgroundTask` for up to 25 s while the reported count is > 0, released on `sceneDidBecomeActive`, on `setPending({ count: 0 })`, on timeout or expiry — so a push already in flight finishes (with the UIScene life cycle the `AppDelegate` active/inactive methods are not called) | the WebView keeps running while the activity is stopped (Capacitor `KeepRunning` default); the OS may freeze or kill the process later |
| Log | `os.Logger` subsystem `net.linekeeper.up`, category `background` | tag `LkUpBackground` (`adb logcat -s LkUpBackground`) |

### Limitations

- Best effort by design. iOS decides when, and whether, an app-refresh slot comes: usually after the
  person has used the app a few times, never with Background App Refresh off in Settings (or Low
  Power Mode), never on the Simulator; the interval is rarely the 15 minutes asked for. Android runs
  the periodic work every 15 minutes at the earliest, later under Doze or battery optimisation.
- No headless WebView: on Android a run needs `MainActivity` alive (the app in recents, not swiped
  away); on iOS the OS launches the app for the slot, but that costs a full web-bundle start inside
  a ~30 s budget, so the first background run after a kill may only bootstrap.
- `complete` is what ends the OS task. When nobody is signed in the glue does not run, an iOS slot
  expires unused (`success: false`) and `cancel()` at sign-out stops further requests.
- iOS gives the app no measured budget for an app-refresh task; 25 000 ms is the documented order of
  magnitude, and the expiration handler is the safety net.

### What the owner checks on the phones (contracts §15)

1. Sign in on the phone; `/sync` shows *Persistent* / `capacitor`. Stop the server on the PC.
2. Create a request on the phone: `/sync` shows 1 pending (unsynced).
3. Press Home (do not swipe the app away), lock the phone, then start the server again. Leave the
   phone on Wi‑Fi for 20+ minutes (iOS: Background App Refresh on, not in Low Power Mode).
4. The server log shows the push from the phone's node while the app was in the background.
   Then open the app: `/sync` shows 0 pending and a last-sync time inside that window.
5. Attach the native log with the report: iOS Console.app filtered on subsystem `net.linekeeper.up`,
   category `background` (`app refresh started` … `app refresh completed by the web app, ok=true`);
   Android `adb logcat -s LkUpBackground` (`asked the web app for a sync round` … `web app completed
   the round: ok=true`, or `no live WebView` when the activity was gone).

Developer shortcuts: on iOS, run the app from Xcode on a device, pause it and enter
`e -l objc -- (void)[[BGTaskScheduler sharedScheduler] _simulateLaunchForTaskWithIdentifier:@"net.linekeeper.up.sync"]`
in the debugger console to force the slot; on Android `adb shell dumpsys jobscheduler | grep -A 3
net.linekeeper.up` lists the WorkManager job ids and `adb shell cmd jobscheduler run -f
net.linekeeper.up <id>` runs one now.

## Notification service — Android (contracts §178)

A foreground service holds `GET /api/notify/stream` with a phone token while the app is closed and posts a
notification per frame. Kotlin, beside the Java (the Kotlin Gradle plugin 1.9.25 and OkHttp 4.12.0 were added
for it): `android/app/src/main/kotlin/net/linekeeper/up/notify/` — `Plugin.kt` (the `LkUpNotifyService` plugin,
TypeScript `src/notify-service.ts`), `Service.kt`, `Engine.kt` (the loop), `Reconnect.kt`, `SseParser.kt`,
`Frame.kt`, `Pin.kt` (the same pin as `LkUpWebViewClient`, read from the same preference), `Http.kt`, `Store.kt`
(the token sealed with a Keystore key), `Notifier.kt`, `BootReceiver.kt`. The service type is `specialUse`
(`AndroidManifest.xml` says why).

```sh
cd apps/mobile && LANG=en_US.UTF-8 bunx cap sync android      # once per checkout: writes android/capacitor-cordova-android-plugins
cd android && JAVA_HOME=/opt/homebrew/opt/openjdk@21 ANDROID_HOME=$HOME/Library/Android/sdk ./gradlew testDebugUnitTest
```

The unit tests (`app/src/test/kotlin/…`) are plain JUnit, no device: the SSE parser, the frames, the reconnect
policy and the loop, the pin with a throwaway CA. A Gradle run is a heavy run on the shared Mac: through
`tools/lock.sh`, one at a time. The service itself is checked on a phone (contracts §178, Phone check).

## Notification service — iPhone (contracts §180.3 local push, §180.4 APNs)

`ios/App/App/LkUpNotifyServicePlugin.swift` is the iPhone's half of the `LkUpNotifyService` plugin (the same name
as Android's, TypeScript `src/notify-service.ts`). **Local push (part 5b):** `start({ url, plantName, person, token?,
ssids })` stores the token in a keychain item and the server, pin, person and a `generation` in the app group
`group.net.linekeeper.up`, then saves the `NEAppPushManager` (`matchSSIDs` = `ssids`) that makes iOS start the
`LKUpPush` extension on those networks; `stop()` removes all of it; `setForeground` keeps the 20-second lease in the
group while the page is in front; `status()` → `state` `unavailable | off | waiting | connecting | connected |
reconnecting | stopped`. **A build without the App Groups entitlement, or whose manager cannot be saved (no
`app-push-provider`: every build until switch L), reads `unavailable`**, stores nothing and the web app mints no phone
token for it. The pure parts are `ios/LKUpPushKit/Sources/LKUpPushKit/LocalPushState.swift`; the web side is
`apps/web/src/lib/notify-service.ts` and `shell/NotifyService.tsx`. **APNs (part 7d):** `registerPush()` →
`{ token, environment }` (`registerForRemoteNotifications()`; the token comes back through `AppDelegate`'s two
callbacks as lower-case hex; rejected `unavailable` when APNs refuses — a build with no `aps-environment` in
`App.entitlements`, which is every build until the Push capability is switched on — or does not answer in 15 s),
`status()` → `{ platform: "ios", push: "pending" | "registered" | "unavailable" | "denied", … }`, and the
plugin is Capacitor's `pushNotificationHandler`: a push while the app is open is shown, a tap fires
`notifyOpened { link, instance_id }`. No `@capacitor/push-notifications` (§180.1 (f)). The web side is
`apps/web/src/lib/push-register.ts`.

The pure parts (token hex, environment, the state, what `start` bumps, when the manager is saved, push payload →
link) are the Swift package
`ios/LKUpPushKit/`, Foundation only; the `App` target compiles its files by file reference (no package in the
Xcode project). `bun run ios:test` runs its Swift Testing suite on this Mac, no simulator (it is in the gate's `mac`
stage). The plugin itself (UIKit, Capacitor, UserNotifications) is compiled by `bun run ios:build` and runs only
on the phone.

## Notification extension — the dormant `LKUpPush` target (contracts §180.2, part 5a)

The iPhone's local push (the notification stream held with the app closed, on the plant's Wi-Fi) is a Network
Extension, `NEAppPushProvider`, which Apple allows only with the Local Push Connectivity entitlement (Next J.0).
It is built now and **dormant**: `LKUpPush` is a target of `ios/App/App.xcodeproj` that compiles, but `App` neither
depends on it nor embeds it, the shared scheme `App` does not build it, and `App.entitlements` is untouched — so
`bun run ios:build`, the signed archive and Xcode Cloud build what they built before. (`xcodebuild -list` also
prints a scheme `LKUpPush`; that is the one Xcode makes up on the fly for a target, it is not in the repository.)

- The logic is Foundation-only Swift in `ios/LKUpPushKit/` (`swift test` runs it): `SseParser` (bytes, any
  chunking), `Frame` (+ `localNotificationId`), `ReconnectPolicy` (1 s → 60 s, stops on 401/403/410/404/426),
  `PushEngine` (the loop: backlog until `ready`, the cursor, `Last-Event-ID`, the 8 s head and 60 s silence
  watchdogs, dedupe, the foreground lease, a new `generation`), `StreamConnection` (`URLSession` streaming GET with
  the phone token and a delegate that accepts a chain only when it carries the stored SPKI pin; the ack POST),
  `NoticePoster` (frame → `UNNotificationRequest`), `Scheduler` (clock, `AckBatcher`, `ForegroundLease`).
- The extension is `ios/App/LKUpPush/`: `PushProvider.swift` (the `NEAppPushProvider` subclass, the app group /
  keychain store, the Darwin-notification observer), `LocalPushShared.swift` (the group `group.net.linekeeper.up`, the
  keys and the keychain item, compiled into `App` too since part 5b), `Info.plist`, `LKUpPush.entitlements`
  (`app-push-provider` + the app group). The target compiles the kit's files and `App/App/SpkiPinning.swift` by file
  reference; no pods, no Capacitor.
- Check that it compiles (no signing, no pods):
  `xcodebuild -project ios/App/App.xcodeproj -target LKUpPush -configuration Debug -sdk iphoneos CODE_SIGNING_ALLOWED=NO build`.
- The release bump (`MARKETING_VERSION`, `CURRENT_PROJECT_VERSION`) now edits the extension's two lines as well as
  the app's: App Store Connect rejects an extension whose versions differ.

## Deep links (plan 5.8)

Two kinds of link open the app from the phone's own camera; `src/links.ts` (`onAppLink`,
`parseAppLink`) delivers both to the web app, which acts on them in `shell/NativeConnectGate.tsx`.

- **The plant and invite QR**, `lkup://connect?…` (above). Declared as a URL scheme in
  `ios/App/App/Info.plist` and as an `intent-filter` in `AndroidManifest.xml`.
- **Printed labels**, `https://qr.linekeeper.net/a/<ulid>?s=<instance_id>` (machines; `/l/`
  locations and `/p/` parts follow the same shape; the host was fixed by the owner on 2026-09-27
  and is served from the `linekeeper-site` repository, folder `qr/`). iOS: a universal link — the
  associated-domains entitlement `applinks:qr.linekeeper.net` in `ios/App/App/App.entitlements`,
  verified by Apple's CDN against `/.well-known/apple-app-site-association` on the host (team
  `VZ69PZ34B9`, bundle `net.linekeeper.up`). Android: the `autoVerify` intent filter in
  `AndroidManifest.xml`, verified against `/.well-known/assetlinks.json` (the Play App Signing
  certificate and the upload key). The label page's "Open in the app" button sends the same label as
  `lkup://a/<ulid>?s=…` (a phone that has the app but landed in the browser); `parseAppLink`
  normalises it to the https form.

On the web side one resolver, `apps/web/src/lib/asset-open.ts` (`resolveScan`), decides what a
label, a scanned text or a typed code opens; the Scan screen and the camera link take the same
path. A link that arrives signed out waits through sign-in; a label not in the replica waits for
the first sync; a label of another server, or one still unknown here, lands on the Scan screen
with its message.

Checks on a phone: `docs/PHONE_TEST.md` items 14–15 (iPhone and Android with the app → the machine's
page; without the app → the label page; `adb shell pm get-app-links net.linekeeper.up` says
`verified`). A signed iOS build must carry the entitlement:
`codesign -d --entitlements :- App.app` on the archive shows `com.apple.developer.associated-domains`
(the 0.9.0 archive did not — the key was still commented out).

## What is verified and what is not

- `bunx cap sync` succeeds with the web build and all eight npm plugins; the in-app `LkUpTrust`
  plugin needs no pod or Gradle module (it lives in the app targets).
- Android `assembleDebug` succeeds (JDK 21, AGP 8.7.2, Gradle 8.11.1) with the trust client, the
  plugin and the async chain check; `bundleRelease` with a throwaway upload keystore was verified
  in phase 0. **2026-10-08, 0.18.2 on the owner's Mac:** `cap sync android` (8 plugins, git clean),
  `assembleDebug` and `bundleRelease` (`versionCode 14`, upload keystore, `jarsigner` OK) with the SDK
  state in Prerequisites. The first bundle failed the 16 KB page-size check on the camera library;
  **2026-10-09** CameraX pinned to 1.4.2 (table above), `bundleRelease` (`versionCode 14`, kept as
  `~/keystores/linekeeper-up-0.18.2-vc14.aab`) and `assembleDebug` rebuilt, all 64-bit libraries 16 KB-aligned,
  `jarsigner` OK. Otherwise the native Android code is the one of 0.12.0 (unchanged since 2026-09-29); the
  web bundle is 0.18.2. Not uploaded to Play; not run on a phone.
- iOS: `bun run ios:build` (generic device, no signing) compiles the Swift sources including
  `LkUpTrustPlugin.swift` and `LkUpBackgroundPlugin.swift` with Xcode 27; Xcode Cloud archives from
  the same workspace.
- Android `assembleDebug` also links `androidx.work:work-runtime` 2.10.5 with `SyncWorker` and the
  `LkUpBackground` plugin.
- **Not verified on a phone yet**: the TOFU prompt, the pin check, the certificate-changed path and
  the four traffic kinds — that is the probe run above (scenario 10) — and the background sync run
  (contracts §15, "Background sync" above). CLAUDE.md rules out the iOS
  Simulator; device checks go through TestFlight / Play internal.

## Not committed

`android/local.properties`, `android/keystore.properties`, `*.jks`, `*.keystore`, `android/build`,
`android/app/build`, `ios/App/Pods`, `ios/DerivedData`, copied web assets (`…/public`), generated
`capacitor.config.json` / `config.xml`, and provisioning material. See the root `.gitignore`,
`apps/mobile/.gitignore` and the platform `.gitignore` files.
