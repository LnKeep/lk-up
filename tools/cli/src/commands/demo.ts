import { parseArgs } from "../args.ts";
import type { Command } from "../command.ts";
import { resolveDataDirForHelp } from "../paths.ts";
import { printHelp, usageError } from "../util.ts";

const NAME = "demo";
const SUMMARY = "Fill an empty plant with the demo plant, for showing the product (contracts §33).";
const USAGE = "lkup demo [--data-dir <dir>] [--seed <n>]";
const MAX_SEED = 4_294_967_295;

function body(dataDir: string): string {
  return [
    'Writes the demo plant "Riverside Foods (demo)" into a data directory: about 150 assets around',
    "a rotary cup filler-sealer, nine people, PM schedules, 90 days of requests, work orders and",
    "downtime, and two pinned PDF documents. Everything goes through the server's own signed",
    "operations, so it is numbered, synced and backed up like real data.",
    "",
    "A new data directory is created as for 'lkup serve'. A plant that already holds records of",
    "its own is refused; a demo plant is left as it is. Stop the server first; this refuses to",
    "run while it is running. Prints a one-time invite for each demo person (no passwords): open",
    "/sign-in on the server and enter the code. 'LKUP_DEMO=1 lkup serve' does the same at start.",
    "",
    "--seed picks another history; the same seed always writes the same operations.",
    "",
    `Data directory: ${dataDir} (--data-dir; default LKUP_DATA_DIR, else the installed server's)`,
  ].join("\n");
}

export const demoCommand: Command = {
  name: NAME,
  summary: SUMMARY,
  usage: USAGE,
  async run(args, io, options) {
    const parsed = parseArgs(args, { valueFlags: ["--data-dir", "--seed"] });
    const dataDirFlag = parsed.flags.get("--data-dir");
    const dataDir = typeof dataDirFlag === "string" ? dataDirFlag : resolveDataDirForHelp(io);

    if (parsed.flags.has("--help") || parsed.flags.has("-h")) {
      return printHelp(io, NAME, SUMMARY, USAGE, body(dataDir));
    }
    if (parsed.unknown.length > 0) {
      return usageError(io, USAGE, `unexpected argument '${parsed.unknown[0]}'`);
    }
    if (parsed.positionals.length > 0) {
      return usageError(io, USAGE, `unexpected argument '${parsed.positionals[0]}'`);
    }
    const seedFlag = parsed.flags.get("--seed");
    let seed: number | undefined;
    if (typeof seedFlag === "string") {
      seed = /^\d{1,10}$/.test(seedFlag) ? Number(seedFlag) : Number.NaN;
      if (!Number.isInteger(seed) || seed > MAX_SEED) {
        return usageError(io, USAGE, `--seed must be a whole number from 0 to ${MAX_SEED}`);
      }
    }
    if (!options.demo) {
      io.stderr.write(
        `${body(dataDir)}\n\nlkup ${NAME}: only the server binary (lkup-server-<target>) carries this command.\n`,
      );
      return 2;
    }
    return options.demo(
      {
        ...(typeof dataDirFlag === "string" ? { dataDir: dataDirFlag } : {}),
        ...(seed === undefined ? {} : { seed }),
      },
      io,
    );
  },
};
