import { parseArgs } from "../args.ts";
import type { Command } from "../command.ts";
import { resolveDataDirForHelp } from "../paths.ts";
import { printHelp, usageError } from "../util.ts";
import { PASSPHRASE_ENV } from "./backup.ts";

const NAME = "restore-keys";
const SUMMARY = "Put a saved keys file back into a data directory (plan 5.3).";
const USAGE = "lkup restore-keys <file> [--data-dir <dir>] [--force]";

function body(dataDir: string): string {
  return [
    "Decrypts a keys file made by 'lkup backup --profile keys' or Settings → Server → Save",
    "recovery keys… and writes instance.key, ca.key, ca.crt and config.json into the data",
    "directory, so the server comes back as the same instance: phones keep trusting it and the",
    "receipts they hold stay valid. The server's secrets go into lkup.db when it belongs to the",
    "same instance. Stop the server first; this refuses to run while it is running.",
    "",
    `The passphrase is asked for on the terminal, or taken from ${PASSPHRASE_ENV}.`,
    "",
    "A data directory that already holds another instance's keys (a server installed fresh on",
    "new hardware) is refused unless --force: the keys it replaces are moved to",
    "keys-replaced-<time>/ in the data directory, never deleted. Then restore the database",
    "from a snapshot (Settings → Server → Restore).",
    "",
    `Data directory: ${dataDir} (--data-dir; default LKUP_DATA_DIR, else the installed server's)`,
  ].join("\n");
}

export const restoreKeysCommand: Command = {
  name: NAME,
  summary: SUMMARY,
  usage: USAGE,
  async run(args, io, options) {
    const parsed = parseArgs(args, { valueFlags: ["--data-dir"], booleanFlags: ["--force"] });
    const dataDirFlag = parsed.flags.get("--data-dir");
    const dataDir = typeof dataDirFlag === "string" ? dataDirFlag : resolveDataDirForHelp(io);

    if (parsed.flags.has("--help") || parsed.flags.has("-h")) {
      return printHelp(io, NAME, SUMMARY, USAGE, body(dataDir));
    }
    if (parsed.unknown.length > 0) {
      return usageError(io, USAGE, `unexpected argument '${parsed.unknown[0]}'`);
    }
    if (parsed.positionals.length > 1) {
      return usageError(io, USAGE, `unexpected argument '${parsed.positionals[1]}'`);
    }
    const [file] = parsed.positionals;
    if (file === undefined) return usageError(io, USAGE, "restore-keys requires a <file> argument");
    if (!options.restoreKeys) {
      io.stderr.write(
        `${body(dataDir)}\n\nlkup ${NAME}: only the server binary (lkup-server-<target>) carries this command.\n`,
      );
      return 2;
    }
    let passphrase = io.env[PASSPHRASE_ENV];
    if (passphrase === undefined || passphrase === "") {
      if (!io.readSecret) {
        io.stderr.write(
          `lkup ${NAME}: no terminal to ask for the passphrase: set ${PASSPHRASE_ENV}\n`,
        );
        return 1;
      }
      const typed = await io.readSecret("Passphrase of the keys file: ");
      if (typed === null) {
        io.stderr.write(`lkup ${NAME}: cancelled\n`);
        return 1;
      }
      passphrase = typed;
    }
    return options.restoreKeys(
      {
        file,
        ...(typeof dataDirFlag === "string" ? { dataDir: dataDirFlag } : {}),
        force: parsed.flags.has("--force"),
        passphrase,
      },
      io,
    );
  },
};
