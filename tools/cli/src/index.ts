// @lkup/cli — library entry point.
//
// This is deliberately a library-plus-thin-bin: `runCli` takes its own io
// (stdout/stderr/env/cwd, plus optional platform/fetch for testing) instead of
// touching `process` directly, so the server binary embeds this CLI
// (docs/PHASE1_CONTRACTS.md §14): `apps/server/src/index.ts` calls
// `runCli(argv, io, { serve: startServer, version })`, and `serve` hands off to
// the server's own entry point without pulling in a process-shaped runtime.
import type { CliOptions, Command } from "./command.ts";
import type { CliIo, CliStream } from "./io.ts";
import { registry } from "./registry.ts";
import { resolveVersion } from "./version.ts";

export type {
  BackupRequest,
  CliOptions,
  Command,
  DemoRequest,
  ResetSecondFactorRequest,
  RestoreKeysRequest,
  SetupRequest,
} from "./command.ts";
export type { CliIo, CliStream, CommandRunner, RunResult } from "./io.ts";
export { registry } from "./registry.ts";
export { defaultRunner } from "./run.ts";
export {
  type HealthFacts,
  type NewPerson,
  type NewWorkOrder,
  type PairOutcome,
  type PlantPatch,
  SetupApiError,
  type SetupClient,
} from "./setup/client.ts";
export type {
  AdminPerson,
  PlantInfo,
  ServerReadout,
  SessionFacts,
  SetupStep,
  WorkOrderSummary,
} from "./setup/progress.ts";
export { connectQrText, normalizeInviteCode } from "./setup/progress.ts";
export { terminalLineReader, terminalSecretReader } from "./tty.ts";

const PROGRAM = "lkup";

// `stream` is explicit (rather than always io.stdout) so a usage error can
// print the command table to stderr alongside the error, while a plain
// `--help` prints it to stdout.
function printTopLevelHelp(stream: CliStream): void {
  const width = Math.max(...registry.map((command) => command.name.length));
  stream.write(`${PROGRAM} — LineKeeper Up command-line tool\n\n`);
  stream.write(`Usage: ${PROGRAM} [command] [options]\n\n`);
  stream.write("Commands:\n");
  for (const command of registry) {
    stream.write(`  ${command.name.padEnd(width)}  ${command.summary}\n`);
  }
  stream.write(`\nRun '${PROGRAM} <command> --help' for details on a command.\n`);
  stream.write(`With no command, '${PROGRAM}' runs 'serve'.\n`);
}

function findCommand(name: string): Command | undefined {
  return registry.find((command) => command.name === name);
}

export async function runCli(argv: string[], io: CliIo, options: CliOptions = {}): Promise<number> {
  const [maybeName, ...rest] = argv;

  if (maybeName === "--help" || maybeName === "-h") {
    printTopLevelHelp(io.stdout);
    return 0;
  }
  if (maybeName === "--version" || maybeName === "-V") {
    io.stdout.write(`${options.version ?? resolveVersion(io.cwd)}\n`);
    return 0;
  }

  let name = maybeName;
  let args = rest;
  if (name === undefined || name.startsWith("-")) {
    // "serve" is the default subcommand: no subcommand token at all, or a
    // bare option meant for it (e.g. a future `lkup --data-dir ...`).
    name = "serve";
    args = argv;
  }

  const command = findCommand(name);
  if (!command) {
    io.stderr.write(`${PROGRAM}: unknown command '${name}'\n\n`);
    printTopLevelHelp(io.stderr);
    return 2;
  }

  return command.run(args, io, options);
}
