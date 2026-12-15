# @lkup/mac — LineKeeper Up for macOS

A native macOS app (Swift 6, SwiftUI, macOS 14+, no third-party code) that installs and runs the
LineKeeper Up server on a Mac so the plant never opens a terminal (plan 5.3). It is a regular
application — an icon in the Dock, a main menu, ⌘-Tab — that also keeps a lamp in the menu bar (see
"Dock, menu bar and windows"). The bundle carries the two darwin server binaries; on first run the
**setup assistant** registers the server as the app's **background item** (see "The server as a
background item": it starts at login, is restarted if it exits, and macOS lists it under Login Items
as LineKeeper Up), waits for it, pairs itself as an admin **station** node with
the first invite the server prints, and then walks the administrator through the rest in eight steps
(see "Setup assistant"). From then on the lamp's panel shows the state, "Signed in as <name>", the
setup progress until it is finished, the two everyday buttons (open the web app signed in, plant
QR), the rest in a grid (people and invites, backup, start/stop, trust the certificate, settings,
logs, updates) and the addresses and the CA fingerprint under "Details"; the app's one window shows
the same in tabs (Overview, Setup, People, Plant QR, Settings, Updates).

```
apps/mac/
  LineKeeperUp.xcodeproj/     Xcode project (one app target, synchronized folder, local package)
  LineKeeperUp/               SwiftUI shell: main.swift, App, Model/ (AppModel, SetupModel, Windows,
                              Preferences, Autopilot), Views/ (MainWindowView with the tabs, OverviewView,
                              MenuView, SetupAssistantView + SetupSteps, PeopleView, PlantQRView,
                              SettingsView), Resources/Localizable.xcstrings
                              (EN + ES), Assets
  LKUpKit/                    Swift package with everything that is not UI (see below) + Swift Testing
  scripts/                    bundle-server.sh, embed-server.sh, build.sh, dmg.sh, smoke.sh, test.sh,
                              sync-strings.py, server.entitlements
  server/                     (git-ignored) binaries + VERSION placed by bundle-server.sh
  build/ dist/                (git-ignored) xcodebuild output, the finished .app and .dmg
```

## Build

Xcode 26/27 with the macOS SDK (the Command Line Tools alone cannot run `xcodebuild`; the scripts
export `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` when it exists). Bun 1.3 for the
server.

```sh
bun run build:web                                                   # apps/web/dist, embedded into the server
bun run build:server -- --target bun-darwin-arm64 --target bun-darwin-x64
bun run --filter @lkup/mac build                                    # → apps/mac/dist/LineKeeperUp.app
bun run --filter @lkup/mac dmg                                      # … plus dist/LineKeeperUp-<ver>[-unsigned].dmg
```

`build.sh` copies the binaries into `apps/mac/server/` (via `bundle-server.sh`) when they are not
there yet, runs `xcodebuild -configuration Release` with `MARKETING_VERSION` from the repo `VERSION`,
and signs the result: ad hoc by default, Developer ID when `LKUP_MAC_SIGNING_IDENTITY` is set (see
Signing). The Xcode build phase "Embed server binaries" (`scripts/embed-server.sh`) copies
`server/*` into `Contents/Resources/server/`; without binaries the app still builds and the first
step of the setup assistant says so. The product is a universal binary; the right server binary is chosen at run time
(`ServerBinary.pick`: native first, x64 under Rosetta as a fallback on Apple Silicon).

Opening the project in Xcode works as usual (scheme `LineKeeperUp`); the package tests appear under
`LKUpKit`.

## Tests

```sh
bun run --filter @lkup/mac test      # swift test --package-path LKUpKit (Swift Testing, ~40 tests, seconds)
bun run --filter @lkup/mac smoke     # builds dist/LineKeeperUp.app if missing, then runs it headless
```

