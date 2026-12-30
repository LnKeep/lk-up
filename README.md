# LineKeeper Up

A free maintenance system (CMMS) for plants: assets, documents, spare parts,
requests, work orders, preventive maintenance and repair history. It runs on
the plant's own PC as a single program, works offline on phones and syncs
later. No per-seat fees, no database to administer, no internet connection
required.

- **Runs on your own PC.** macOS app, Windows installer, Linux packages for Debian
  and Ubuntu, all on the [download page](https://lnkeep.tech/up#download).
  Data stays in one SQLite file on your machine.
- **Works offline on the floor.** iPhone and Android apps keep working without
  a connection and sync when they are back on the plant network.
- **Yours to export.** Everything can be exported at any time.
- **English and Spanish** user interface.

Part of [LineKeeper](https://lnkeep.tech). LineKeeper Up works on its own; an
[LK On](https://lnkeep.tech/on) device (closed source) can send it machine
events, the PLC program and the HMI export of a machine, but it is not
required.

| | |
|---|---|
| Product page | [lnkeep.tech/up](https://lnkeep.tech/up) |
| User documentation | [LineKeeper docs: LK Up](https://github.com/LnKeep/linekeeper-docs/blob/main/docs/lk-up.md) |
| LK On, the device | [lnkeep.tech/on](https://lnkeep.tech/on), docs: [LineKeeper docs: LK On](https://github.com/LnKeep/linekeeper-docs/blob/main/docs/lk-on.md) |
| Release news | [lnkeep.tech/updates](https://lnkeep.tech/updates?utm_source=github&utm_medium=readme&utm_campaign=lk-up): new LK On, LK Up and LK Go releases, at most one email a month |
| Sister project | [LK Go](https://github.com/LnKeep/lk-go), a free phone app that turns a phone into a PLC dashboard and operator panel; shares no code with LK Up |

LineKeeper already has customers, and LK Up keeps being developed. What came out
lately and what comes next: [status and roadmap](https://github.com/LnKeep/linekeeper-docs/blob/main/docs/roadmap.md).

User manual: [lnkeep.tech/up/manual](https://lnkeep.tech/up/manual).
Installation guide for IT: [docs/INSTALL.md](docs/INSTALL.md).

## Repository layout

```
apps/server         Bun + Hono server; HTTPS with a local CA; serves the web app
apps/web            React 19 + Vite web app (the same bundle runs in the phone apps)
apps/mobile         Capacitor 7 shells for iOS and Android
apps/mac            macOS menu-bar app that runs the server (Swift/SwiftUI)
apps/windows        Windows first-run assistant (Tauri)
apps/linux          the same assistant for Linux: tray, setup, people, backups (Tauri)
apps/cloud          push relay: forwards a plant server's notification to APNs/FCM
packages/schema     Drizzle tables, Zod schemas, migrations, permission matrix
packages/sync       operation log, hybrid logical clock, merge, outbox/inbox
packages/db-client  client database: wa-sqlite/OPFS (web), SQLite (native)
packages/ui         shared components and print styles
packages/lk-contract  JSON Schema and types for LineKeeper device events
packages/ai         AI providers, embeddings, retrieval
packages/i18n       EN/ES dictionaries
tools/cli           `lkup` CLI: install-service, backup, restore, migrate, trust, pair
installers/         Windows (Inno Setup + WinSW), Linux (.deb, systemd), macOS (launchd), Docker
docs/               installation guide, user guide, architecture decisions
e2e/                Playwright end-to-end tests
```

## Build from source

Requires Bun 1.3+ and Node 24+ (Node is used by the Capacitor CLI and
Playwright).

```sh
bun install           # install workspace dependencies
bun run check         # lint + typecheck + unit tests
bun run dev:server    # run the server in dev mode
bun run dev:web       # run the web app in dev mode (Vite)
bun run build         # build the web app, then the server
bun run e2e           # Playwright end-to-end tests
```

Packages are scoped `@lkup/*`, the server binary and CLI are `lkup`, and
environment variables start with `LKUP_`.

### Linux packages

The packages are on the [download page](https://lnkeep.tech/up#download). To build them on a
64-bit Debian 12, Ubuntu 22.04 or newer (x86_64), after `bun install`:

```sh
bun run build:web
bun run build:server -- --target bun-linux-x64
installers/linux/build-packages.sh --arch x64    # the server: a .deb and a .tar.gz
apps/linux/scripts/build-deb.sh                  # optional: the tray assistant for a PC with a desktop
sudo apt install ./installers/out/linux/lkup-*_amd64.deb
```

The assistant also needs Rust and a few development packages, listed in
[apps/linux/README.md](apps/linux/README.md#build-and-check). A server without a
desktop is set up in the terminal with `sudo lkup setup`. What the install does, updates
and removal: [docs/INSTALL.md](docs/INSTALL.md#linux).

The packages were installed and updated on Ubuntu 22.04 and 24.04 and run on a
Debian 12 PC. The arm64 packages have not been tried on an arm64 computer.

## Documentation

- [docs/INSTALL.md](docs/INSTALL.md): installation on every OS, paths, silent install.
- [docs/USER_GUIDE.md](docs/USER_GUIDE.md) ([Español](docs/USER_GUIDE.es.md)): the user manual.
- [docs/REMOTE_ACCESS.md](docs/REMOTE_ACCESS.md): reaching the plant server from outside.
- [docs/adr/](docs/adr/): architecture decision records.
- [CHANGELOG.md](CHANGELOG.md): what changed in each release.

Code comments refer to design sections as "contracts §N" or "plan N.N". Those
are internal design notes that are not part of this repository.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). To report a vulnerability, follow
[SECURITY.md](SECURITY.md) and do not open a public issue.

## License

Copyright 2026 LineKeeper LLC. Originally written by Oleksandr Makarov.

Licensed under the [Apache License 2.0](LICENSE). When you redistribute the
code, keep the [NOTICE](NOTICE) file and the copyright notices. "LineKeeper"
and "LineKeeper Up" are trademarks of LineKeeper LLC; a modified version you
distribute must use its own name and icons.
