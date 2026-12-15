import { parseArgs } from "../args.ts";
import type { Command } from "../command.ts";
import { resolveDataDirForHelp } from "../paths.ts";
import { printHelp, usageError } from "../util.ts";

const NAME = "reset-second-factor";
const SUMMARY =
  "Reset a person's two-step sign-in, for the last administrator who lost it (contracts §121.9).";
const USAGE = "lkup reset-second-factor <login> [--data-dir <dir>]";

function body(dataDir: string): string {
  return [
    "Removes a person's two-step sign-in: the authenticator app, the recovery codes, the passkeys",
    "and any sign-in half way through. <login> is the email the person signs in with (exact, any",
    "case) or, when no email matches, their name. After this they sign in with their password and",
    "set it up again, if the organization asks for it.",
    "",
    "Meant for the last administrator who lost the phone and the recovery codes: whoever can run",
    "this on the server PC is above every factor. Any other administrator can reset a person in",
    "Settings → Security instead. It works while the server runs, but not during a restore (Settings",
    "→ Server): wait for the restore to finish, then run it. The reset is written to the",
    "audit log. The Mac app has no button for it: its server is the binary inside the app,",
    "Contents/Resources/server/lkup-server-bun-darwin-<arch>.",
    "",
    `Data directory: ${dataDir} (--data-dir; default LKUP_DATA_DIR, else the installed server's)`,
  ].join("\n");
}

export const resetSecondFactorCommand: Command = {
  name: NAME,
  summary: SUMMARY,
  usage: USAGE,
  async run(args, io, options) {
    const parsed = parseArgs(args, { valueFlags: ["--data-dir"] });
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
    const [login] = parsed.positionals;
    if (login === undefined || login.trim() === "") {
      return usageError(io, USAGE, "reset-second-factor requires a <login> argument");
    }
    if (!options.resetSecondFactor) {
      io.stderr.write(
        `${body(dataDir)}\n\nlkup ${NAME}: only the server binary (lkup-server-<target>) carries this command.\n`,
      );
      return 2;
    }
    return options.resetSecondFactor(
      { login, ...(typeof dataDirFlag === "string" ? { dataDir: dataDirFlag } : {}) },
      io,
    );
  },
};
