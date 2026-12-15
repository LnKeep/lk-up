import { parseArgs } from "../args.ts";
import type { BackupRequest, Command } from "../command.ts";
import type { CliIo } from "../io.ts";
import { resolveDataDirForHelp } from "../paths.ts";
import { notImplemented, printHelp, usageError } from "../util.ts";

const NAME = "backup";
const SUMMARY = "Back up the local server's data (plan 5.3).";
const USAGE = "lkup backup --profile <journal|snapshot|full|keys> [--to <path>] [--data-dir <dir>]";

const PROFILES = ["journal", "snapshot", "full", "keys"] as const;
type Profile = (typeof PROFILES)[number];

/** The environment variable that carries the keys passphrase when there is no terminal. */
export const PASSPHRASE_ENV = "LKUP_KEYS_PASSPHRASE";

const PROFILE_TEXT: Record<Profile, string> = {
  journal:
    "journal: exports the ops table in batches to the destination, resuming from where the\n" +
    "  previous export left off, and reports how far behind it is against the live server.\n" +
    "  The running server does this continuously into <data dir>/backups/journal/.",
  snapshot:
    "snapshot: VACUUM INTO <data dir>/backups/snapshots/auto-<time>.db plus its manifest\n" +
    "  (auto-<time>.json), then keeps the 14 newest auto-* snapshots. The server does the same\n" +
    "  every night at 02:00 (site time) by itself.",
  full:
    "full: takes a snapshot when none is newer than 20 hours, then mirrors the snapshots, the\n" +
    "  journal, the attachments and the audit log into <folder>/LineKeeper Up Backups/<instance>/\n" +
    "  (another disk, a NAS or a USB drive): --to <folder>, or the folder set in Settings → Server.\n" +
    "  The server does the same every hour by itself once a folder is set.",
  keys:
    "keys: writes instance.key, the local CA (ca.key, ca.crt), config.json and the server's\n" +
    "  secrets to one file encrypted with a passphrase (12 characters or more; typed twice, or\n" +
    `  ${PASSPHRASE_ENV}). Store it away from this PC. Without it, a restore onto new hardware\n` +
    "  comes up as a brand-new instance and every phone has to trust the server again.\n" +
    "  Default --to: ./lkup-keys-<instance>.lkupkeys. Restore it with 'lkup restore-keys'.",
};

function body(dataDir: string, profile?: Profile, to?: string): string {
  if (!profile) {
    return [
      ...PROFILES.map((p) => PROFILE_TEXT[p]),
      "--data-dir: the server's data directory; default LKUP_DATA_DIR, else the installed\n" +
        "  server's (C:\\ProgramData\\LineKeeper Up, /var/lib/lkup).",
    ].join("\n\n");
  }
  const lines = [PROFILE_TEXT[profile], "", `Data directory: ${dataDir}`];
  if (to) lines.push(`Destination: ${to}`);
  else if (profile === "journal") lines.push(`Destination: ${dataDir}/backups/journal/`);
  return lines.join("\n");
}

/** The passphrase from the environment, or typed twice on the terminal; a message on failure. */
async function newPassphrase(io: CliIo): Promise<{ passphrase: string } | { error: string }> {
  const fromEnv = io.env[PASSPHRASE_ENV];
  if (fromEnv !== undefined && fromEnv !== "") return { passphrase: fromEnv };
  if (!io.readSecret) {
    return { error: `no terminal to ask for the passphrase: set ${PASSPHRASE_ENV}` };
  }
  const first = await io.readSecret("Passphrase for the keys file (12 characters or more): ");
  if (first === null) return { error: "cancelled" };
  const second = await io.readSecret("Type the passphrase again: ");
  if (second === null) return { error: "cancelled" };
  if (first !== second) return { error: "the two passphrases differ" };
  return { passphrase: first };
}

export const backupCommand: Command = {
  name: NAME,
  summary: SUMMARY,
  usage: USAGE,
  async run(args, io, options) {
    const parsed = parseArgs(args, { valueFlags: ["--profile", "--to", "--data-dir"] });
    const dataDirFlag = parsed.flags.get("--data-dir");
    const dataDir = typeof dataDirFlag === "string" ? dataDirFlag : resolveDataDirForHelp(io);

    if (parsed.flags.has("--help") || parsed.flags.has("-h")) {
      return printHelp(io, NAME, SUMMARY, USAGE, body(dataDir));
    }
    if (parsed.unknown.length > 0 || parsed.positionals.length > 0) {
      const bad = parsed.unknown[0] ?? parsed.positionals[0];
      return usageError(io, USAGE, `unexpected argument '${bad}'`);
    }

    const profileArg = parsed.flags.get("--profile");
    if (typeof profileArg !== "string") {
      return usageError(io, USAGE, "--profile is required");
    }
    if (!(PROFILES as readonly string[]).includes(profileArg)) {
      return usageError(io, USAGE, `--profile must be one of: ${PROFILES.join(", ")}`);
    }
    const profile = profileArg as Profile;
    const toFlag = parsed.flags.get("--to");
    const to = typeof toFlag === "string" ? toFlag : undefined;

    // The journal is exported by the running server itself; there is nothing to run by hand yet.
    if (profile === "journal") return notImplemented(io, NAME, body(dataDir, profile, to));
    if (profile === "snapshot" && to !== undefined) {
      return usageError(
        io,
        USAGE,
        "--to does not apply to 'snapshot' (it is written to <data dir>/backups/snapshots)",
      );
    }
    if (!options.backup) {
      io.stderr.write(
        `${body(dataDir, profile, to)}\n\nlkup ${NAME}: only the server binary (lkup-server-<target>) carries this profile.\n`,
      );
      return 2;
    }
    const request: BackupRequest = { profile };
    if (to !== undefined) request.to = to;
    if (typeof dataDirFlag === "string") request.dataDir = dataDirFlag;
    if (profile === "keys") {
      const got = await newPassphrase(io);
      if ("error" in got) {
        io.stderr.write(`lkup ${NAME}: ${got.error}\n`);
        return 1;
      }
      request.passphrase = got.passphrase;
    }
    return options.backup(request, io);
  },
};
