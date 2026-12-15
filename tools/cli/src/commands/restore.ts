import { parseArgs } from "../args.ts";
import type { Command } from "../command.ts";
import { resolveDataDirForHelp } from "../paths.ts";
import { notImplemented, printHelp, usageError } from "../util.ts";

const NAME = "restore";
const SUMMARY = "Restore the local server from a backup (plan 5.3).";
const USAGE = "lkup restore <snapshot> [--journal <dir>] [--blobs <dir>]";

const SEQUENCE = [
  "1. select the snapshot to restore from",
  "2. verify it (manifest + checksums)",
  "3. stop background workers",
  "4. replace lkup.db (and blobs/, if --blobs is given) with the restored copy",
  "5. migrate the restored database to the running server's schema version",
  "6. start a new sync epoch",
  "7. restart",
];

function body(dataDir: string, snapshot: string, journalDir?: string, blobsDir?: string): string {
  const lines = [
    "Restore sequence:",
    ...SEQUENCE.map((s) => `  ${s}`),
    "",
    `Snapshot: ${snapshot}`,
  ];
  if (journalDir) lines.push(`Journal to replay after the snapshot: ${journalDir}`);
  if (blobsDir) lines.push(`Blobs to restore alongside lkup.db: ${blobsDir}`);
  lines.push(
    "",
    `Data directory: ${dataDir}`,
    "",
    "Without a 'keys' backup, the restored server comes up as a brand-new instance: cloud",
    "pairing and every phone's trust have to be redone. The server says this in its UI.",
  );
  return lines.join("\n");
}

export const restoreCommand: Command = {
  name: NAME,
  summary: SUMMARY,
  usage: USAGE,
  run(args, io) {
    const parsed = parseArgs(args, { valueFlags: ["--journal", "--blobs"] });
    const dataDir = resolveDataDirForHelp(io);

    if (parsed.flags.has("--help") || parsed.flags.has("-h")) {
      return printHelp(io, NAME, SUMMARY, USAGE, body(dataDir, "<snapshot>"));
    }
    if (parsed.unknown.length > 0) {
      return usageError(io, USAGE, `unexpected argument '${parsed.unknown[0]}'`);
    }
    if (parsed.positionals.length > 1) {
      return usageError(io, USAGE, `unexpected argument '${parsed.positionals[1]}'`);
    }

    const [snapshot] = parsed.positionals;
    if (snapshot === undefined) {
      return usageError(io, USAGE, "restore requires a <snapshot> argument");
    }

    const journal = parsed.flags.get("--journal");
    const blobs = parsed.flags.get("--blobs");
    return notImplemented(
      io,
      NAME,
      body(
        dataDir,
        snapshot,
        typeof journal === "string" ? journal : undefined,
        typeof blobs === "string" ? blobs : undefined,
      ),
    );
  },
};
