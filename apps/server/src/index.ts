// @lkup/server entry point (plan 5.1; docs/PHASE1_CONTRACTS.md §14): the compiled binary is the
// `lkup` CLI with `serve` wired to this server. `lkup-server-<target> serve|status|version|--help`
// all work; no subcommand means `serve`. The server itself lives in serve.ts, the testable
// application in app.ts.

import { runCli, terminalLineReader, terminalSecretReader } from "@lkup/cli";
import { installFileLogging, isServeInvocation } from "./app-group-log.ts";
import { runBackup, runRestoreKeys } from "./backup/cli.ts";
import { runDemo } from "./demo/cli.ts";
import { runResetSecondFactor } from "./second-factor-cli.ts";
import { startServer } from "./serve.ts";
import { createSetupClient } from "./setup-cli.ts";
import { resolveVersion } from "./version.ts";

async function main(): Promise<number> {
  // Contracts §111: the Mac App Store helper (`LKUP_APP_GROUP`) has no shell redirect, so `serve`
  // writes its log files in the app group container, console and the server's own lines alike.
  const argv = process.argv.slice(2);
  const fileLog = isServeInvocation(argv) ? installFileLogging(process.env) : undefined;
  const io = {
    stdout: fileLog?.stdout ?? process.stdout,
    stderr: fileLog?.stderr ?? process.stderr,
    env: process.env,
    cwd: process.cwd(),
    platform: process.platform,
    readSecret: terminalSecretReader(),
    readLine: terminalLineReader(),
    stdin: process.stdin,
  };
  // `version` is the embedded VERSION (a `--define` of the build), so the binary reports it even
  // where no VERSION file is reachable. `backup` and `restore-keys` run here (contracts §31),
  // and `demo` (contracts §33), `reset-second-factor` (contracts §121.9) and the client of
  // `setup` (contracts §197).
  return runCli(argv, io, {
    serve: startServer,
    version: resolveVersion(),
    backup: runBackup,
    restoreKeys: runRestoreKeys,
    demo: runDemo,
    resetSecondFactor: runResetSecondFactor,
    setupClient: createSetupClient,
  });
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`[lkup] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
