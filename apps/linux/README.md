# @lkup/linux — LineKeeper Up Assistant for Linux

The tray application beside the `lkup-server` package (contracts §197): a lamp from `GET /api/health`,
a window with the Mac app's and the Windows Assistant's eight setup steps, People, the plant QR,
Settings and Updates. The systemd service `lkup` is the only thing that runs the server; the app
never starts one itself. It is a copy of `apps/windows` (contracts §129) with the five OS seams
replaced — read that app's `src-tauri/src/*.rs` and `src/*.ts` headers for everything the two share;
this file is about what differs.

| Seam | Windows (`apps/windows`) | Linux (here) |
|---|---|---|
| The station node's key and token | DPAPI blob in `%LOCALAPPDATA%\LineKeeper Up` | `~/.config/linekeeper-up/station-node.json`, 0600 in a 0700 folder (`store.rs`) |
| The CA pin, settings | `%LOCALAPPDATA%\LineKeeper Up` | `$XDG_CONFIG_HOME/linekeeper-up` (`pin.rs`, `settings.rs`) |
| Elevation | `ShellExecuteExW` with `runas`, one UAC prompt | `pkexec`, one polkit prompt; exit 126/127 = declined (`elevate.rs`) |
| The service | the SCM, `sc start lkup` | `systemctl show lkup`, `pkexec systemctl start lkup`; "Stop the service" (Settings, and "Stop server…" in the tray, as the Mac's menu) is `pkexec systemctl stop lkup` (`service.rs`) |
| The service's log | — | Settings → Server log: `journalctl -u lkup -n 200 --quiet -o short-iso` as this account, or through `pkexec` when the account may not read the system journal (`service.rs` `log`, `src/ServerLog.tsx`) |
| The window's language | the desktop's | Settings → This app: Same as the desktop / English / Español (`settings.json` → `language`; the Mac's picker) |
| Step 2, "do this PC's programs trust the server" | schannel (`native-tls`) | the native roots (`rustls-tls-native-roots`: `/etc/ssl/certs`) (`client.rs`, `trust.rs`) |
| "Trust in this PC's browsers" | `certutil -addstore Root` on a held copy of the CA | `pkexec /opt/lkup/lkup trust install --data-dir /var/lib/lkup --expect <pin>` (root reads the server's own `ca.crt`; the anchor, the Firefox policy), then `lkup trust install --user --from <anchor>` as the person for Chrome's database |
| The first invite | the installer's Finish page passes `--invite` | "Read the first invite": `pkexec cat /var/lib/lkup/first-invite.txt`, then the pairing (`pair_with_first_invite`) |
| Autostart | HKCU Run, `--tray` | the XDG autostart entry through `tauri-plugin-autostart`, `--tray` |
| Node label | `Windows PC · <computer name>` | `Linux PC · <hostname>` (`/proc/sys/kernel/hostname`) |
| Package | the Inno Setup installer carries the exe | Tauri's `.deb` (`scripts/build-deb.sh`), `Depends: lkup-server`; the file is renamed `lkup-assistant_<version>_<arch>.deb` |
| Languages | EN (ES with §129 W6) | EN + ES (`src/locales`) |
| Updates tab | the versions | the versions and "Open the download page" (`open_releases`: lnkeep.tech/up#download) |

The tray icon needs an AppIndicator host: Ubuntu's GNOME ships the extension, KDE and XFCE have it
built in. On GNOME the left click opens the menu (no click event reaches the app); "Open LineKeeper Up"
shows the window.

## Build and check

```sh
# once: Rust (rustup, stable) and the development packages Tauri needs on Debian/Ubuntu
sudo apt install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf libxdo-dev build-essential pkg-config
bun install --frozen-lockfile

bun run --filter @lkup/linux typecheck
bun x vitest run apps/linux
bun x biome check apps/linux
(cd apps/linux && bun run i18n:extract)                 # lingui; fill the Spanish msgstr, never edit the EN ones by hand
(cd apps/linux/src-tauri && cargo fmt --check && cargo test && cargo clippy --all-targets -- -D warnings)
(cd apps/linux && bun run tauri dev)                     # the window against the service on 127.0.0.1:8420
apps/linux/scripts/build-deb.sh                          # installers/out/linux/lkup-assistant_<version>_<arch>.deb
```

`cargo test` needs the web bundle built once (`bun run --filter @lkup/linux build`): Tauri's
`generate_context!` reads `../dist`. A development build (`tauri dev`, `cargo run`) never writes the
autostart entry (`autostart::locked`).

The Mac gate's `quick` covers `src/` (Biome, typecheck, vitest) and skips `src-tauri` (no cargo on
the Mac); `.github/workflows/linux-installer.yml` runs `cargo test`, clippy and the deb build on
`ubuntu-latest`.
