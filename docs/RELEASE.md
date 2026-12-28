# Release recipe

This is the skeleton of the release process for LineKeeper Up. It
follows the same shape as the LineKeeper device's release process
(`lk-on/release_update.py` family) and the LineKeeper mobile app's
(`lk-go/docs/RELEASE.md`), adapted to this repo's own artifacts. Parts
that depend on infrastructure not built yet are marked as such rather than
described as if they already work.

Versioning and tag rules live in `CLAUDE.md` ("Versioning and releases") —
this document is the step-by-step recipe, that one is the policy.

## Pre-flight (every time, before tagging)

Check what has actually shipped before assuming the next number:

```sh
git tag | sort -V | tail
cat VERSION
```

Compare both against the plan and `docs/STATUS.md`. Also confirm
`tools/ci-local.sh` is green on the commit about to be tagged, run in a
clean worktree — GitHub's CI workflow is manual since 2026-09-26 (CLAUDE.md,
"Git, pushes and CI"), and a tag on a red commit still triggers the release
workflow. If the real sequence is unclear, stop
and check before tagging; never tag on a guess.

## Bump and tag

1. Bump the root `VERSION` file to the new `X.Y.Z` (SemVer; PATCH = fixes
   only, MINOR = new user-facing functionality, MAJOR = breaking change;
   numbers only go up, never reused — `CLAUDE.md`).
