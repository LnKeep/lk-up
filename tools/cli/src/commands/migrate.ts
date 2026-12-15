import { parseArgs } from "../args.ts";
import type { Command } from "../command.ts";
import { resolveDataDirForHelp } from "../paths.ts";
import { notImplemented, printHelp, usageError } from "../util.ts";

const NAME = "migrate";
const SUMMARY = "Apply pending schema migrations to the local database.";
const USAGE = "lkup migrate [--dry-run]";

function body(dataDir: string, dryRun: boolean): string {
  return [
    `Applies pending schema migrations from @lkup/schema to ${dataDir}/lkup.db, in order,`,
    "inside a transaction.",
    dryRun
      ? "--dry-run: lists the pending migrations without applying them."
      : "Pass --dry-run to list the pending migrations without applying them.",
  ].join("\n");
}

export const migrateCommand: Command = {
  name: NAME,
  summary: SUMMARY,
  usage: USAGE,
  run(args, io) {
    const parsed = parseArgs(args, { booleanFlags: ["--dry-run"] });
    const dataDir = resolveDataDirForHelp(io);

    if (parsed.flags.has("--help") || parsed.flags.has("-h")) {
      return printHelp(io, NAME, SUMMARY, USAGE, body(dataDir, false));
    }
    if (parsed.unknown.length > 0 || parsed.positionals.length > 0) {
      const bad = parsed.unknown[0] ?? parsed.positionals[0];
      return usageError(io, USAGE, `unexpected argument '${bad}'`);
    }

    const dryRun = parsed.flags.has("--dry-run");
    return notImplemented(io, NAME, body(dataDir, dryRun));
  },
};
