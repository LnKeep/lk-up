import type { CliIo } from "./io.ts";
import type { SetupClient } from "./setup/client.ts";
import type { SetupStep } from "./setup/progress.ts";

/**
 * What the host of the CLI provides (docs/PHASE1_CONTRACTS.md §14). The server binary embeds
 * this CLI and passes both; a plain `bun tools/cli/src/bin.ts` passes neither.
 */
export interface CliOptions {
  /**
   * The server entry point `serve` delegates to (resolves with the exit code once the server has
   * stopped). Without it `serve` prints the phase-0 message and exits 2.
   */
  serve?: (io: CliIo) => Promise<number>;
  /** Overrides `resolveVersion(cwd)`: the version embedded in a compiled binary. */
  version?: string;
  /**
   * `lkup backup --profile snapshot|full|keys` against a data directory (contracts §31). Only the
   * server binary carries it (it needs the server's SQLite and copier); without it these profiles
   * print their contract and exit 2.
   */
  backup?: (request: BackupRequest, io: CliIo) => Promise<number>;
  /** `lkup restore-keys` (contracts §31); only the server binary carries it. */
  restoreKeys?: (request: RestoreKeysRequest, io: CliIo) => Promise<number>;
  /** `lkup demo` (contracts §33): the demo plant; only the server binary carries it. */
  demo?: (request: DemoRequest, io: CliIo) => Promise<number>;
  /** `lkup reset-second-factor` (contracts §121.9): only the server binary carries it. */
  resetSecondFactor?: (request: ResetSecondFactorRequest, io: CliIo) => Promise<number>;
  /**
   * `lkup setup` (contracts §197): the client the wizard talks to the server through, built by the
   * server binary (`apps/server/src/setup-cli.ts`: HTTPS with the data directory's CA, the station
   * node's key and token, the QR). A number is an exit code: the client could not be built (no CA,
   * no data directory) and the reason was printed.
   */
  setupClient?: (request: SetupRequest, io: CliIo) => Promise<SetupClient | number>;
}

/** What `lkup setup` hands the server binary. */
export interface SetupRequest {
  /** `--url`; default `https://127.0.0.1:8420`. */
  url?: string;
  /** `--data-dir`; else `LKUP_DATA_DIR`, else the installed server's. */
  dataDir?: string;
  /** `--invite XXXX-XXXX`, when the first invite is not readable here. */
  invite?: string;
  /** `--check`: print the eight states and exit (0 when all done). */
  check: boolean;
  /** `--step <name>`: start at this step instead of the first open one. */
  step?: SetupStep;
}

/** What `lkup reset-second-factor` hands the server binary. */
export interface ResetSecondFactorRequest {
  /** The person's email (exact, any case) or, failing that, name. */
  login: string;
  /** `--data-dir`; else `LKUP_DATA_DIR`, else the installed server's. */
  dataDir?: string;
}

/** What `lkup demo` hands the server binary. */
export interface DemoRequest {
  /** `--data-dir`; else `LKUP_DATA_DIR`, else the installed server's. */
  dataDir?: string;
  /** `--seed`: another demo history (the default one when absent). */
  seed?: number;
}

/** What `lkup backup` hands the server binary once the arguments are valid. */
export interface BackupRequest {
  profile: "snapshot" | "full" | "keys";
  /** `--to`: the keys file (`keys`) or the copy folder (`full`). */
  to?: string;
  /** `--data-dir`; else `LKUP_DATA_DIR`, else the installed server's. */
  dataDir?: string;
  /** `keys` only: from `LKUP_KEYS_PASSPHRASE` or typed twice on the terminal. */
  passphrase?: string;
}

/** What `lkup restore-keys` hands the server binary. */
export interface RestoreKeysRequest {
  file: string;
  dataDir?: string;
  /** Replace the keys of another instance (they are moved aside, not deleted). */
  force: boolean;
  passphrase: string;
}

/** One `lkup <name>` subcommand. Every command handles its own --help. */
export interface Command {
  name: string;
  summary: string;
  /** One-line "lkup <name> ..." usage string, shown in help and on usage errors. */
  usage: string;
  run(args: string[], io: CliIo, options: CliOptions): number | Promise<number>;
}
