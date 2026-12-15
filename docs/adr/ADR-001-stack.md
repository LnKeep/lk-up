# ADR-001: Technology stack

## Status

Accepted

## Date

2026-09-24

## Deciders

Owner (product decision recorded in plan revision 4, decision #4, 2026-09-24).

## Context

LineKeeper Up has to run as a single local server on a plant's own
PC — most commonly an ordinary Windows machine sitting in a maintenance
office, sometimes a NAS or a Linux box — with no administered database
server, no Docker, and no dependency the plant would need to install
separately. The same product also has to work as an offline-first mobile
app (iOS and Android) and as a browser PWA on the manager's desktop, all
talking to that one server and, later, to an optional hosted copy in the
cloud. One person is building this alongside another product, so the stack
also has to minimize the number of runtimes, languages and build systems in
play.

That combination — single-binary local server, SQLite-only storage, three
client surfaces sharing one codebase, one person maintaining it — drove
every choice below. See plan sections 2 (decision #4), 5.1 and 5.4 for the
full reasoning; this ADR is the durable record of the decision, kept in
English because it is aimed at contributors, not at the owner alone.

## Decision

Build a single TypeScript monorepo, using **Bun 1.3 workspaces** for
installs and task running (`bun install`, `bun run --filter`).

- **Server:** **Hono** running on **Bun**, compiled with `bun build
  --compile` into standalone binaries for five targets: `linux-x64`,
  `linux-arm64`, `windows-x64`, `darwin-arm64`, `darwin-x64`. No separate
  runtime install on the target machine; the binary is the artifact shipped
  by installers (Windows installer, `install.sh`/systemd, launchd, Docker).
- **Storage:** SQLite everywhere — on the server, in the cloud, and on
  clients. The server uses `bun:sqlite` behind a small driver abstraction
  (see the `SqliteDriver` interface in `CLAUDE.md`), with **better-sqlite3**
  as the fallback driver where `bun:sqlite` is unavailable or unreliable
  (notably: unit tests run on Node, not Bun, so `bun:sqlite` cannot be used
  there at all). **Why not Postgres in v1:** a single exe on a Windows PC
  cannot bundle and administer a Postgres server; SQLite needs no
  administration and backs up as a single file. Using one database engine
  locally and in the cloud means one set of migrations, one sync
  implementation and one test suite instead of two. A single SQLite file
  per organization in the cloud is also trivially isolated ("download a copy"
  is a zip) and has zero database-hosting cost. Postgres is not ruled out
  forever — it becomes a second driver, cloud-only, if and when a single
  cloud machine can no longer hold the write load of hundreds of
  organizations (plan 5.4).
- **Data layer:** **Drizzle** for schema and queries, **Zod** for runtime
  validation of the same shapes (API payloads, sync operation payloads,
  config).
- **Web client:** **React 19** + **Vite**, built as a PWA, with **React
  Router 7** for routing, **TanStack Table** for data grids, **react-hook-form
  + Zod** for forms and validation, and **Zustand** for client state.
- **Mobile client:** **Capacitor 7** for iOS and Android, loading the exact
  same web bundle as the desktop PWA (one UI codebase for three surfaces),
  with native code only where the web platform cannot reach: TOFU
  certificate trust and the QR/barcode scanner.
- **Sync engine:** one engine serves all three legs — phone ↔ plant server
  ↔ cloud. The literal choice of engine (build our own vs. an existing
  library) is deferred to **ADR-002**, decided by a phase 1 spike (plan
  5.1); this ADR only fixes that there is exactly one engine, not one per
  leg.
- **i18n:** **lingui** for English + Spanish, ICU message format.
- **Testing and quality:** **vitest** + **fast-check** for unit and property
  tests (sync convergence, permission matrix, stock arithmetic), **Playwright**
  for end-to-end tests against the compiled binary, **Biome** for linting and
  formatting.

**Explicitly not used:**

- **Tailwind** — not adopted; `packages/ui` ships plain CSS tokens taken from
  the andon-board design kit (`site/site/styles.css`).
- **Electron** — the server has no desktop GUI shell; it is a headless
  binary serving the same web bundle the browser and Capacitor use.
- **Docker on developer machines** — Docker images are built only in CI for
  the Linux deployment target; nothing local depends on Docker being
  installed.
- **Flutter** — this is the stack of the existing LineKeeper mobile app
  (`lk-go/`), a **different product**. LineKeeper Up does not reuse it; Capacitor
  was chosen instead so the LineKeeper Up UI stays one React codebase across web and
  mobile rather than a second, parallel Dart codebase.

## Consequences

### Positive

- One language (TypeScript) and one package manager/runtime (Bun) across
  server, web, mobile shell and tooling — a single person can hold the
  whole stack in their head.
- One database engine (SQLite) everywhere means one migration system, one
  set of driver-level tests, and a backup story that is "copy a file" on
  every tier.
- The server ships as a single binary per OS/arch with no installed
  dependencies, which is the whole point of the "one exe on a Windows PC"
  promise (plan 3.1, 5.3).
- One UI codebase (React + Vite) is loaded by both the browser and
  Capacitor, so a feature or fix lands on desktop, iOS and Android at once.
- Drizzle + Zod sharing shapes between schema and runtime validation reduces
  the chance that the API, the sync payload and the database drift apart.

### Negative

- Bun is a younger runtime than Node; some npm packages assume Node APIs or
  native addons that need extra shims (this is exactly why better-sqlite3
  exists as a fallback, and why vitest itself runs on Node rather than Bun).
- `bun build --compile` cross-compilation for five targets is a less-trodden
  path than a Node/Electron build, so CI has to prove all five targets boot
  and pass the health check, not just the developer's own OS.
- SQLite in the cloud means the cloud control plane has to manage many
  small per-organization database files (LRU-loaded) instead of one shared
  Postgres cluster with connection pooling; this is a deliberate trade for
  local/cloud parity, revisited only if a single cloud machine stops coping
  (plan 5.4).
- Capacitor's WebView hosting means TLS trust (TOFU pinning to the server's
  CA fingerprint) has to be implemented natively per platform rather than
  relying on a single cross-platform HTTP client's trust store (plan 5.3);
  this is carried as technical risk #4 in plan 8.1, not resolved by this ADR.

### Neutral

- TypeScript strict mode and Biome are shared across every package, so
  style and type-safety debates are settled once at the root instead of
  per package.
- Choosing Bun does not by itself decide the sync engine, the auth scheme,
  or the licence — those are separate decisions (ADR-002 and others) and are
  intentionally out of scope here.

## Alternatives considered

- **Node instead of Bun.** Node is more mature and every npm package targets
  it first, which would remove the better-sqlite3-fallback complexity. It
  was not chosen as the primary runtime because Bun's built-in bundler and
  `--compile` step give single-binary compilation for five targets out of
  the box; doing the same with Node would need `pkg`/`nexe`-style tooling
  with weaker cross-compilation support. Node stays in the stack anyway,
  for the Capacitor CLI, Playwright and unit tests (`bun:sqlite` is
  unavailable there), so this is "Bun first, Node where Bun cannot reach"
  rather than an exclusive choice.
- **Postgres** (for the server, or for both server and cloud). Rejected for
  the local server because it cannot be bundled into a single exe and
  administered by a non-technical plant operator. Rejected for the cloud
  tier for now to keep one engine and one migration path everywhere; it
  remains a candidate second driver for the cloud only, if write load ever
  requires it (plan 5.4).
- **Flutter or React Native** for the mobile client. Flutter is already the
  stack of the separate LineKeeper mobile app, so reusing it here would blur
  two products into one codebase and pull in Dart as a second UI language.
  React Native was considered as a way to reuse React knowledge, but
  Capacitor was preferred because it loads the *same built web bundle* used
  by the desktop PWA — one build artifact for three surfaces — rather than a
  React Native app that would still need its own native-module bridging and
  a separate build.
- **Electron** for a desktop-installed manager UI, or for the server itself.
  Rejected: the server is meant to be a small always-on background service,
  not a desktop app with a bundled Chromium; every additional MB and every
  GUI-shell dependency works against the "one small exe, runs as a service"
  goal. The manager already gets a full UI through the browser, over HTTPS,
  from the server's own web build.

## Links

- Plan sections: 2 (decision #4), 5.1, 5.4.
- Related ADRs: ADR-002 (sync engine, in progress).
- External references: Bun `--compile` docs, Drizzle ORM docs, Hono docs,
  Capacitor 7 docs.
