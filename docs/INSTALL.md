# Installing LineKeeper Up

This is the shape the installation guide will have once the pilot core
(plan phase 2a) is built. Most sections below are skeletons: they name what
the section will cover and point at the plan section that defines the
behaviour, without inventing details that have not been decided yet.
Sections marked **(to be written in phase 2a)** have no confirmed behaviour
to document.

The product is LineKeeper Up; the server binary and the CLI are called `lkup`.

## Requirements

(to be written in phase 2a)

Expected shape: a supported OS (Windows, Linux, macOS, or a container
host), no separately installed database (SQLite is embedded), enough disk
for the data directory and backups, and network reachability from phones on
the same LAN. Minimum OS versions and hardware are not decided yet.

**The same server on every OS.** The server inside each installer is one program built from the same code
for each OS, and it does the same everywhere: the same web app, the same phone protocol, the same backups
and restore, so you may run it on whichever system suits the plant. What differs is what wraps it:
Windows runs it as a service set up by the installer, macOS as the menu-bar app, Linux as the systemd
service of the `lkup-server` package. What you notice: where the data folder is (below, per OS); how the
plant's certificate authority gets trusted (the Windows installer, the Mac app and the Linux package do it
for you, Firefox on Windows and macOS needs its own setting, see "Browsers and the `/trust` page"); and
where a backup copy may go. A Windows service runs as Local System, which has no mapped network drive
letters: use a local drive or a `\\server\share` path (a second drive and a network share have not been
tried yet); on Linux the service user `lkup` must be able to write the folder. The server is tested on
Bun, the runtime it ships with, on Windows, and the Mac gate gets the same check; on Linux the packages
are install-tested in containers (Ubuntu 22.04 and 24.04) and checked on a Debian 12 PC (contracts §197).

## Windows

One installer, `lkup-setup-<version>.exe`, sets up the server as a Windows service on the PC that
will be the plant's LineKeeper Up server (plan 5.3). It takes a few minutes and no command line.

**You need:** Windows 10 or 11 (64-bit), or Windows Server 2016 or later; an account with
administrator rights on that PC; the PC stays on while people use LineKeeper Up. (Arm64 Windows 11
runs the x64 server through its emulation; that combination has not been tested yet.)

**Processor and WebView2 (after 0.22.0).** The server runs on any 64-bit processor. Installers up to
0.22.0 need one with AVX2 (roughly Intel from 2013 and AMD from 2015; many older PCs that stayed on
Windows 10 have none): there the service never starts and Setup ends with *"the server did not answer
within 90 seconds"*. The Assistant's window needs **Microsoft Edge WebView2 Runtime**, which is part of
Windows 11 and usually, not always, present on Windows 10: when it is missing, Setup downloads and
installs it (this needs the internet). If that fails, LineKeeper Up is installed all the same, the Finish
page opens it in the browser and says how to get the Assistant later. Neither case has been run on such
a PC yet.

1. **Run the installer.** Since 0.22.0 it is code-signed by **LineKeeper LLC**. Windows SmartScreen
   may still say *"Windows protected your PC"* for a while, because the signature is new to it: click
   **More info**, check that the publisher reads LineKeeper LLC, then **Run anyway**. (Installers
   before 0.22.0 are not signed and show an unknown publisher.) Answer **Yes** when Windows asks
   whether the app may make changes to your device.
