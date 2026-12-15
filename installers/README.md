# installers/

One binary, `lkup` (`lkup.exe` on Windows), running `lkup serve` as its
command line under whatever the OS's service manager is — WinSW on Windows,
systemd on Linux, launchd on macOS — plus a container image for anyone who
would rather run it that way. All four consume the same binary that CI
cross-compiles from `apps/server` (track A) with `bun build --compile`
(`CLAUDE.md`'s "Installers (track F) and CI (track A)" contract), renamed
from `lkup-server-<target>` to `lkup`.

The Windows installer is compiled and install-tested on a real Windows runner in CI
(`.github/workflows/windows-installer.yml`, below). The Docker image is built in CI. The Linux and
macOS scripts are still reviewed by hand only (no root on a disposable Linux/macOS box here, and the
macOS server is installed by the menu-bar app in `apps/mac` instead); see "What's unverified".

## Windows — `installers/windows/`

- `lkup.iss` — Inno Setup 6.4+ script (CI compiles it with the runner's Inno Setup, 6.7.1 today).
  Installs `lkup.exe`, WinSW 2.12.0 (`WinSW.NET461.exe` renamed `lkup-service.exe`, plus its MIT
  licence `winsw-LICENSE.txt`), `lkup-service.xml` and `lkup.ico` into `{autopf}\LineKeeper Up`
  (`C:\Program Files\LineKeeper Up`), and a Start menu entry opening `https://127.0.0.1:8420/`.
  With `/DAssistantExe=<path>` (contracts §129, W5) it also installs the LineKeeper Up Assistant,
  the Tauri tray app of `apps/windows`, as `{app}\LineKeeper Up Assistant.exe`, with a Start menu
  entry "LineKeeper Up Assistant" beside the web link; without the define the installer is the one
  described in this list, unchanged.
  All install steps run in `[Code]` (`CurStepChanged(ssPostInstall)`) with every command and its
  output in the setup log: restrict the data directory to SYSTEM + Administrators (`icacls`),
  `lkup-service.exe install`, the firewall rule "LineKeeper Up" (TCP 8420, inbound, all profiles; deleted first, so
  never duplicated), `lkup-service.exe start`, wait for `ca.crt` and `certutil -f -addstore Root`,
  wait for `/api/health`, read `first-invite.txt`. The Finish page shows the invite and a checked
  box. In an installer with the Assistant it is **Open the LineKeeper Up Assistant** (`postinstall
  nowait skipifsilent runasoriginaluser`: it starts as the person who ran Setup, with
  `--invite <invite>`, or without the parameter when there is no unused invite, and takes the
  place of the browser option); in one without, it is **Open LineKeeper Up in the browser**, which
  opens `https://127.0.0.1:8420/sign-in?code=<invite>` (`https://127.0.0.1:8420/` when there is no
  unused invite). The invite itself is never written to the setup log. An upgrade
  (`PrepareToInstall`) ends a running Assistant (`taskkill /F /IM`: it hides instead of closing),
  stops and unregisters the running service, then registers it again from the new XML. The
  uninstaller ends a running Assistant, stops and removes the service, deletes the firewall rule and
  removes the server's CA (by the thumbprint of `ca.crt`) from `LocalMachine\Root`; the data
  directory is never touched, nor is what the Assistant keeps for each person
  (`%LOCALAPPDATA%\LineKeeper Up`, its HKCU Run entry). `AppId` is a fixed GUID — never change
  it (upgrades find the previous install by it). English and Spanish wizard. Exit code 10 = installed,
  but the server did not answer `/api/health` within 90 s.
- `lkup-service.xml` — WinSW 2.12 config: `lkup.exe serve`, `LKUP_DATA_DIR=%ProgramData%\LineKeeper Up`,
  `LKUP_WAIT_FOR_NETWORK=60` (the server waits up to 60 s for a LAN address before it issues its
  certificate, contracts section 133), automatic start, restart on failure (5 s, then 30 s; reset
  after 1 h), logs rolled by size (10 MB × 8) under `%ProgramData%\LineKeeper Up\logs`, Ctrl+C then
  kill after 20 s on stop.
- `install-smoke.ps1` — the CI install test (below). It installs a service, trusts a root and edits
  the firewall: disposable machines only.
- **Data dir:** `%ProgramData%\LineKeeper Up` (`{commonappdata}\LineKeeper Up`), SYSTEM and
  Administrators only — it holds the key of a CA the PC trusts, so ordinary users must not read it.
- **Build inputs** (placed by the workflow under the ignored `installers/out/windows/`, or pass
  `/DInputDir=`): `lkup.exe` (renamed from the `lkup-server-bun-windows-x64` artifact) and
  `winsw.exe` (downloaded from the WinSW v2.12.0 release and checked against the SHA-256 pinned in
  the workflow); a third, optional one, `assistant.exe`, is the Assistant that the job builds on
  `windows-latest` (`rustup` stable-msvc, `bun install --frozen-lockfile`, `bun run --filter
  @lkup/windows tauri build --no-bundle` → `apps/windows/src-tauri/target/release/lkup-windows.exe`)
  and hands to ISCC by absolute path. `iscc /DAppVersion=<VERSION> /DAssistantExe=<abs path>
  installers/windows/lkup.iss` writes `installers/out/lkup-setup-<VERSION>.exe` (leave the second
  define out for an installer without the Assistant).

### Verified in CI (`windows-installer.yml`, `windows-latest`)

Every tag (called from `release.yml` after the `build` job, with its Windows binary) and every manual
run (`gh workflow run "Windows installer" --ref <branch>`, building the server binary itself; pushes
do not trigger it): build the Assistant, compile, then `install-smoke.ps1 -Assistant`:

1. Silent install (`/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /LOG=…`): exit code 0; service `lkup`
   Running, automatic start (not delayed), `lkup-service.exe` from Program Files, restart on failure;
   `/api/health` reports the expected version; PowerShell and `curl.exe` (Schannel) accept the
   server's certificate **without** `-k` and headless Edge and Chrome load the web app without a
   certificate error (4.3 item 10); `certutil -store Root` lists `LineKeeper Up Local CA
   <instance>` exactly once; `first-invite.txt` holds a code; the setup log has the browser address
   but not the code; one firewall rule for TCP 8420; the data directory and `ca.key`,
   `instance.key`, `lkup.db`, `first-invite.txt` are SYSTEM + Administrators only; the server log
   is in `logs\`; the Start menu entry exists; killing `lkup.exe` brings the server back; the
   Assistant's exe is in the program folder, the Start menu has "LineKeeper Up Assistant.lnk"
   pointing at it, and the setup log says the Finish page runs it with `--invite <first invite>`.
2. Silent upgrade over it: the service was stopped and re-registered; same instance, same CA, the
   data and the unused invite kept, still one firewall rule and one trusted CA.
3. Silent uninstall: service, `lkup.exe`, the Assistant's exe, firewall rule, trusted CA and the
   Start menu entries gone;
   `config.json`, `lkup.db`, keys, certificates, the invite and a marker file kept.
4. Silent reinstall: the kept data is used (same instance), the CA trusted again.
5. The wizard driven with the keyboard on the runner's desktop (Install, then Finish with the box
   checked): screenshots of the Ready page, the Finish page and the Assistant are uploaded. The
   Finish page must start the Assistant with `--invite <code>` (a process with that command line)
   and the Assistant must register itself in HKCU Run with `--tray` (its first run turns autostart
   on). That it also pairs with the invite (`first-invite.txt` disappears) is only reported, as a
   warning: it has not been seen on a runner yet, and the launch and the pairing are the owner's
   check (§129). Without `-Assistant` the box opens the browser, which must sign in with the first
   invite, as before.
6. A silent uninstall while that Assistant still runs: the uninstaller ends it and removes its exe.

Artifacts: `lkup-setup-<version>` (the installer) and `lkup-setup-install-logs` (setup logs, the
server's logs, screenshots, the headless browsers' DOM).

## Linux — `installers/linux/`

- `install.sh` — systemd installer, same shape as
  `lk-on/install.sh` (the LineKeeper device installer): detects
  architecture (`x86_64` → `linux-x64`, `aarch64` → `linux-arm64`), takes the
  binary from `--from <file|dir>` or downloads it (`--from` wins; without it,
  a placeholder release URL — see "What's unverified"), installs it to
  `/opt/lkup/lkup`, creates the system user/group `lkup`, creates
  `/var/lib/lkup` (`0750`, owned by `lkup:lkup`), installs
  `lkup.service`, and runs `systemctl enable --now lkup`. `--uninstall`
  reverses the service/binary install and explicitly leaves the data
  directory and the `lkup` user in place. Passes `bash -n`; shellcheck is
  not installed on this machine and was not installed to check it (per
  instructions) — reviewed by hand for common issues (quoting, `local`,
  `set -euo pipefail`) instead.
- `lkup.service` — the unit template `install.sh` copies in as-is:
  `ExecStart=/opt/lkup/lkup serve`, `Environment=LKUP_DATA_DIR=/var/lib/lkup`,
  `Restart=always`, `AmbientCapabilities=` empty (port 8420 needs no
  privilege), plus a few standard hardening lines
  (`NoNewPrivileges`, `ProtectSystem=strict`, `ReadWritePaths=/var/lib/lkup`).
- **Data dir:** `/var/lib/lkup`.

## macOS — `installers/macos/`

- `install-macos.sh` — same shape as the Linux installer: detects
  architecture (`arm64` → `darwin-arm64`, `x86_64` → `darwin-x64`), takes the
  binary from `--from` or downloads it, installs it to `/usr/local/lkup/lkup`,
  creates `/Library/Application Support/LineKeeper Up` (+ its `logs/` subdirectory),
  installs the LaunchDaemon and runs
  `launchctl bootstrap system /Library/LaunchDaemons/net.linekeeper.up.plist`.
  `--uninstall` runs `launchctl bootout` and removes the daemon/binary,
  leaving the data directory in place.
- `net.linekeeper.up.plist` — `ProgramArguments` is `lkup serve`,
  `EnvironmentVariables.LKUP_DATA_DIR` is the data dir below, `KeepAlive` and
  `RunAtLoad` are both true, stdout/stderr go to `<data dir>/logs/`.
- **Data dir:** `/Library/Application Support/LineKeeper Up`.

## Docker — `installers/Dockerfile`

Multi-stage, **CI-only** (`CLAUDE.md`: no Docker on the developer machine):
stage 1 is `oven/bun:1.3`, maps buildx's `TARGETARCH` (`amd64`/`arm64`) to
Bun's own arch naming, runs `bun install --frozen-lockfile`, then
`bun run build:web` and `bun run build:server -- --target bun-linux-<arch>`,
and copies the resulting binary to a fixed path so stage 2 doesn't need any
arch logic. Stage 2 is `debian:bookworm-slim` with only `ca-certificates`
added, a non-root `lkup` user owning `/data`, `LKUP_DATA_DIR=/data`,
`VOLUME /data`, `EXPOSE 8420`, `ENTRYPOINT ["lkup"]`, `CMD ["serve"]`. The
release workflow builds it (not push) with `docker/build-push-action`,
`file: installers/Dockerfile`, `context: .`,
`platforms: linux/amd64,linux/arm64`, `push: false`.
- **Data dir:** `/data` (a volume).
- **Build context:** the root `.dockerignore` keeps `node_modules`, `.worktrees`, `dist`, data
  directories and secrets out of the context.

## How the release workflow consumes these

On a `vX.Y.Z` tag (`CLAUDE.md`: "The tag pipeline builds binaries and installers and uploads them
as workflow artifacts"), `release.yml` cross-compiles the five binary targets, smoke-tests three,
calls `windows-installer.yml` for `lkup-setup-<version>.exe`, builds the macOS app's `.dmg`
(`apps/mac`) and builds (never pushes) the Docker image for both platforms. Not yet: tarballs of the
Linux/macOS binaries with their installer scripts.

## What's unverified

- **The Assistant in the installer** (`lkup.iss` with `/DAssistantExe`, `install-smoke.ps1
  -Assistant`, the `tauri build` step of the workflow): written on the owner's PC without running the
  workflow. `lkup.iss` compiles with Inno Setup 6.7.3 (ISCC, stand-ins for `lkup.exe` and `winsw.exe`,
  the real release exe of the Assistant), with and without `/DAssistantExe`, no warnings; the
  installer itself was never run. The YAML and the smoke script are checked by eye and by a parser
  only. Open: whether Setup's Restart Manager asks about the running Assistant before
  `PrepareToInstall` ends it, whether the Finish box launches it with `--invite`, and whether it
  pairs on a runner. The `tauri build` of the same exe was run on the owner's PC.
- **Windows installer**: code-signed in CI since 2026-11-13 (Azure Artifact Signing, publisher
  LineKeeper LLC; `windows-installer.yml` signs `lkup.exe`, `lkup-service.exe`, the Assistant and
  the setup exe, and the install smoke asserts all four). Not signed: `unins000.exe`, which Inno
  Setup generates at compile time. SmartScreen may still warn until the new publisher has
  reputation; what it shows on a real Windows 10/11 PC has not been looked at yet. Only Windows Server 2025 (the runner) is
  tested; Windows 10/11 desktop and Arm64 Windows 11 (x64 emulation) are not. Inno Setup 6.5+
  asks commercial users to buy a licence (the licence itself allows commercial use; the compiler
  prints "Non-commercial use only") — an owner decision.
- **`installers/Dockerfile`**: built (never pushed) for linux/amd64 and linux/arm64 by the CI
  workflow on every push and by the tag workflow; the build stage runs on the build platform and
  Bun cross-compiles for the target, with `bun install --ignore-scripts` so better-sqlite3's native
  addon is not compiled inside the image.
- **`install.sh` / `install-macos.sh`**: `bash -n` passes and the `--help`/
  argument-parsing paths were exercised directly; the parts that need root
  (`useradd`, `systemctl`, `launchctl bootstrap`, the actual download) have
  not been run.
- **The release download URLs** (`DEFAULT_DOWNLOAD_BASE` in both shell
  installers) are placeholders — there is no public "dist" release channel
  for LineKeeper Up yet, unlike `lk-on/release_update.py`'s
  `linekeeper-dist`. Both scripts also accept `LKUP_DOWNLOAD_URL` and
  `--from` so they are usable before that channel exists.

## Follow-ups

- Windows: sign `unins000.exe` (Inno Setup's SignTool hook with the Artifact Signing dlib); a port other than 8420 (today fixed in `lkup.iss` and the firewall rule; the server
  itself takes `LKUP_PORT`).
- A signed-manifest update channel for LineKeeper Up itself, following the same
  scheme as `lk-on/release_update.py`/`release_crypto.py` (Ed25519 over
  a `manifest.json`, staged apply, rollback guard) — plan 5.3 calls for this
  ("Авто-обновление = схема LineKeeper"), and it is not built here.
- Real implementations behind `lkup install-service`/`backup`/`restore`/
  `migrate`/`trust`/`pair` (currently contract-only — see
  `tools/cli/README.md`), each landing with the track it depends on
  (`packages/schema` for `migrate`, the server's CA/cert code for `trust`,
  `apps/cloud` pairing for `pair`).
