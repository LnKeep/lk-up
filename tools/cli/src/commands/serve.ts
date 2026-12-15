import { parseArgs } from "../args.ts";
import type { Command } from "../command.ts";
import { describeDataDirResolution } from "../paths.ts";
import { printHelp, usageError } from "../util.ts";

const NAME = "serve";
const SUMMARY = "Start the LineKeeper Up server (the default subcommand).";
const USAGE = "lkup serve";

function body(dataDir: string): string {
  return [
    "Starts the local LineKeeper Up server: HTTPS on LKUP_PORT (default 8420), host LKUP_HOST",
    "(default 0.0.0.0). Configuration is by environment variable, not flags:",
    `  LKUP_DATA_DIR            data directory; currently resolves to: ${dataDir}`,
    "  LKUP_MODE                authority (default) | replica | cloud",
    "  LKUP_WEB_DIR             override for the web build directory",
    "  LKUP_FIRST_INVITE        fixed first admin invite code (first run only)",
    "  LKUP_MIN_CLIENT_VERSION  oldest client accepted (SemVer)",
    "  LKUP_OFFLINE_LIMIT_H     hours a device may stay offline before it locks (0 = no limit)",
    "  LKUP_RETENTION_DAYS      journal and log retention in days (0 = never prune)",
    "  LKUP_DEMO                1 = fill an empty plant with the demo plant at start (see 'lkup demo')",
    "",
    "See 'lkup install-service --help' for the per-OS default data dir.",
    "",
    "This is what runs with no subcommand at all, and it is the exact command line the",
    "installed service (WinSW / systemd / launchd) runs: 'lkup serve'. Runs until SIGINT/SIGTERM.",
  ].join("\n");
}

export const serveCommand: Command = {
  name: NAME,
  summary: SUMMARY,
  usage: USAGE,
  run(args, io, options) {
    const parsed = parseArgs(args, {});
    if (parsed.flags.has("--help") || parsed.flags.has("-h")) {
      return printHelp(io, NAME, SUMMARY, USAGE, body(describeDataDirResolution(io)));
    }
    if (parsed.unknown.length > 0 || parsed.positionals.length > 0) {
      const bad = parsed.unknown[0] ?? parsed.positionals[0];
      return usageError(io, USAGE, `unexpected argument '${bad}'`);
    }
    // The server binary embeds this CLI and provides the entry point (contracts §14); the plain
    // CLI checkout has nothing to delegate to.
    if (!options.serve) {
      io.stderr.write(
        "lkup serve: delegates to the server entrypoint — only the server binary provides it.\n" +
          "This CLI does not embed apps/server, so there is nothing to delegate to.\n",
      );
      return 2;
    }
    return options.serve(io);
  },
};
