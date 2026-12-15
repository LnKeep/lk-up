import type { CliIo } from "./io.ts";

/** Exit 2: bad arguments. Always paired with the command's usage line. */
export function usageError(io: CliIo, usage: string, message: string): number {
  io.stderr.write(`Error: ${message}\n\nUsage: ${usage}\n`);
  return 2;
}

/** Exit 0: --help was asked for explicitly. */
export function printHelp(
  io: CliIo,
  name: string,
  summary: string,
  usage: string,
  body: string,
): number {
  io.stdout.write(`lkup ${name} — ${summary}\n\nUsage: ${usage}\n\n${body}\n`);
  return 0;
}

/**
 * Exit 2: the command's contract is documented but phase 0 does not carry it
 * out yet. `body` is the same contract text --help would show.
 */
export function notImplemented(io: CliIo, name: string, body: string): number {
  io.stderr.write(`${body}\n\ncmms ${name}: not implemented in phase 0.\n`);
  return 2;
}