2. **Click Install.** The one page before it says what the installer does:
   - copies LineKeeper Up to `C:\Program Files\LineKeeper Up`, together with the **LineKeeper Up
     Assistant**, a small tray application that shows whether the server is running and walks you
     through the first setup;
   - registers the Windows service **LineKeeper Up** (service name `lkup`), which starts with
     Windows and waits for the network address before it issues its certificate, and is restarted
     by Windows if it stops unexpectedly (after 5 seconds, then after 30);
   - allows incoming connections on **TCP port 8420** in Windows Firewall (rule "LineKeeper Up",
     all network profiles), so phones and other computers on the plant network can connect;
   - creates the data folder `C:\ProgramData\LineKeeper Up`, readable only by administrators
     and the service itself (it holds the database and the server's keys);
   - starts the server, waits for its local certificate authority and adds it to this PC's
     **Trusted Root Certification Authorities** (`certutil -addstore Root`), so browsers on this PC
     open LineKeeper Up without a certificate warning.
3. **Finish.** The last page shows your **first administrator invite code** (`XXXX-XXXX`). Leave
   **Open the LineKeeper Up Assistant** checked and click **Finish**: the Assistant starts as you,
   signs in with that code by itself and opens its **Setup** tab — your email and password, the
   plant's name, a manager and a technician, the technician's phone, a first task and a backup (see
   [First run](#first-run)). The code is also kept in
   `C:\ProgramData\LineKeeper Up\first-invite.txt` until it is used.
4. **Later**, open the **LineKeeper Up Assistant** from the Start menu (or click its lamp in the
   tray), or **LineKeeper Up** (the web app, `https://127.0.0.1:8420/`) and sign in with the email
   and password you set in the Assistant or under Settings → Security. The Assistant starts with
   Windows after its first run (**Status** tab → *Start with Windows*); its lamp in the tray is
   green while the server answers.

**Browsers on the server PC.** Edge and Chrome use the Windows certificate store, so they trust the
server as soon as the installer has finished. Firefox keeps its own store; recent versions also read
the Windows store by default, but if Firefox still shows a warning, open `about:config` and set
`security.enterprise_roots.enabled` to `true`, or import the certificate from the server's `/trust`
page. Use `127.0.0.1` (or the PC's name or LAN
address) in the address bar, not `localhost`: the server's certificate names this PC's name, its
`.local` form (`OFFICE-PC.local`, the name Windows announces on the plant network), its LAN addresses
and `127.0.0.1` — the addresses phones and other computers use — and not `localhost`. Whether another
computer or phone can open the `.local` name depends on that device resolving such names; the LAN
address always works.

**Other computers and phones** connect to `https://<this PC's LAN address>:8420/`; Settings →
Server in the web app lists the addresses. Browsers on other computers install the certificate from
the `/trust` page once; phones scan the plant QR code (Settings → Server) and need no certificate installation. `https://<address>:8420/health` is a plain status page
for IT and monitoring (no sign-in, no plant data). A tailnet name or another DNS name the PC should
answer on goes under Settings → Server → Extra names and addresses, or into the service's
environment as `LKUP_EXTRA_SANS` (see [Browsers and the `/trust` page](#browsers-and-the-trust-page)
and `docs/REMOTE_ACCESS.md`).

**Where things are**

| What | Where |
|---|---|
| Program | `C:\Program Files\LineKeeper Up`: `lkup.exe` (the server), `lkup-service.exe` and `lkup-service.xml` (the [WinSW](https://github.com/winsw/winsw) service wrapper and its settings), `LineKeeper Up Assistant.exe` (the tray application) |
| The Assistant's own files | `%LOCALAPPDATA%\LineKeeper Up` of each person who runs it: the pinned certificate (`trust.json`), the pairing of this PC (`station-node.bin`, encrypted for that Windows account), `settings.json` (the server's port, "start with Windows") |
| Data | `C:\ProgramData\LineKeeper Up`: `lkup.db`, keys and certificates, attachments, `backups\`, `first-invite.txt` (layout in `apps/server/README.md`) |
| Server logs | `C:\ProgramData\LineKeeper Up\logs`: `lkup-service.out.log` (the server's own log), `lkup-service.err.log`, `lkup-service.wrapper.log` (service start/stop); rolled over at 10 MB, 8 files kept. Open them as an administrator. |
| Setup logs | `%TEMP%\Setup Log <date> #<n>.txt` of the user who ran the installer |

To stop, start or restart the server use **Services** (`services.msc`) → **LineKeeper Up**, or
`sc stop lkup` / `sc start lkup` in an administrator command prompt.

**Updating.** Run the newer `lkup-setup-<version>.exe`. It closes a running Assistant, stops the
service, replaces the program, registers the service again and starts it; the data folder, the certificate authority and the
trust in it stay as they are, and phones keep working. (Updating from the web app is planned, plan
5.3.)

**Uninstalling.** Settings → Apps → Installed apps → **LineKeeper Up** → Uninstall (or Control
Panel → Programs and Features). It closes a running Assistant, stops and removes the service, the
firewall rule, the server's certificate authority from this PC's trusted roots, the program and the
Start menu entries. What the Assistant keeps for each person who used it stays:
`%LOCALAPPDATA%\LineKeeper Up` (delete the folder if you wish) and its *Start with Windows* entry
(Settings → Apps → Startup; Windows skips it once the program is gone). The data
folder `C:\ProgramData\LineKeeper Up` is **kept**: installing LineKeeper Up again uses it, so it is
the same server with the same data and phones reconnect. To remove everything, delete that folder
yourself after the uninstall (back it up first if you might need the data). If you then install
again with a fresh data folder, the Assistant (it trusts only the server it was set up with) turns
red; click **Forget this server…** in it to trust the new one and connect again with an invite code
(the installer's Finish page does this by itself when it starts the Assistant with the new invite).

**For IT: silent install.**
`lkup-setup-<version>.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /LOG="C:\path\setup.log"`
installs without any window (and starts neither the Assistant nor the browser); the first invite is
in `first-invite.txt`. Exit code `0` means the server is running and answering; `10` means it was
installed but did not answer within 90 seconds (see the server logs); other codes are Inno Setup's
own. Silent uninstall: `"C:\Program Files\LineKeeper Up\unins000.exe" /VERYSILENT
/SUPPRESSMSGBOXES /NORESTART`. The port is fixed at 8420; if another program already uses it, the
service keeps restarting and `lkup-service.out.log` says why.

## Linux

Two packages for Debian and Ubuntu, and a tarball for every other distribution (contracts §197):

| File | What it is |
|---|---|
| `lkup-server_<version>_amd64.deb` (`_arm64.deb`) | the server as the systemd service **lkup**; the same program as on Windows and macOS |
| `lkup-assistant_<version>_amd64.deb` | the **LineKeeper Up Assistant**, the tray application with the eight-step setup (optional; it needs a desktop) |
| `lkup-linux-x64.tar.gz` (`-arm64`) | the server binary, `install.sh` and the unit, for a distribution without `apt` |

**You need:** a 64-bit PC or server (x86_64 or arm64) with systemd — Ubuntu 22.04 or newer, Debian 12
or newer are what the packages are built for; an account that can `sudo`; the PC stays on while
people use LineKeeper Up. The server needs no desktop. Any 64-bit x86 processor will do: the
server does not need AVX2 (checked in an emulator, not on such a PC yet). (Install, update, uninstall and reinstall have been run on Debian 12,
Ubuntu 22.04 and Ubuntu 24.04, x86_64; the arm64 packages are built but have not been run on an arm64
computer yet.)

The files for x86_64, with their checksums, are on [lnkeep.tech/up](https://lnkeep.tech/up#download). To build
them yourself, or the arm64 ones, the `README.md` of [LnKeep/lk-up](https://github.com/LnKeep/lk-up#linux-packages)
has the commands.

1. **Install.** In the folder with the files:
   ```sh
   sudo apt install ./lkup-server_<version>_amd64.deb ./lkup-assistant_<version>_amd64.deb
   ```
   (the server alone: only the first file; a tarball: `tar xzf lkup-linux-x64.tar.gz && cd lkup-linux-x64
   && sudo ./install.sh --from ./lkup`). The install:
   - puts the program in `/opt/lkup/lkup` and creates the system user `lkup` and the data folder
     `/var/lib/lkup`, readable by that user and by root only (it holds the database and the
     server's keys);
   - registers and starts the systemd service **lkup**, which starts with the PC and is restarted
     by systemd 5 seconds after a failure; its log is the journal;
   - waits for the server, then adds its local certificate authority to this PC's **system trust
     store** (`/usr/local/share/ca-certificates`, `update-ca-certificates`), to **Firefox's policy**
     (`/etc/firefox/policies/policies.json`) and, when `libnss3-tools` is installed, to the NSS
     database of the person who ran `sudo` (what Chrome, Chromium, Brave and Edge read);
   - opens **TCP port 8420** in `ufw` when it is active (`firewalld` likewise), so phones and other
     computers on the plant network can connect; with no active firewall nothing is opened;
   - prints the **first administrator invite code** (`XXXX-XXXX`) once at the end. It is also in
     `/var/lib/lkup/first-invite.txt` (root only) until it is used.
2. **Set up the plant**, one of:
   - **LineKeeper Up Assistant** from the application menu: its lamp sits in the tray (GNOME needs
     the AppIndicator extension, which Ubuntu ships); press **Read the first invite** (the system
     asks for your password once), then follow the **Setup** tab — your email and password, the
     plant's name, a manager and a technician, the technician's phone, a first task and a backup
     (see [First run](#first-run)).
   - `sudo lkup setup` in a terminal: the same eight steps as prompts, with the technician's QR
     drawn in the terminal; for a server without a desktop. `sudo lkup setup --check` only reports
     the eight states.
   - the web app: `https://127.0.0.1:8420/sign-in`, choose **Invite code** and type the invite.
3. **Later**, the Assistant starts at sign-in after its first run (Settings → *Start the
   assistant when I sign in*); its lamp is green while the server answers. The web app is
   `https://127.0.0.1:8420/` on this PC and `https://<this PC>.local:8420/` or the LAN address from
   other computers and phones.

**Browsers on the server PC.** `curl`, Python and the Assistant trust the server at once (the system
store); Firefox reads the policy file at its next start; Chrome and Chromium read their own database:
the install filled it for the person who ran `sudo` when `libnss3-tools` was installed, anyone else
runs `lkup trust install --user` once (or imports the certificate from the server's `/trust` page).
Use `127.0.0.1`, the PC's name or its LAN address in the address bar, not `localhost` (not in the
certificate, decision 2026-09-26). `<hostname>.local` is in the certificate; whether phones resolve
it depends on `avahi-daemon` running on this PC (installed on desktops, `apt install avahi-daemon`
on a server) — the LAN address always works.

**Where things are**

| What | Where |
|---|---|
| Program | `/opt/lkup/lkup` (the server and the `lkup` command line), `/opt/lkup/install-lib.sh`; the command `lkup` is `/usr/bin/lkup` (the package) or `/usr/local/bin/lkup` (`install.sh`), a link to it |
| Service | `/usr/lib/systemd/system/lkup.service` (the package) or `/etc/systemd/system/lkup.service` (`install.sh`); settings in a drop-in: `sudo systemctl edit lkup` |
| Data | `/var/lib/lkup`: `lkup.db`, keys and certificates, attachments, `backups/`, `first-invite.txt` |
| Server log | the journal: `sudo journalctl -u lkup -f` |
| The Assistant's own files | `~/.config/linekeeper-up` of each person who runs it: the pinned certificate (`trust.json`), the pairing of this PC (`station-node.json`, mode 0600), `settings.json`; `~/.config/autostart/` holds its start-at-sign-in entry |
| `lkup setup`'s files | `~/.config/linekeeper-up/station-node.json` of the account that ran it (root's under `/root` with `sudo`) |

To stop, start or restart the server: `sudo systemctl stop lkup`, `start`, `restart`; `systemctl status
lkup` says whether it runs. Another port, an extra name for the certificate (a tailnet or DNS name)
or a copy folder go in a drop-in:
```
sudo systemctl edit lkup
    [Service]
    Environment=LKUP_PORT=8443
    Environment=LKUP_EXTRA_SANS=plant.example.com
sudo systemctl restart lkup
```
(open the new port in the firewall; a port under 1024 also needs `AmbientCapabilities=CAP_NET_BIND_SERVICE`
there). The unit keeps `/usr`, `/boot` and `/etc` read-only for the server (`ProtectSystem=full`): a
backup copy folder (Settings → Server → Backup copies) goes under `/mnt`, `/media`, `/srv` or
`/home`, on a disk or share the user `lkup` can write.

**Updating.** `sudo apt install ./lkup-server_<newer>_amd64.deb` (and the Assistant's deb), or
`sudo ./install.sh --from ./lkup` from the newer tarball: the service is stopped (the database closes
cleanly), the program replaced and the service started; the data folder, the certificate authority
and the trust in it stay, and phones keep working.

**Uninstalling.** `sudo apt remove lkup-server lkup-assistant` (or `sudo ./install.sh --uninstall`):
the service, the program, the trust anchor, the Firefox policy entry and the firewall rule go; the
data folder `/var/lib/lkup` and the user `lkup` are **kept** — installing again uses them, so it is
the same server with the same data and phones reconnect. `apt purge` keeps the data too; to remove
everything, after the uninstall: `sudo rm -rf /var/lib/lkup && sudo userdel lkup` (back it up first
if you might need the data). Each person's own files (`~/.config/linekeeper-up`, Chrome's database
entry: `lkup trust uninstall --user` while the program is still installed) stay as well.

**For IT: silent install.** `sudo DEBIAN_FRONTEND=noninteractive apt install -y ./lkup-server_<version>_amd64.deb`
runs without questions; the invite is in `first-invite.txt` and `sudo lkup setup --check` reports the
eight states (exit 0 when every step is done). `install.sh` exits `0` when the server answered within
60 seconds and `10` when it was installed but did not answer (see the journal).

## macOS

Install the **LineKeeper Up** menu-bar app (`apps/mac`, plan 5.3); no terminal is needed at any
point.

1. Open the `.dmg` and drag **LineKeeper Up** to Applications. Until the build is signed with a
   Developer ID, right-click the app and choose *Open* the first time (Gatekeeper).
2. Open it. A welcome window shows the data folder (default
   `~/Library/Application Support/lkup`; *Choose…* to use another) and the port (8420). Press
   **Install and start**. The app copies the server binary into place, registers a background
   service for your user (`~/Library/LaunchAgents/net.linekeeper.up.server.plist`, started at login
   and restarted if it stops), starts the server, waits for its certificates, and connects itself as
   the admin station with the first invite the server created. No administrator password is asked.
3. The lamp in the menu bar turns green. The menu shows the server's addresses (`https://<LAN
   IP>:8420`, click to copy), the CA fingerprint, the journal status, "Signed in as Admin", and the
   buttons: **Open web app**, **Show plant QR** (with *Print poster…*), **Sign in on the web…**,
   **People & invites**, **Backup now**, **Start / Stop server**, **Trust in this Mac's browsers**,
   **Check for updates**, **Settings…**, **Logs**.
4. The window's **Setup** tab is the first-run setup — eight steps, each green once the server
   confirms it: the server, the certificate (**Trust in this Mac's browsers**; macOS asks for your
   login password once), your administrator account (name, email, **password**), the plant
   (organization and site), people with their roles and invite codes, a phone (the invite QR), a
   first task done from that phone, a backup and **Finish**. The web app has no wizard of its own:
   **Open web app** opens the browser already signed in — the app hands it a one-time link — on
   the dashboard, whose **First steps** point back to this tab until Finish. From then on you can
   sign in to `https://<LAN IP>:8420/sign-in` from any computer on the plant network with the
   email and password; Settings → Server, People, Security and Organization are the
   administration.
5. Phones: **Show plant QR** (or the Setup tab's Phone step) → scan it with the LineKeeper Up app →
   *Trust* → sign in with an invite code from Settings → People in the web app, or from **People &
   invites** in the menu. Details in `docs/PHONE_TEST.md`, section 0.
6. Browsers on other computers use the `/trust` page (Settings → Server links to it) before they
   sign in with the password; iPhones and iPads install the Apple profile from the same page.
   `https://<LAN IP>:8420/health` is the status page for IT (no sign-in).

If the port is taken, the menu says by what (another program, or another LineKeeper Up server with
its instance id) and offers *Change port…*. **Quit** leaves the server running in the background;
**Stop server and quit** stops it too. After a restart or a new login the server comes up by itself.

Updating: open the new `.dmg`, replace the app in Applications, open it — it swaps the server
binary and restarts the service. Backups: **Backup now** writes a snapshot to
`<data folder>/backups/snapshots/` and offers *Show in Finder*; the journal export runs continuously
(the "exported up to #N, T s ago" line). Logs: `~/Library/Logs/lkup/`. Uninstall: see
`apps/mac/README.md`.

## Docker

The tag pipeline builds the image `lkup:<tag>` for `linux/amd64` and `linux/arm64` from
`installers/Dockerfile` and keeps it as a workflow artifact; it is not pushed to a registry (see
`docs/RELEASE.md`). On a host with Docker, load it and run the server with its data on a volume:

```sh
docker run -d --name lkup --restart unless-stopped \
  -p 8420:8420 \
  -v lkup-data:/data \
  -e LKUP_EXTRA_SANS=192.168.1.20 \
  lkup:v<version>
docker logs lkup | grep "first admin invite"
```

`/data` is the data directory (`LKUP_DATA_DIR`); the container runs as the user `lkup` inside. The
certificate the server issues names the container's own addresses, so `LKUP_EXTRA_SANS` must carry
the **host's** LAN address or name (comma-separated when several; contracts §51), or phones and
browsers see a name mismatch. The first invite is in the log and in `first-invite.txt` on the volume
(`docker exec lkup cat /data/first-invite.txt`). Trust on the host's browsers: the `/trust` page
of the running server, or `docker cp lkup:/data/ca.crt .` and the OS's own steps. Backups: the
nightly snapshots live on the volume under `/data/backups`; a copy folder (Settings → Server) must be
a second mounted volume. Updating: stop and remove the container, run the newer image with the same
volume. Not checked yet on a real Docker host (the image is only built in CI).

## Portable mode

(to be written in phase 2a)

Will cover: running the compiled binary directly with no installer and no
service registration ("double-click to run"), for evaluation or for hosts
where installing a service is not wanted. See plan 5.3.

## First run

On first start the server creates, inside its data directory, an instance key, a local
certificate authority and a leaf TLS certificate signed by it (SAN: hostname, LAN IPs,
`<instance_id>.local`; reissued when the addresses change), seeds the organization, one site and
the person "Admin", and prints a one-time **first admin invite** (also in `first-invite.txt`).
On macOS the app uses that invite itself; on Windows the installer's Finish page shows it and
starts the LineKeeper Up Assistant with it (an installer without the Assistant opens the browser
with it instead); elsewhere open `https://<address>:8420/sign-in`, choose **Invite
code** and type it.

There is no setup wizard in the web app (an old `/setup` address goes to the dashboard). On macOS
the app's **Setup** tab is the first-run setup, in eight steps (see [macOS](#macos)); on Windows the
LineKeeper Up Assistant has the same eight steps in its **Setup** tab: the server (the Windows
service **lkup**, with *Start the service* when it is stopped), the certificate (whether this PC's
browsers trust it, with *Trust in this PC's browsers* if not; Windows asks for permission once),
your email and password, the plant, a manager and a technician, the technician's phone (a QR
code), a first task and a backup. Its **Overview** tab shows the server's addresses, CA fingerprint
and backups; its **Settings** tab holds *Start the assistant when I sign in to Windows* and the
server's port it asks (to change only if the service does not listen on 8420). On every other platform the administrator, signed in with the first invite, finishes the
setup in the web app itself: **Settings → Security** (your email and **password** — until then only the
invite gets you in), **Settings → Organization** (the plant's name, its sites, the numbering
formats), **Settings → People** (people, roles, invite codes), **Settings → Devices** (phones
asking for access) and **Settings → Server** (the plant QR for phones, backups, the trust page for
other computers). The dashboard's **First steps** show which of these are still missing. After
it, the administrator signs in with the email and password from any browser on the plant network;
technicians and managers can be given a password on their person card (Settings → People),
operators use invites (and PINs on stations, phase 3).

## Demo plant

To show LineKeeper Up without typing a plant in first, fill a **new, empty** server with the demo
plant "Riverside Foods (demo)": about 150 assets around a rotary cup filler-sealer, nine people
(an administrator, a manager, three technicians, four operators — some of them read Spanish), eight
PM schedules with checklists, 90 days of requests, work orders and downtime, and a PDF manual and a
lubrication procedure pinned to the machine. It is written through the server's own signed
operations, so it syncs to phones, shows up in exports and is backed up like real data.

- With the server stopped: `lkup demo --data-dir <dir>` (a new directory is created as on a first
  run), then start the server on that directory (`LKUP_DATA_DIR=<dir> lkup serve`).
- Or start a server on a new data directory with `LKUP_DEMO=1`: it fills the plant right after
  the first run, before it accepts connections.

Either way the log prints a one-time invite code for every demo person (valid 30 days, no
passwords): open `https://<address>:<port>/sign-in`, choose **Invite code** and enter one — the
administrator's to see everything, an operator's to see the plant as the floor does. A plant that
already holds records of its own is refused, and running it again on the demo plant does nothing.
Use a separate data directory (and port) for the demo; never the plant's real one.

## Connecting phones

(to be written in phase 2a)

Will cover the permanent plant QR code (printed once, posted at the plant):
it encodes the server's address(es) and its certificate fingerprint, and by
itself grants no access — only trust and a place to connect to. A phone
that scans it either uses an **invitation** (a link or code from an admin
that already carries a role) or sends a **connection request** that shows
up as a **pending device** for an admin to approve and assign a role to.
See plan 5.8 for the two paths and plan 4.3 criterion 2b for the target
timing (under 60 seconds).

## Browsers and the `/trust` page

The server signs its own certificate with a local certificate authority (CA) it created on its
first start. Phones running the LineKeeper Up app pin the CA's fingerprint from the plant QR and
need nothing else. Browsers — on other computers, on a phone's Safari or Chrome, on a tablet — show
a warning until the CA is installed once on that device.

**`https://<address>:8420/trust`** (Settings → Server links to it) shows the **fingerprint** to
compare with the plant QR poster or Settings → Server, three downloads and the steps per device:

| Download | For |
|---|---|
| `lkup-ca.crt` (`/api/trust/ca.crt`) | Windows (double-click → Trusted Root Certification Authorities), Android (Install a certificate → CA certificate), macOS Keychain Access |
| `lkup-ca.mobileconfig` (`/api/trust/lkup-ca.mobileconfig`) | iPhone and iPad: open the page in Safari, download, Settings → Profile Downloaded → Install, then **Settings → General → About → Certificate Trust Settings** → enable full trust; also a Mac (System Settings → Privacy & Security → Profiles) |
| `lkup-ca.pem` (`/api/trust/ca.pem`) | Firefox (Settings → Privacy & Security → Certificates → Authorities → Import, or `security.enterprise_roots.enabled` in `about:config` on Windows and macOS), Linux (`update-ca-certificates`, `update-ca-trust` or `trust anchor --store`) |

All three carry the same root certificate and no private key. The server PC itself is handled by
the Windows installer (`certutil -addstore Root`) and by the macOS app (**Trust in this Mac's
browsers**); on any PC that has the server's `ca.crt` at hand, `lkup trust install` adds it to the
OS store (`certutil` on Windows, `security add-trusted-cert` through sudo on macOS,
`update-ca-certificates` / `update-ca-trust` / `trust anchor` on Linux) and `lkup trust export --to
<file>` copies it out. The profile is named after the plant, so the person sees which server they
are trusting.

**Addresses.** The certificate names this PC's name, its LAN addresses and `127.0.0.1`; a browser
that opens the server on a name the certificate does not carry warns even after trusting the CA.
Settings → Server → **Extra names and addresses** adds a tailnet name (Tailscale MagicDNS), a DNS
name the plant gave the PC or the host's address for a container; saving reissues the certificate at
once (the fingerprint does not change, phones keep working). The same list can come from the
service's environment as `LKUP_EXTRA_SANS=name1,ip2,…` (a container's must). Reaching the server from
outside the plant network — Tailscale or the plant's VPN, what not to do — is in
`docs/REMOTE_ACCESS.md`.

**`/health`.** `https://<address>:8420/health` is a plain page for IT and monitoring: product and
version, mode, instance id, CA fingerprint, the addresses the certificate carries and its expiry,
the operation counter, the journal export lag, uptime, the last snapshot, the oldest client
accepted. No sign-in, no plant data, and it works when the web bundle is missing. The same values
are JSON at `/api/health`.

## Backups and restore

The server protects its data in four layers (plan 5.2, 5.3); Settings → Server shows all of them.

| Profile | What it is | Where |
|---|---|---|
| `journal` | Every accepted change, exported continuously; the page shows how far behind it is | `<data dir>/backups/journal/` |
| `snapshot` | A complete copy of the database every night at 02:00 (the site's time), plus **Backup now**; the newest 14 nightly ones are kept | `<data dir>/backups/snapshots/` |
| `full` | Copies of the above, the attachments and the audit log in a folder on **another** disk, a NAS or a USB drive | the folder you choose |
| `keys` | The server's identity and certificate, encrypted with a passphrase you choose | a file you keep away from the server |

The snapshots and the journal live on the server's own disk: they protect against a damaged
database or a wrong restore, not against a dead disk. For that, set up the copies and save the keys.

**Restore** takes only a file that lies in `<data dir>/backups/snapshots` (the list in Settings → Server shows
them). To restore a copy from elsewhere — a USB drive, the backup folder — first put the file into that folder
on the server PC.

A restore brings back the data of the snapshot but keeps what was ended or changed after it: a device that was
revoked or forgotten stays out, signed-out sessions stay signed out, used invites and reset links stay used, and
passwords are the current ones; the administrator who restores stays signed in. (Second-factor settings are kept
in the same way.)

### Windows and Linux

**The nightly snapshot** needs nothing: the server takes it at 02:00 in the timezone of the plant's
(oldest) site, or at its next start when it was off at that time, and skips it when another
snapshot is less than 20 hours old. Settings → Server → Backups shows the last and the next one,
and why the last one failed if it did (it is tried again an hour later).

**The copies.** Settings → Server → Backups → **Backup copies** → **Choose a folder…**, and type
the folder as the server sees it (on Windows the LineKeeper Up Assistant does the same in the last
step of its **Setup** tab and in the Backups section of its **Overview**: **Choose folder…** or type
the path, **Save**, and **Stop automatic copies** to end them):

- Windows: another drive (`E:\LineKeeper backups`) or a network share as a UNC path
  (`\\nas\backups\lkup`). The server runs as a Windows service under the **Local System** account:
  a drive letter mapped in your own account (`Z:`) does not exist for it, and a share must let the
  server PC's computer account write (in a domain `DOMAIN\PCNAME$`; on a NAS without a domain,
  a share that allows guests, or run the service under a user account that can write there).
- Linux: a mounted disk or share (`/mnt/backup`); the service user `lkup` must be able to write.

The server creates and removes a test file there before it accepts the folder, then makes the first
copy at once; after that it copies every hour and right after each nightly snapshot, into
`<folder>/LineKeeper Up Backups/<instance id>/` (the layout of the macOS app's copies:
`snapshots/`, `journal/`, `blobs/`, `audit/audit.db`, `manifest.json`, `README.txt`). Only what is
new is copied; every file is written under a temporary name and renamed, so an interrupted copy
never looks complete. The page shows the last copy and, when one fails, why ("is the disk
connected?"). **Remove** stops the copies (nothing in the folder is deleted).

From an administrator command prompt (Windows) or with `sudo` (Linux) the same can be run by hand:

```
lkup backup --profile snapshot            # the nightly snapshot, now
lkup backup --profile full --to E:\lkup    # a snapshot if none is fresh, then the copy
```

(`--data-dir` if the data directory is not the installed one; the Windows program is
`C:\Program Files\LineKeeper Up\lkup.exe`, on Linux `/opt/lkup/lkup`.)

**The recovery keys.** Settings → Server → Backups → **Save recovery keys…**: choose a passphrase
(12 characters or more), type it twice, and the browser downloads
`lkup-keys-<instance id>.lkupkeys`. Store it away from the server PC — a USB stick in a drawer, a
password manager — and the passphrase separately; neither is in the copies, and without the
passphrase nobody can open the file. Until the keys have been saved once the page shows the amber
line *Recovery keys have never been saved*. On the command line:
`lkup backup --profile keys --to D:\lkup-keys.lkupkeys` (it asks for the passphrase twice; in a
script set `LKUP_KEYS_PASSPHRASE`).

### Restoring on a new PC

1. Install LineKeeper Up on the new PC (Windows installer, `install.sh`), then **stop** the server
   (`sc stop lkup` / `sudo systemctl stop lkup`).
2. Put the old server's keys back: `lkup restore-keys lkup-keys-<id>.lkupkeys --force` (the fresh
   install has keys of its own; `--force` moves them to `keys-replaced-<time>` in the data
   directory instead of deleting them). It refuses while the server runs, and without the right
   passphrase.
3. Copy from the backup folder into the data directory: the newest snapshot (`snapshots/*.db`, with
   its `.json`) into `backups\snapshots`, the folder `journal\<epoch>` into `backups\journal`,
   and `blobs\` into `blobs\`.
4. Start the server. On Windows trust the certificate on this PC again:
   `certutil -addstore Root "C:\ProgramData\LineKeeper Up\ca.crt"` (as administrator).
5. Sign in with the invite of the fresh install, open Settings → Server → Backups and **Restore…**
   the snapshot with **Replay the exported journal** checked. Phones keep trusting the server (same
   certificate) and bring back whatever they still hold.

Without the keys file the restored server is a new instance: every phone has to trust it and
connect again, and everyone who set up two-step sign-in sets their authenticator up again (its
secrets are encrypted with the old server's key) — restore the keys first.

### macOS

The LineKeeper Up app makes the copies (Settings → Backups in the app, see the app's README);
Settings → Server in the browser says so and does not offer the folder field. The nightly snapshot
and **Save recovery keys…** work the same as on Windows and Linux.

## Updates

(to be written in phase 2a)

Will cover: the signed update manifest and channel (mirroring the LineKeeper
device's release scheme), staged rollout, rollback, and an offline update
bundle for plants with no internet access on the server. See plan 5.3.

## Uninstall

Windows: see **Uninstalling** under [Windows](#windows); Linux: **Uninstalling** under
[Linux](#linux) — on both the data folder is kept and never deleted by an uninstall. The other
platforms: (to be written in phase 2a)

Will cover: removing the installed service, what is and is not deleted
from the data directory (backups and blobs are expected to be left in
place unless the person explicitly removes them), and how to keep or
discard the data directory on each platform.
