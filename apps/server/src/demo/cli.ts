// `lkup demo [--data-dir] [--seed]` (contracts §33) — what the server binary hands `runCli`
// (`CliOptions.demo`). Against a stopped server: bootstraps the data directory when it is new (the
// same first run as `lkup serve`), opens the runtime with its timers off, seeds the demo plant and
// prints the invites, then closes (the journal is exported on close).

import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { CliIo, DemoRequest } from "@lkup/cli";
import { exportPublicKeyB64 } from "@lkup/sync";
import { matchOwner, resolveCliDataDir } from "../backup/cli.ts";
import { bootstrap } from "../bootstrap.ts";
import { ConfigError, parseFirstInvite } from "../config.ts";
import { runningServerPid } from "../pidfile.ts";
import { serverPolicies } from "../sync/policies.ts";
import { SyncRuntime } from "../sync/runtime.ts";
import { DemoError, demoSummary, seedDemoPlant } from "./seed.ts";

function fail(io: CliIo, message: string): number {
  io.stderr.write(`lkup demo: ${message}\n`);
  return 1;
}

/** `lkup demo` (`CliOptions.demo`). */
export async function runDemo(request: DemoRequest, io: CliIo): Promise<number> {
  const dataDir = resolveCliDataDir(request.dataDir, io);
  const pid = runningServerPid(dataDir);
  if (pid !== null) {
    return fail(
      io,
      `the server is running on ${dataDir} (pid ${pid}): stop it first, or start it with LKUP_DEMO=1 on a new data directory (if it is not running, delete ${join(dataDir, "server.pid")})`,
    );
  }
  let firstInvite: string | undefined;
  try {
    firstInvite = parseFirstInvite(io.env.LKUP_FIRST_INVITE?.trim() || undefined);
  } catch (err) {
    if (err instanceof ConfigError) return fail(io, err.message);
    throw err;
  }
  const log = (message: string): void => {
    io.stdout.write(`[lkup] ${message}\n`);
  };
  log(`data dir ${dataDir}`);
  const boot = await bootstrap(dataDir, { log });
  const keys = boot.instanceKeys;
  const runtime = await SyncRuntime.open({
    dataDir,
    instanceId: boot.instanceId,
    instanceKey: {
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      publicKeyB64: await exportPublicKeyB64(keys.publicKey),
    },
    policies: serverPolicies(),
    legacyEpoch: boot.legacyEpoch,
    firstInvite,
    log,
    // No timers: the command runs, then closes; the server's tasks run when it starts.
    journalIntervalMs: 0,
    retentionIntervalMs: 0,
    pmIntervalMs: 0,
    notify: { telegramPoll: false, overdueIntervalMs: 0 },
    backups: { intervalMs: 0 },
  });
  let code = 0;
  try {
    const result = await seedDemoPlant(runtime, { seed: request.seed, log });
    if (result.status === "already_seeded") {
      log("the demo plant is already there; nothing to do");
    } else {
      for (const line of demoSummary(result)) log(line);
      log(`start the server on it: LKUP_DATA_DIR="${dataDir}" lkup serve`);
    }
  } catch (err) {
    if (!(err instanceof DemoError)) throw err;
    code = fail(io, err.message);
  } finally {
    // The PM generator restarts after the seeding and may be running: let it finish first.
    await runtime.pm.settled();
    await runtime.notifier.idle();
    runtime.close();
    // Run as root on Linux, what was written belongs to the service user again.
    matchOwner(
      dataDir,
      readdirSync(dataDir).map((name) => join(dataDir, name)),
    );
  }
  return code;
}