2. Commit the bump as its own release commit, with a message describing
   what actually changed in this release (not a bare "chore: bump
   version") — this commit is what release notes get built from:

   ```sh
   git add VERSION
   git commit -m "0.2.0: <what actually changed>"
   ```

3. Create an **annotated** tag matching `VERSION` exactly:

   ```sh
   git tag -a v0.2.0 -m "v0.2.0: <what actually changed>"
   ```

4. Push the branch, then push the tag — a release is one of the few
   reasons to push at all, and this push carries everything accumulated on
   the local `main`:

   ```sh
   git push origin main
   git push origin v0.2.0
   ```

5. Build the macOS .dmg on this Mac, signed and notarized
   (`bun run --filter @lkup/mac dmg` with the keys from `~/.lkup`,
   apps/mac/README.md "Signing and notarization"). The tag pipeline builds
   it only when the repository variable `LKUP_CI_MACOS` is `true`.

## Release without GitHub (first done for 0.8.0, 2026-09-26)

When the owner says not to use GitHub, the tag stays local and everything is built on this Mac,
into `~/lkup-releases/vX.Y.Z/`:

- server: `bun run build:server` → the five binaries (`apps/server/dist`);
- macOS: the signed and notarized dmg as in step 5 above;
- Android: `bunx cap sync android`, `LKUP_VERSION_CODE=<next> bun run android:bundle` with the
  upload-key environment, then `play-upload.mjs … --track internal`;
- iOS: `bunx cap sync ios`, `pod install`, then `xcodebuild -workspace App.xcworkspace -scheme App
  -configuration Release -destination 'generic/platform=iOS' archive CURRENT_PROJECT_VERSION=<next>
  -allowProvisioningUpdates` with the App Store Connect key (`-authenticationKeyPath/ID/IssuerID`);
  the build number goes above the last one in App Store Connect (Xcode Cloud's counter included).
  Upload from the command line (worked 2026-10-08; the Apple Distribution certificate is on this Mac now):
  `xcodebuild -exportArchive -archivePath <archive> -exportOptionsPlist <plist> -exportPath <dir> -allowProvisioningUpdates`
  with the same App Store Connect key flags; the plist holds `method` app-store-connect, `destination` upload, `teamID`
  VZ69PZ34B9, `signingStyle` automatic, `manageAppVersionAndBuildNumber` **false**. Organizer's *Distribute App* with that
  box ticked renumbers the build (0.18.0 (26) arrived as 11, 0.18.1 (27) as 12 and 13), so use the command line or untick it;
  read the number back from the API after an upload. To rebuild an old release without `bun`, copy the archive's
  `App.app/public` over `apps/mobile/ios/App/App/public` (git-ignored) and archive with a new `CURRENT_PROJECT_VERSION`.
  **Xcode Cloud's builds cannot go to the App Store** (2026-11-23): the workflow uploads them as `INTERNAL_ONLY`
  (`buildAudienceType`), and attaching one to a version answers 409 "The specified pre-release build could not be added".
  A store version needs the local archive above, numbered over the last one uploaded this way (31 on 2026-11-23).
  The archive stays in `~/Library/Developer/Xcode/Archives/<date>/` (Organizer works too, with the box unticked). Before
  uploading, check that the archive carries the universal-link
  entitlement (plan 5.8; the label host qr.linekeeper.net): `codesign -d --entitlements :- "<archive>/
  Products/Applications/App.app"` must list `com.apple.developer.associated-domains` with
  `applinks:qr.linekeeper.net` — with automatic signing and `-allowProvisioningUpdates` Xcode turns
  Associated Domains on for the App ID itself; if the key is missing, the App ID lacks the
  capability (Certificates, Identifiers & Profiles → Identifiers → net.linekeeper.up). The first `codesign` of the archive asks for the keychain once
  (Always Allow). Run `cap sync ios` (it runs `pod install`) with `LANG=en_US.UTF-8
  LC_ALL=en_US.UTF-8`: CocoaPods on Homebrew's Ruby 4 fails with "Unicode Normalization not
  appropriate for ASCII-8BIT" otherwise.

Not possible without GitHub: the Windows installer (Inno Setup on the Windows runner), the Docker
image, the Linux and Windows smoke runs, a GitHub Release. Pushing `main` and the tag later
runs them.

## Publishing the Windows installer (owner decision 2026-10-08; code-signed since 2026-11-13)

The Windows installer goes to the same public Vercel Blob store as the Mac dmg (`linekeeper-downloads`,
folder `up/`, see `log/mac.md` 2026-10-06 21:50), from the tag run, not from a developer PC: the tag's
`windows-installer.yml` run compiles it, installs, upgrades, uninstalls and reinstalls it on a clean
`windows-latest` runner (`install-smoke.ps1`) and only then uploads the artifact `lkup-setup-<version>`.

1. After the tag run is green, download that artifact **the same day**: it is kept for 3 days
   (`retention-days: 3`). `gh run download <run id> -n lkup-setup-<version> -D <dir>`.
2. Put the file in the release folder (`~/lkup-releases/vX.Y.Z/lkup-setup-<version>.exe`), record its
   SHA-256 in the Mac log, then upload it as the dmg was: `vercel blob put` to `up/lkup-setup-<version>.exe`,
   public, `content-disposition: attachment`. The name carries the version and a file in the Blob is never
   replaced: a new version is a new name.
3. Download it from the public URL and compare the SHA-256 with step 2.
4. The site's `/up` page and a Windows redirect (like `/up/download` for the dmg) live in the `site`
   repository and go out with its own push.

The installer is **code-signed by LineKeeper LLC** (Azure Artifact Signing in `windows-installer.yml`; the
install smoke fails the run when the setup or an installed exe is not signed by that publisher). A new
publisher has no SmartScreen reputation yet, so "Windows protected your PC" may still appear: the person
clicks More info, checks the publisher, then Run anyway (`docs/INSTALL.md` § Windows says so). Say it next
to the download button. 0.22.0 is the first signed installer; it came from the manual run 43536631320 on
the commit that added signing (same product source as the tag v0.22.0), not from the tag run.
Verified with 0.18.2 (2026-10-08): `vercel blob put <exe> --access public --pathname up/lkup-setup-<version>.exe` works for an `.exe`; the CLI has no content-disposition option and the Blob answers `attachment` by itself; the downloaded copy had the same SHA-256.

## What the tag triggers

Pushing a `v*` tag runs the release workflow in CI, which is expected to
produce, as workflow artifacts (not yet a published release — see below):

- The five server binaries (`bun build --compile`): `lkup-server-<target>`
  for `bun-linux-x64`, `bun-linux-arm64`, `bun-windows-x64` (`.exe`),
  `bun-darwin-arm64`, `bun-darwin-x64` (`CLAUDE.md`, plan 5.1, 5.3).
- The installers built from those binaries: the Windows installer (Inno
  Setup + WinSW), the Linux packages (`lkup-server_<v>_{amd64,arm64}.deb`,
  `lkup-assistant_<v>_amd64.deb`, `lkup-linux-{x64,arm64}.tar.gz` with
  `install.sh` and the unit; `.github/workflows/linux-installer.yml`,
  install-tested on `ubuntu-latest`; contracts §197), and the launchd
  packaging for macOS (plan 5.1, 5.3).
- The Docker image, built multi-arch (`linux/amd64`, `linux/arm64`) via
  `docker/build-push-action` with `file: installers/Dockerfile`,
  `context: .`, and **`push: false`** — the image is a CI artifact, it is
  not pushed to a registry as part of tagging (`CLAUDE.md`'s "Installers
  (track F) and CI (track A)" contract).
- A signed update manifest (`manifest.json` + `manifest.sig`), mirroring
  the LineKeeper device's signed-release scheme, for the auto-update
  channel (plan 5.3).

## Smoke test on three OSes

Before trusting a tagged build, each of the produced binaries/installers is
expected to be smoke-tested on the three target OS families (Windows,
Linux, macOS): the service starts, `GET /api/health` returns 200 with the
version matching the tag, and the manager's browser can reach the UI over
HTTPS. The exact smoke script and where it runs (CI runners vs. a manual
checklist) is not decided yet.

## Publishing a GitHub Release

**Publishing a GitHub Release (`gh release create` or the UI) is a separate,
manual step, done only on the owner's explicit instruction** ("делай
релиз" / "do the release") — never automatically as a side effect of
pushing a tag, and never inferred from context. The tag and the CI
artifacts it produces are not, by themselves, permission to publish
(`CLAUDE.md`, "Versioning and releases").

## Mobile releases

Two channels, both fed from the same tag as the server binaries. Neither
step publishes to the public stores: TestFlight and the Play **internal**
track only.

### iOS — Xcode Cloud → TestFlight

- Trigger: the tag `vX.Y.Z` (workflow start condition "Tag Changes", pattern
  `v*`; the same discipline as `lk-go/docs/RELEASE.md` — the tagged
  commit's message becomes the build's "What to Test").
- The runner starts from a bare checkout: `apps/mobile/ios/App/ci_scripts/ci_post_clone.sh`
  installs Bun and Node, runs `bun install --frozen-lockfile`, `bun run build:web`,
  `bunx cap sync ios` and `pod install`. Xcode Cloud then archives the
  workspace `apps/mobile/ios/App/App.xcworkspace`, scheme `App`, and uploads.
- Build numbers: Xcode Cloud's own counter (`CI_BUILD_NUMBER`); the marketing
  version follows `VERSION`.
- One-time owner setup (App Store Connect, cannot be scripted from this
  machine — no Xcode, no App Store Connect API key on file):
  1. Certificates, Identifiers & Profiles → register the App ID `net.linekeeper.up`.
  2. App Store Connect → New App "LineKeeper Up", bundle id `net.linekeeper.up`, SKU `lkup`.
  3. Xcode Cloud → Get Started → connect the GitHub repository `zritel17/linekeeper-up`
     (grant the Xcode Cloud GitHub app access to that private repo), product = the
     `App` project under `apps/mobile/ios/App`, workflow: archive + TestFlight
     internal testing, start condition Tag Changes `v*` (plus a manual start for
     the first build).
  4. Add the internal testers (both phones) to the TestFlight group.

### Android — signed bundle → Play internal track

- Build on this Mac (or in CI later): `bun run build:web`, then in `apps/mobile`
  `bunx cap sync android` and `bun run android:bundle` with the upload-key
  environment (`LKUP_UPLOAD_KEYSTORE`, `LKUP_UPLOAD_KEYSTORE_PASSWORD`,
  `LKUP_UPLOAD_KEY_ALIAS`, `LKUP_UPLOAD_KEY_PASSWORD`; `LKUP_VERSION_CODE` must go
  up on every upload). The keystore lives outside the repository — back it up.
- Upload: `LKUP_PLAY_SERVICE_ACCOUNT=<key.json> node tools/release/play-upload.mjs
  <path-to.aab> --track internal --notes notes.txt`. `--dry-run` checks access
  without uploading.
- One-time owner setup (Play Console, cannot be scripted): create the app
  "LineKeeper Up" (package `net.linekeeper.up`, app, free), accept the
  declarations, enrol in Play App Signing (default), create the Internal
  testing track with the testers' Google accounts, and under Users and
  permissions grant the existing service account
  (`linekeeper-analytics@linekeeper-503219.iam.gserviceaccount.com`)
  Release manager access to this app. Until then the API answers
  `Package not found: net.linekeeper.up`.

### What testers will see in phase 0/1

The app is the web shell loaded from the bundle: placeholder screens in EN/ES
and a health lamp that reads "Server unreachable" until the phone is paired
with a plant server (address selection and TOFU trust are phase 1 work).
That is the expected state for the first TestFlight / internal build.
