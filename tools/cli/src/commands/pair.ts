import { parseArgs } from "../args.ts";
import type { Command } from "../command.ts";
import { resolveDataDirForHelp } from "../paths.ts";
import { notImplemented, printHelp, usageError } from "../util.ts";

const NAME = "pair";
const SUMMARY = "Pair this server with a LineKeeper cloud organization (plan 5.4).";
const USAGE = "lkup pair <8-digit code>";
const CODE_RE = /^\d{8}$/;

function body(dataDir: string, code: string): string {
  return [
    `Reads this server's ${dataDir}/instance.key, exchanges the 8-digit code shown by`,
    "'Connect to cloud' in the cloud web UI for a binding between this instance and that cloud",
    "organization, and stores the resulting pairing.",
    "",
    "After pairing, local<->cloud requests are authenticated with a short-lived (5 minute)",
    "EdDSA-signed JWT, re-issued automatically.",
    "",
    `Code: ${code}`,
  ].join("\n");
}

export const pairCommand: Command = {
  name: NAME,
  summary: SUMMARY,
  usage: USAGE,
  run(args, io) {
    const parsed = parseArgs(args, {});
    const dataDir = resolveDataDirForHelp(io);

    if (parsed.flags.has("--help") || parsed.flags.has("-h")) {
      return printHelp(io, NAME, SUMMARY, USAGE, body(dataDir, "<12345678>"));
    }
    if (parsed.unknown.length > 0) {
      return usageError(io, USAGE, `unexpected argument '${parsed.unknown[0]}'`);
    }
    const [code] = parsed.positionals;
    if (parsed.positionals.length !== 1 || code === undefined || !CODE_RE.test(code)) {
      return usageError(
        io,
        USAGE,
        "pair requires a single 8-digit numeric code, e.g. 'lkup pair 12345678'",
      );
    }

    return notImplemented(io, NAME, body(dataDir, code));
  },
};
