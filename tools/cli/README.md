# @lkup/cli

The `lkup` command-line tool. It is the same binary the installed OS service
runs (`lkup serve`), and the same one an operator uses by hand for backup,
restore, pairing and trust management (plan 5.3 / 5.4).

## Design

`src/index.ts` is a library: `runCli(argv, io, options?)` takes its own
`io` (`stdout`, `stderr`, `env`, `cwd`, plus optional `platform` and `fetch`
for tests) instead of touching `process` directly. `src/bin.ts` is the only
file that touches `process`; it wires `runCli` to the real process and exits
with the returned code. This split is what lets the server binary embed the
CLI (plan 5.1, contracts §14): `apps/server/src/index.ts` is a thin `main()`
that calls `runCli(argv, io, { serve: startServer, version })`, so
`lkup-server-<target> serve|status|version|--help` all work and no subcommand
means `serve`. The options:

- `serve(io)` — the server entry point (`apps/server/src/serve.ts`,
  `startServer`), which resolves with the exit code once the server stops.
  Without it (`bun tools/cli/src/bin.ts serve`) the command prints that there
  is nothing to delegate to and exits 2.
- `version` — the version embedded at build time, reported by `--version` /
  `version` instead of the repo `VERSION` file.
- `backup(request, io)` / `restoreKeys(request, io)` — `lkup backup --profile
  snapshot|full|keys` and `lkup restore-keys` (contracts §31), implemented in
  `apps/server/src/backup/cli.ts`: they need the server's SQLite and copier.
- `demo(request, io)` — `lkup demo` (contracts §33), implemented in
  `apps/server/src/demo/cli.ts`: it opens the server's runtime on the data directory.
- `resetSecondFactor(request, io)` — `lkup reset-second-factor` (contracts §121.9), implemented in
  `apps/server/src/second-factor-cli.ts`: it removes a person's two-step sign-in from the database,
  also while the server runs.

`io.readSecret(prompt)` (optional) reads a passphrase from the terminal without
echo; `bin.ts` and the server binary build it with `terminalSecretReader()`
(`src/tty.ts`), which is absent when stdin is not a terminal.

Run it directly with Bun:

