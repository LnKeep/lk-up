import { parseArgs } from "../args.ts";
import type { Command } from "../command.ts";
import { printHelp, usageError } from "../util.ts";
import { resolveVersion } from "../version.ts";

const NAME = "version";
const SUMMARY = "Print the running lkup version.";
const USAGE = "lkup version";
const BODY = [
  "Prints the version. In a dev checkout this is read from the repo-root VERSION file; the",
  "server binary reports the version baked in at build time (plan 5.3).",
].join("\n");

export const versionCommand: Command = {
  name: NAME,
  summary: SUMMARY,
  usage: USAGE,
  run(args, io, options) {
    const parsed = parseArgs(args, {});
    if (parsed.flags.has("--help") || parsed.flags.has("-h")) {
      return printHelp(io, NAME, SUMMARY, USAGE, BODY);
    }
    if (parsed.unknown.length > 0 || parsed.positionals.length > 0) {
      const bad = parsed.unknown[0] ?? parsed.positionals[0];
      return usageError(io, USAGE, `unexpected argument '${bad}'`);
    }
    io.stdout.write(`${options.version ?? resolveVersion(io.cwd)}\n`);
    return 0;
  },
};