The unit tests cover the model: `/api/health` parsing, `/api/admin/*` and `/api/pair` shapes, the
plant and invite QR text (byte-for-byte what `apps/mobile/src/connect.ts` parses), the LaunchAgent
plist, binary selection and the install decision, `first-invite.txt`, `launchctl print` parsing,
X.509 parsing (SPKI fingerprint = the server's `fingerprint`, SAN list = the addresses), ULIDs, the
Ed25519 node identity and its stores, the state classification (running / starting / stopped / port
busy by another program or another LineKeeper Up instance / failing), and the launchd client against
a fake command runner. Fixtures come from a real first run of the server.

`smoke.sh` runs `LineKeeperUp --smoke --data-dir <tmp> --port 8433`: the app starts its bundled
server as a child process on a temporary data dir, waits for `ca.crt` and health over its own CA,
checks the fingerprint and the SAN, pairs as a station with the first invite, verifies
`/api/session` is an admin, creates a person, issues an invite, lists people, takes a snapshot, reads
the journal status and round-trips the plant QR. No launchd, no Keychain, no windows: it runs in CI.

`LKUP_MAC_AUTOPILOT` drives the real app (launchd, LaunchAgent, Keychain, windows) without a hand on
the mouse; it is how the app was verified on a Mac where screen recording is not available to the
agent:

```sh
defaults write net.linekeeper.up.mac port -int 8434            # optional: the port the first step would ask for
LKUP_MAC_AUTOPILOT="install,status,people,addperson,invite,backup,windows,snapshots,quit" \
LKUP_MAC_AUTOPILOT_DIR=/tmp/lkup-shots \
LKUP_MAC_IDENTITY_STORE=file \
  dist/LineKeeperUp.app/Contents/MacOS/LineKeeperUp
```

Steps: `install` (the first step of the assistant), `status`, `people`, `addperson`, `invite`,
`backup`, `web` (the "Open web app" link, logged, not opened), `stop`, `start`, `port:<n>`,
`pair:<code>`, `wait:<s>`, `agent` (the background item's status, its launchd job, whether an old
LaunchAgent or its binary copy is left, the running and bundled versions, the last notice),
`agent-probe:<plist>` (registers another plist of the bundle — a test copy adds one with its own label
and a spare port —, reports what SMAppService answers and unregisters it; the server's item is not
touched), `windows` (opens the window at every tab and logs its size, minimum and toolbar), `menu` (logs the
activation policy — regular means a Dock icon — the open windows and every item of the main menu),
`shots` (captures the real window through the window server at every step of the assistant and every
tab, the Overview and Settings forms also scrolled to their end), `snapshots` (renders the views to PNG in `LKUP_MAC_AUTOPILOT_DIR`), `quit`.
Preferences can be overridden for one run through the argument domain, e.g. `-dataDir <dir> -port
8499 -onboarded 1` after the executable, without touching the stored ones. Such a run never replaces
the installed server binary or restarts the LaunchAgent on its own (`Preferences.overriddenForThisRun`);
only the explicit steps `install`, `start`, `stop` and `port:` do — before that guard, a test run of a
re-signed build put the owner's LaunchAgent on the test folder and port. The setup assistant has its own steps with
fixed values: `setup:status` (the facts and the checklist), `setup:admin` (Ann Admin,
admin@plant.example, "first password"), `setup:plant` (Acme Plastics / Rancho line), `setup:people`
(Max Manager, Tom Tech), `setup:invite` (the technician's invite and its QR text), `setup:task` (the
first work order), `setup:backup`, `setup:finish`, `setup:reopen`, `setup:render` (every step of the
assistant and the menu to PNG). Output goes to stderr with an `[autopilot]` prefix. `LKUP_MAC_IDENTITY_STORE=file` keeps the node identity in
`~/Library/Application Support/lkup/station-node.json` (0600) instead of the Keychain: use it while
iterating on an ad-hoc signed build, because every rebuild is a new code identity and macOS would ask
for permission to read the Keychain item created by the previous one.

## Dock, menu bar and windows

The app is a regular application, not an `LSUIElement` agent: it has a Dock icon, a main menu
(application menu with About, Check for updates and Settings…, Edit, **View** with the window's
tabs on ⌘1…⌘6, **Server** with Open web app ⌘O, Backup now, Start/Stop server, Logs and Stop server
and quit, Window, Help) and it takes part in ⌘-Tab.

Everything the app shows lives in **one window** with tabs, a segmented control in its toolbar:
**Overview** (the server's state and problems, the setup progress, Open web app, the addresses and
the CA fingerprint, the backups), **Setup** (the assistant), **People** (people & invites),
**Plant QR** (the poster), **Settings** and **Updates**. The lamp in the menu bar stays: its panel is
the quick view, and its buttons, the menu items and the Dock icon open the window at the matching tab
(the Dock icon at the tab it was left on). Launching the app opens the window on Setup until the
server is installed and on Overview afterwards; closing the window leaves the app running (⌘Q quits
it, the server keeps running; "Stop server and quit" does both). The window opens at 880×660 the
first time and then where and as large as it was left (frame autosave `main`). The window's title
text is hidden in the bar (`titleVisibility = .hidden`, 2026-10-07): the tabs are the toolbar's
principal item, centred and required to fit beside the title on both sides, and in Spanish the six
titles did not fit at any usual width, so NSToolbar dropped the control altogether. The title itself
stays on the window (Window menu, Mission Control, accessibility).

Settings → **Show in the Dock** (on by default) is for people who want a menu-bar tool: off, the
app runs as an accessory — no Dock icon, no menu bar of its own — and switches to a regular
application only while its window is open, so the window always comes with its menu and its Dock
presence. The setting applies at once (`NSApplication.setActivationPolicy`) and at launch.

The window is an AppKit `NSWindow` hosting a SwiftUI view (`Windows` in `Model/`, `MainWindowView`
in `Views/`), brought to the front when opened again. The hosting controller bridges the view's
`.toolbar` into the window (`sceneBridgingOptions = [.toolbars]`) and only its minimum size
(`sizingOptions = [.minSize]`, 840×640, the assistant's size): bridging the ideal size too would
resize the window with every tab, and `NSHostingSizingOptions.preferredContentSize` loops in Auto
Layout and crashes. `AppModel.show(_:)` opens it at a tab; `AppModel.select(_:)` only switches tabs
and brings the assistant back at the first step that is not done when it was not on screen. The
application menu shows "LineKeeper Up" (with the space) because `Resources/InfoPlist.xcstrings`
localizes `CFBundleName`; the executable and the bundle stay `LineKeeperUp`.

## What the app does, and where things are

| | Path |
|---|---|
| Data directory (default; the first step of the assistant lets you choose another) | `~/Library/Application Support/lkup` — `lkup.db`, `ca.crt`, `server.crt`, `config.json`, `first-invite.txt`, `backups/`, `blobs/` (server README "Data directory") |
| Server binary + its `VERSION` | inside the app: `Contents/Resources/server/lkup-server-bun-darwin-{arm64,x64}` |
| Background item | `Contents/Library/LaunchAgents/net.linekeeper.up.mac.server.plist` inside the app (source: `LaunchAgents/`), registered with `SMAppService`; launchd label `net.linekeeper.up.mac.server` |
| Versions up to 0.6 (moved away on the first launch of 0.7) | `~/Library/LaunchAgents/net.linekeeper.up.server.plist` and a copy of the binary in `~/Library/Application Support/lkup/bin/` |
| Server logs | `~/Library/Logs/lkup/server.log`, `server.err.log` |
| App preferences | `defaults` domain `net.linekeeper.up.mac`: `dataDir`, `port`, `onboarded`, `setupTaskId` (the first task the assistant created), `showInDock` (default on), `backupFolderBookmark`, `backupFolderPath` and the `backupLast*` results |
| Backup copies | `<chosen folder>/LineKeeper Up Backups/<instance id>/` — `snapshots/` (14), `journal/`, `blobs/`, `audit/audit.db`, `manifest.json`; log `~/Library/Logs/lkup/backup.log` |
| Node identity (Ed25519 key, node id, bearer token) | Keychain item, service `net.linekeeper.up.mac`, account `station-node` (or the file above) |

On every launch the app compares the version the running server reports with the bundled one and
restarts the background item when they differ — replacing the app is how a new .dmg updates the
server. It polls
`https://127.0.0.1:<port>/api/health` every 3 s, trusting only the CA in the data dir; when the CA
rejects what answers on the port, it reads that server's health without trust just to name the other
instance in the menu ("port used by another LineKeeper Up server"). If the launchd job exists but the
process keeps exiting, the last line of `server.err.log` is shown. Stop unregisters the background
item (the server stays down, also after the next login, until Start); Quit leaves the server running;
"Stop server and quit" does both.

## Automatic backup copies

Settings → Backups (and the last step of the assistant) takes a folder — another disk, a NAS, a synced
folder such as iCloud Drive or Dropbox — and keeps a copy of the server's backups there (plan 5.3,
profile `full`). On a Mac the app does it, not the server: in the App Sandbox only the app may write
to a folder the person picked, through a security-scoped bookmark kept in its preferences.

- A second background item, `net.linekeeper.up.mac.backup` (`LaunchAgents/…backup.plist`,
  `StartInterval` 3600, `RunAtLoad`), runs `LineKeeperUp --copy-backups` (LKUpKit `BackupCommand`) every
  hour and at login; the app registers it when a folder is chosen and unregisters it on Stop copying.
  The app does not need to be open.
- One round (`BackupRunner`): when the newest snapshot is a day old it asks the server for one
  (`POST /api/admin/snapshot` with the station's token, read from the Keychain without a dialog); then
  `BackupCopier` mirrors into `<folder>/LineKeeper Up Backups/<instance id>/` the newest 14 snapshots
  (older ones there are deleted; `pre-restore-*` are not copied), the journal days (copied again when
  they grew), the attachments (`blobs/`, content-addressed, only what is missing) and the audit log
  (`audit.db` is its own file, not inside the snapshots of `lkup.db`: copied with `VACUUM INTO` into
  `audit/audit.db`, since the server writes it live in WAL mode, and only when it changed), each file
  under a temporary name and renamed, plus `manifest.json` and a `README.txt`. The server's keys are not
  copied.
  If the server does not answer, the existing snapshots are still copied, with a remark.
- One copy at a time: a `flock` on `<data dir>/backups/.copy.lock`; "Copy now" while the hourly run
  works says so. Results go to the preferences (`backupLastSuccessAt`, `backupLastError`, …) and
  `~/Library/Logs/lkup/backup.log`; the menu turns amber when copies are set up and none succeeded for
  two days or the last attempt failed ("is the disk connected?").
- A bookmark follows a renamed or moved folder, and resolving it mounts a disk image or a network
  share again when it can; a disk that is really gone is reported as a failure, not as "not set up".
- Not yet: restoring from a copy in the app (the server's `POST /api/admin/restore` takes a name in `backups/snapshots`), and
  the `keys` profile (the keys as a file encrypted with a passphrase). A test instance
  (`-dataDir`/`-port`) keeps its copy settings in the `net.linekeeper.up.mac.autopilot` domain and
  never registers the item. Autopilot steps: `backup:folder:<path>`, `backup:copy`, `backup:status`,
  `backup:stop`.

## The server as a background item

The server runs as the app's own background item (`SMAppService.agent`, macOS 13+), not as a plist
the app writes into `~/Library/LaunchAgents`: macOS attributes it to the app (Login Items shows
LineKeeper Up with its icon instead of an anonymous `lkup-server`), nothing is copied out of the
bundle, and it is the part of the Mac App Store path that works without the sandbox.

- The plist (`LaunchAgents/net.linekeeper.up.mac.server.plist`, copied into
  `Contents/Library/LaunchAgents/` by the "Embed server binaries" phase) runs the app's own executable
  with `--serve`: `main.swift` hands over to `ServeLauncher` (LKUpKit) before AppKit starts. It reads
  the data folder and the port from the app's preferences, picks the binary for this Mac (native, x64
  under Rosetta as a fallback), sends stdout and stderr to `~/Library/Logs/lkup/`, enters the data
  folder, sets `LKUP_DATA_DIR`, `LKUP_HOST=0.0.0.0`, `LKUP_PORT` and `execv`s the server — launchd
  keeps the same pid, so `KeepAlive` and `launchctl print` see the server itself. A failure before the
  exec is the last line of `server.err.log` (`[lkup] launcher: …`) and exit code 78.
- `ProcessType` is `Standard`. With `Background` (the old LaunchAgent) the server runs at priority 4 and
  starved on a busy Mac: at a load average of 280 it did not get past start-up for minutes.
- Its own label, `net.linekeeper.up.mac.server`. Registering the old LaunchAgent's label failed with
  "Operation not permitted": macOS keeps that label attributed to the old item.
- Start registers the item (`SMAppService` answers `.notFound`, not `.notRegistered`, before the first
  registration), Stop unregisters it, a new port or a new app version restarts it with `launchctl
  kickstart -k` (the new process reads the preferences again). "A new app version" is also the same
  version rebuilt: replacing the app does not stop the item's process, so at launch the app restarts a
  server that started before the bundled binary's inode change time (`ServerFreshness`). Switched off by the person in System
  Settings → General → Login Items, the item reports `requiresApproval`: the menu says so and opens
  Login Items.
- **Moving an installation from 0.6 or older** happens on the first launch: the old job is booted out
  (waiting until its process has left, it holds the port), its plist deleted, the item registered;
  once the server answers (up to two minutes) the old copy in `bin/` is deleted. If registering
  fails, or the server stays silent, the old LaunchAgent is written back and loaded with the bundled
  binary, and the menu tells why.
- A run with `-dataDir`/`-port`/`-onboarded` on the command line (a test instance) never registers,
  unregisters or restarts the item on its own.

`build.sh` refuses to build when `server/VERSION` differs from the repository's `VERSION`
(`LKUP_MAC_ALLOW_STALE_SERVER=1` overrides): a leftover `server/` from an older build once shipped
server 0.4.0 inside a 0.6 app, and the app installs what it carries.

## Setup assistant

The window's Setup tab — where the window opens on the first launch, and what the menu's "Continue
setup" / "Setup assistant" open afterwards — has eight steps in a sidebar; the state of every step is **derived from the server and
this Mac on every refresh**, never from a flag the app remembers, so a half-done setup resumes at
the first open step after a restart. This assistant is the only first-run setup: the web app has no
wizard of its own (it shows the admin a read-only checklist that points back here). The steps
and what makes each one green (`SetupProgress` in LKUpKit):

| # | Step | Done when | How |
|---|---|---|---|
| 1 | Server | the server answers on the port | data folder + port → install, register, start, pair (the old welcome flow) |
| 2 | Certificate | `security verify-cert` accepts `ca.crt` | "Trust in this Mac's browsers" (the one password prompt); can be skipped |
| 3 | Administrator | the admin has an email and a password | `PATCH /api/admin/people/:id` + `POST …/password` (contracts §16, §18) |
| 4 | Plant | the org is no longer called "LineKeeper Up" | `PATCH /api/admin/plant` (org name, site name, optional time zone) |
| 5 | People | a manager and a technician exist | `POST /api/admin/people` with an email |
| 6 | Phone | a technician has a live phone node | the invite QR (`lkup://connect?…&invite=`), polled through `GET /api/admin/people` |
| 7 | First task | the work order is `done` or `closed` | `POST /api/admin/work-orders` for the technician, polled through `GET /api/admin/work-orders` |
| 8 | Backup & finish | a snapshot exists and `org.setup_completed_at` is set | Backup now; Finish writes the stamp through `PATCH /api/admin/plant` |

The menu shows "Set up your plant · N of 8" with the next step until step 8 is done; "Run the setup
again" clears the stamp. The first task's id is kept in the preferences (`setupTaskId`) so the step
follows that work order; without it, the oldest work order titled "Check in from your phone" counts.

**Open web app** (plan 5.5) is how the administrator gets into the browser without typing anything:
the app issues a ten-minute invite for its own admin (`POST /api/admin/invites { expires_in_s: 600
}`), builds `https://<LAN IP>:<port>/sign-in?code=XXXX-XXXX` (`WebSignIn.url` in LKUpKit) and opens
it in the default browser. The web page pairs the browser by itself and lands on the dashboard.
"Sign in on the web…" is the same
action spelled out. The menu warns above the button while `security verify-cert -c ca.crt -L`
fails — the CA is not trusted on this Mac yet, so Safari would show a certificate warning: press
"Trust in this Mac's browsers" first. Without a paired admin the plain address opens instead. The
autopilot step `web` builds the link without opening a browser and logs it.

Pairing: the app is a node of kind `station`; when it has no session it reads `first-invite.txt`
and pairs by itself. When the server refuses the token (node revoked or forgotten, or a restored
snapshot that predates the pairing) the menu shows an invite field; a revoked or forgotten node gets
a fresh key and id because the server never accepts the old ones again. Every request carries
`X-Lkup-Client: <app version>` for the server's client version gate.

"Trust in this Mac's browsers" runs `security add-trusted-cert -r trustRoot -k
~/Library/Keychains/login.keychain-db <data dir>/ca.crt`; macOS asks for the login password — the
only password prompt in the app. Safari and Chrome then open the web app without a warning; Firefox
keeps its own store (import `ca.crt` there, or use the `/trust` page).

The plant QR is `lkup://connect?url=https://<LAN IP>:<port>&fp=<sha256:…>&id=<instance_id>` (the
format of `apps/mobile/src/connect.ts`). The invite QR is the same with `&invite=<XXXX-XXXX>`; the
phone app ignores the extra parameter today, so the code is printed next to the QR for typing — a
mobile follow-up can read it. "Print poster…" prints the QR sheet through the system print dialog.

## Localization

Strings live in `LineKeeperUp/Resources/Localizable.xcstrings` (English keys, Spanish
translations). `xcodebuild` does not sync the catalog the way the Xcode IDE does, so after adding or
changing a string in code, build once and run `python3 scripts/sync-strings.py`: it reads the
compiler's `*.stringsdata`, adds new keys (state `new`), drops stale ones, keeps translations, and
exits 1 while a Spanish value is missing — fill it in the catalog and rerun. CI runs the same script
and fails on a stale catalog.

Settings → **Language** (Same as macOS / English / Español, added 2026-10-07) is the app's own
`AppleLanguages` preference — the same key System Settings → General → Language & Region →
Applications writes for the app, so either place shows what the other set. macOS picks a bundle's
language once, when the app opens, so the choice is remembered at once and shown after the app is
reopened; "Reopen now" opens a new instance of the app (`NSWorkspace.openApplication`,
`createsNewApplicationInstance`) and quits this one, the server keeps running as a background item.
The web app and the phones have their own language setting (EN | ES in the web's shell).

## Signing and notarization

Without a Developer ID the app is ad-hoc signed: it runs on the build Mac, and on another Mac only
after right-click → Open (Gatekeeper). CI uploads such builds as `LineKeeperUp-<ver>-unsigned.dmg`.

For a distributable image the owner provides (GitHub Actions secrets, `release.yml` job `mac-app`):

| Secret | Content |
|---|---|
| `LKUP_MAC_SIGNING_P12` | Developer ID Application certificate + key, exported as .p12, base64 |
| `LKUP_MAC_SIGNING_PASSWORD` | the .p12 password |
| `LKUP_MAC_NOTARY_KEY` | App Store Connect API key (.p8), base64 |
| `LKUP_MAC_NOTARY_KEY_ID`, `LKUP_MAC_NOTARY_ISSUER_ID` | its Key ID and Issuer ID |

Locally the same material lives outside the repository: the certificate and its key in the login
keychain (`security find-identity -v -p codesigning` lists it), the App Store Connect API key in
`~/.lkup/AuthKey_<KEY ID>.p8` (`.p8`, `.p12`, `.cer`, CSRs and profiles are git-ignored). Then:

```sh
LKUP_MAC_SIGNING_IDENTITY="Developer ID Application: … (VZ69PZ34B9)" \
LKUP_MAC_NOTARY_KEY_PATH=$HOME/.lkup/AuthKey_XXXXXXXXXX.p8 LKUP_MAC_NOTARY_KEY_ID=XXXXXXXXXX \
LKUP_MAC_NOTARY_ISSUER_ID=<issuer uuid> bun run --filter @lkup/mac dmg
```

`build.sh` signs inside out: each server binary with `scripts/server.entitlements` (JIT and
unsigned executable memory for Bun's JavaScriptCore, library validation off), then the app with the
hardened runtime and `LineKeeperUp/LineKeeperUp.entitlements` (no sandbox: the app installs a
LaunchAgent). `dmg.sh` then notarizes the app (as a zip) and staples the ticket into the bundle, so
a plant Mac without internet can still open it, builds the image around the stapled app, signs the
image with the same identity, notarizes and staples it too; a submission that is not "Accepted"
prints Apple's log and fails the build. First exercised on 2026-09-26: Apple accepted the Bun
binaries with these entitlements without a remark; the team's first submission took 50 minutes,
later ones are expected in minutes (the `mac-app` job allows 150). Check a finished image with
`spctl --assess --type open --context context:primary-signature -v <dmg>` and the app with `spctl
--assess --type execute -v <app>`: both must say "Notarized Developer ID".

## The Mac App Store build

The same source builds a second distribution, sandboxed, for the Mac App Store (PLAN rev. 4.4;
submission pack and owner steps: `docs/MAC_APP_STORE_SUBMISSION.md`). `scripts/mas.sh store` makes the
signed installer package, `scripts/mas.sh test` a Developer ID copy of the same flavor for this Mac.

How it differs from the disk-image build (`Distribution`, read from `Info.plist` keys `LKUpDistribution`
and `LKUpAppGroup`, which only `mas.sh` writes; env `LKUP_MAC_DISTRIBUTION` / `LKUP_MAC_APP_GROUP` override):

- **The server is a helper app** (`Contents/Library/Helpers/LKUpServer.app`, the Bun binary as its
  executable): the sandbox starts a bare binary only from a bundle with an `Info.plist`. The background
  item's plist is static (`BundleProgram` = the helper, `EnvironmentVariables` `LKUP_APP_GROUP`), so the
  per-user values travel through `<group container>/server.json` (port, host, demo flag; contracts §111),
  which the app writes before it registers or restarts the item. The server writes its own logs to
  `<group>/logs/` (there is no shell redirect). Apple silicon only: Bun has no universal binary and the
  helper carries the arm64 one; Intel Macs use the dmg.
- **Data lives in the App Group container** `<TEAM>.net.linekeeper.up` (`~/Library/Group Containers/…/lkup`)
  and nowhere else; the Settings folder chooser is gone. An older disk-image install is imported through
  an open panel (Settings → Import an older install…): the folder is copied in, what was there is set aside
  as `lkup.before-import-<time>`. Inside the sandbox the server's `os.userInfo().homedir` is its own container
  (`~/Library/Containers/<id>/Data`); the real home, which the group container hangs under, is what comes
  before that (`realHome`, in the server and in `Distribution`). A shell cannot list another app's group
  container ("Operation not permitted"): read the logs through the app (autopilot `logs`).
- **Its own ICU.** `mas.sh` runs `scripts/own-icu.sh` on the helper: the server gets `Contents/Frameworks/liblkup-icu.dylib`
  (built from Homebrew's `icu4c@78` static libraries, or `LKUP_ICU_LIB`) and its ICU imports are renamed (`ubrk_open` →
  `Lbrk_open`), so the binary imports nothing from the system's `libicucore`: App Review counts those functions as
  non-public APIs (guideline 2.5.1, the rejection of 1.0 (3); contracts §191). `MAS_SYSTEM_ICU=1` builds without it.
- **Registration.** `Preferences.registeredBuild` remembers which build registered the item; another build
  (a store update, or the store copy replacing a dmg copy) unregisters and registers it again so launchd
  reads this bundle's plist. A refused `launchctl kickstart` also falls back to unregister + register.
  There is no migration from the 0.6 LaunchAgent and no Updates tab or menu item (the App Store updates).
- **Trust.** The app cannot run `security add-trusted-cert`. "Trust certificate" saves the server's
  configuration profile (`/api/trust/lkup-ca.mobileconfig`, §51) where the person chooses and opens it; System
  Settings → Privacy & Security → Profiles installs it. Whether Safari trusts the server is answered in the
  app with `SecTrust` on the leaf (`TrustCheck`) every round until it is.
- **Identity.** The Keychain item's service is the bundle identifier (a test build never touches an
  installed app's item); the store build uses the data protection keychain and falls back to the legacy one
  when its keychain access group is missing (a copy signed without the profile).
- **Consent.** Step 1 says in so many words that the button adds the app to Login Items (review guideline
  2.4.5); the demo plant checkbox there writes `demo` into `server.json` for the first start only.
- **The client version** header must be SemVer: the store's `1.0` goes out as `1.0.0` (`ServerClient.semVer`).

`mas.sh test` signs with Developer ID and the identifiers `net.linekeeper.up.mac.test` (helper
`….test.server`) and the group `<TEAM>.net.linekeeper.up.test`, so its launchd labels, Keychain service,
preferences and data never meet an installed app's. Run it headless with the autopilot (it needs
`LKUP_MAC_IDENTITY_STORE=file`, because a Developer ID copy has no keychain access group):

```sh
scripts/mas.sh test            # needs apps/server/dist/lkup-server-bun-darwin-arm64 of this VERSION with §111
LKUP_MAC_IDENTITY_STORE=file LKUP_MAC_AUTOPILOT="port:8499,install,wait:5,status,logs,people,web" \
  dist/mas-test/LineKeeperUp.app/Contents/MacOS/LineKeeperUp
# more steps: trustprofile, backupfolder:<path inside the group container>, stopbackup, import-selftest, identity
LKUP_MAC_IDENTITY_STORE=file LKUP_MAC_AUTOPILOT="stopbackup,stop" dist/mas-test/…/LineKeeperUp   # clean up
```

A store-signed build cannot be run here: it carries the real labels and would take over an installed app's
background item. Apple's server-side check (`altool --validate-app`, then processing of an upload) is what
verifies the signature, profiles and entitlements; the Bun binary passed it on 2026-10-03 (build 1.0 (1),
processing VALID).

## Uninstall

Quit the app with "Stop server and quit" (that unregisters the background item), move the app to
the Trash, then:

```sh
rm -rf ~/Library/Application\ Support/lkup/bin        # only on a Mac that ran 0.6 or older; the data dir itself holds the plant's data — keep or move it
security delete-generic-password -s net.linekeeper.up.mac -a station-node
defaults delete net.linekeeper.up.mac
```