```sh
bun tools/cli/src/bin.ts --help
bun run --filter @lkup/cli start -- --help
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | ok (including `--help`) |
| 1 | runtime error (e.g. `status` could not reach the server, or the platform is unsupported for a service command) |
| 2 | usage error, or the command is not implemented yet in this phase |

## Command contract

Every command supports `--help` / `-h`. A command marked **contract-only**
prints the same text `--help` shows to **stderr** and exits 2 when actually
run — this is deliberate: the shape of the command is fixed now so other
tracks and the installers can build against it, but the behavior lands in a
later phase (see `docs/PLAN.md` §5.3/5.4). `status` and `version` are real
today.

| Command | Status | Contract (plan reference) |
|---|---|---|
| `serve` | **real** in the server binary (default subcommand) | Starts the server through `options.serve`. Configuration is by env var (`LKUP_PORT`, `LKUP_HOST`, `LKUP_DATA_DIR`, `LKUP_MODE`, `LKUP_WEB_DIR`, `LKUP_FIRST_INVITE`, `LKUP_MIN_CLIENT_VERSION`, `LKUP_OFFLINE_LIMIT_H`, `LKUP_RETENTION_DAYS`, `LKUP_DEMO`), not flags — this is the exact command line the installed service runs. From this package alone (no embedded server) it exits 2. |
| `setup [--check] [--url <https-url>] [--invite <XXXX-XXXX>] [--step <name>] [--data-dir <dir>]` | **real** in the server binary (contracts §197) | The eight steps of the Mac app's and the Windows Assistant's Setup tab in the terminal (the service, the certificate, email and password, the plant, people, the technician's phone as a QR, the first task, backup and Finish). The wizard (`src/setup/wizard.ts`) is pure and runs against a `SetupClient` the server binary builds (`options.setupClient`, `apps/server/src/setup-cli.ts`: HTTPS verified with `<data dir>/ca.crt`, the station node's key and token in `$XDG_CONFIG_HOME/linekeeper-up/station-node.json`, the first invite from `first-invite.txt`). Every step's state comes from the server on every pass; `--check` only reports (exit 0 when all done). The answers come through `io.readLine` (`terminalLineReader()`), the password through `io.readSecret`; the service through `io.run` (`systemctl`). Without `options.setupClient` it prints its contract and exits 2. |
| `install-service` | contract-only | Installs `lkup` as an OS service: WinSW on Windows, systemd on Linux, launchd on macOS. Prints the exact steps for the platform it detects (`process.platform`, overridable via `io.platform` in tests). The Linux packages and `installers/linux/install.sh` do it for real (contracts §197). |
| `uninstall-service` | contract-only | Reverses `install-service`. Never deletes the data dir. |
| `backup --profile <journal\|snapshot\|full\|keys> [--to <path>] [--data-dir <dir>]` | **real** in the server binary for `snapshot`, `full`, `keys` (contracts §31); `journal` contract-only | Parses and validates here, then hands `{ profile, to?, dataDir?, passphrase? }` to `options.backup` (the server binary's `runBackup`). `snapshot`: the nightly `auto-<iso>.db` + manifest by hand, 14 kept (`--to` refused). `full`: a snapshot when none is newer than 20 h, then the copy into `--to` or the folder set in Settings → Server. `keys`: the passphrase from `LKUP_KEYS_PASSPHRASE`, else typed twice through `io.readSecret` (no terminal and no variable: exit 1); the encrypted keys file (default `./lkup-keys-<instance>.lkupkeys`). Without `options.backup` these profiles print their contract and exit 2. |
| `restore-keys <file> [--data-dir <dir>] [--force]` | **real** in the server binary (contracts §31) | The passphrase from `LKUP_KEYS_PASSPHRASE` or typed once; hands `{ file, dataDir?, force, passphrase }` to `options.restoreKeys`: the keys go back into the data directory (refused while the server runs, and for another instance's keys without `--force`). Without `options.restoreKeys` it prints its contract and exits 2. |
| `reset-second-factor <login> [--data-dir <dir>]` | **real** in the server binary (contracts §121.9) | Hands `{ login, dataDir? }` to `options.resetSecondFactor`: finds the live person by email (exact, any case), else by name, and deletes their authenticator, recovery codes, passkeys and half-finished sign-ins; one line in the audit (`second_factor_reset`, by `cli`). Works while the server runs, but not during a restore. No match or several: exit 1; nothing to reset: exit 0. Without `options.resetSecondFactor` it prints its contract and exits 2. |
| `demo [--data-dir <dir>] [--seed <n>]` | **real** in the server binary (contracts §33) | Hands `{ dataDir?, seed? }` to `options.demo` (the server binary's `runDemo`): creates the data directory when it is new, refuses while the server runs (`server.pid`), fills an empty plant with the demo plant (a demo plant is left as it is, a plant with records of its own is refused) and prints one invite per demo person. `--seed` is a whole number 0–4294967295. Without `options.demo` it prints its contract and exits 2. |
| `restore <snapshot> [--journal <dir>] [--blobs <dir>]` | contract-only | The restore sequence from plan 5.3: select → verify → stop workers → replace → migrate → new epoch → restart. Without a `keys` backup the restored server is a new instance. |
| `migrate [--dry-run]` | contract-only | Applies pending `@lkup/schema` migrations to `<data dir>/lkup.db`. `--dry-run` only lists them. |
| `trust export --to <file> [--data-dir <dir>]` | **real** (contracts §51) | Copies `<data dir>/ca.crt` to a file (PEM, the certificate only) for import elsewhere. The data directory: `--data-dir`, else `LKUP_DATA_DIR`, else the installed server's directory for the platform, the per-user one, `./data` — the first holding `ca.crt`; none found is exit 1. |
| `trust install [--user] [--from <file>] [--expect <sha256:…>] [--data-dir <dir>]` | **real** (contracts §51, §197) | Adds `<data dir>/ca.crt` (or `--from <file>`) to this OS's trust stores: Windows `certutil -addstore Root` (an administrator prompt), macOS `security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain` through `sudo` (unless root), Linux `install -m 0644` + `update-ca-certificates`, else `update-ca-trust`, else `trust anchor --store`, through `sudo`, plus the Firefox policy file (`/etc/firefox/policies/policies.json`, `Certificates.Install`, merged); `--user` (Linux, no root) the signed-in person's NSS database `~/.pki/nssdb` through `certutil` (libnss3-tools), what Chrome, Chromium, Brave and Edge read; `--expect` refuses a certificate whose SPKI fingerprint differs. No tool found, or an unsupported platform, is exit 1 with the manual steps. The commands run through `io.run` (a `spawnSync` by default; tests inject a fake), root is `io.uid`; the policy path and the anchor path come from `LKUP_FIREFOX_POLICY` / `LKUP_TRUST_ANCHOR` in tests. |
| `trust uninstall [--user] [--from <file>] [--data-dir <dir>]` | **real** (contracts §197) | Removes what `install` added: the Linux anchor (`rm` + the store refresh) and the policy entry, the Windows root (by thumbprint), the macOS keychain entry; `--user` the NSS entry. The data directory is never touched. |
| `pair <8-digit code>` | contract-only | Exchanges the "Connect to cloud" code for a cloud pairing (plan 5.4); validates the code is exactly 8 digits before printing the contract. |
| `status [--url <https-url>]` | **real** | `GET <url>/api/health` with TLS verification disabled (self-signed local CA), default `https://127.0.0.1:8420`. Prints `version`, `schema_v`, `instance_id`, `epoch`, `fingerprint`, `mode`. |
| `mcp --server <https-url> [--ca-file <pem>] [--token-file <file>]` | **real** (contracts §123.9) | The stdio relay of the MCP server for an assistant that starts programs (Claude Desktop): each stdin line (newline-delimited JSON-RPC) is POSTed unchanged to `<server>/api/mcp` with `Authorization: Bearer <token>` and the transport's headers, each answer is one stdout line; stderr carries the start line and warnings. The token comes from `--token-file`, else `LKUP_API_TOKEN` — never an argument (refused, exit 2) — and is never printed. `--ca-file` adds the plant's CA to the trusted roots (Bun's `tls.ca`); certificate checks cannot be turned off. Exit 0 when stdin ends, 2 for bad arguments or no token. |
| `version` | **real** | Prints the running version: `options.version` (the value the server binary embeds at build time), else the repo-root `VERSION` file, else an embedded fallback. |

`lkup --help` / `-h` lists the table above; `lkup --version` / `-V` is a
shortcut for `lkup version`; `lkup` with no subcommand (or a bare option with
no subcommand token) runs `serve`.

## Files

```
src/
  bin.ts              process wiring only — argv/env/exit
  index.ts            runCli(), CliIo type, top-level help/dispatch
  io.ts               CliIo / CliStream types
  command.ts           Command and CliOptions interfaces
  args.ts             dependency-free arg parser (--flag value, --flag=value, booleans, positionals)
  util.ts             usageError / printHelp / notImplemented helpers
  tty.ts              terminalSecretReader() — a passphrase from the terminal, no echo
  paths.ts            data dir contract shared by every command's help text
  version.ts          resolveVersion()
  registry.ts         the list of commands, in `--help` display order
  commands/*.ts        one file per subcommand
test/
  helpers.ts          makeIo() — an in-memory CliIo for tests
  args.test.ts        parser edge cases
  version.test.ts      resolveVersion() against the real repo VERSION file
  cli.test.ts         --help for every command, usage errors, status against a mocked fetch
```

## Testing

```sh
bun run test               # from the repo root — runs every workspace's vitest project
bun run --filter @lkup/cli typecheck
```
