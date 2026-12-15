// `lkup reset-second-factor <login> [--data-dir <dir>]` (contracts §121.9; `CliOptions.resetSecondFactor`):
// the way back for the last administrator who lost the phone and the recovery codes — whoever has
// the server PC is above every factor. It works while the server runs: the server reads the factor's
// rows from the database at every use and caches none (WAL, `busy_timeout = 5000`), so its very
// next request sees nothing. The reset is written to `audit.db` (`second_factor_reset`, by `cli`);
// no email (the CLI has no mail queue — the audit is the record). Not during a restore: this is
// another process and cannot see the server's `restoring` flag, so a reset that lands between the
// restore's read of the live rows and its write of them is undone (contracts §121.13).

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CliIo, ResetSecondFactorRequest } from "@lkup/cli";
import { matchOwner, resolveCliDataDir } from "./backup/cli.ts";
import { openDatabase } from "./db/open.ts";
import { AUDIT_FILE, openAuditLog, recordAudit } from "./sync/audit.ts";
import { restoreMarkerExists, restoreUnfinishedMessage } from "./sync/restore-recovery.ts";
import { DB_FILE } from "./sync/runtime.ts";
import { SecondFactorStore } from "./sync/second-factor-store.ts";

interface Found {
  id: string;
  name: string;
  email: string | null;
}

function fail(io: CliIo, message: string): number {
  io.stderr.write(`lkup reset-second-factor: ${message}\n`);
  return 1;
}

/** `lkup reset-second-factor` (`CliOptions.resetSecondFactor`). */
export async function runResetSecondFactor(
  request: ResetSecondFactorRequest,
  io: CliIo,
): Promise<number> {
  const dataDir = resolveCliDataDir(request.dataDir, io);
  const dbPath = join(dataDir, DB_FILE);
  // Contracts §128.4: a restore was cut off; the next start decides which database lives. A reset now
  // could land in the file that is put back (or removed) a moment later.
  if (restoreMarkerExists(dataDir)) return fail(io, restoreUnfinishedMessage(dataDir));
  if (!existsSync(dbPath)) {
    return fail(
      io,
      `no LineKeeper Up database in ${dataDir} (${DB_FILE} is missing): pass --data-dir`,
    );
  }
  const wanted = request.login.trim().toLowerCase();
  if (wanted === "") return fail(io, "no login given");
  const auditPath = join(dataDir, AUDIT_FILE);
  const sidecars = [dbPath, auditPath].flatMap((p) => [`${p}-wal`, `${p}-shm`]);
  const db = await openDatabase(dbPath);
  try {
    // The live people the server knows: staff only (a contractor has no password), not deleted.
    const people = db.all<Found>(
      "SELECT id, name, email FROM person WHERE deleted_at IS NULL AND kind IS NULL ORDER BY created_at, id",
    );
    const byEmail = people.filter((p) => (p.email ?? "").trim().toLowerCase() === wanted);
    const byName = people.filter((p) => p.name.trim().toLowerCase() === wanted);
    const found = byEmail.length > 0 ? byEmail : byName;
    if (found.length === 0) return fail(io, `no person signs in as ${request.login.trim()}`);
    if (found.length > 1) {
      const list = found
        .map((p) => `${p.name}${p.email ? ` <${p.email}>` : ""} (${p.id})`)
        .join("; ");
      return fail(
        io,
        `${found.length} people sign in as ${request.login.trim()}: ${list}. Use the email of one of them.`,
      );
    }
    const [person] = found as [Found];
    const now = Date.now();
    const store = new SecondFactorStore({ db: () => db, now: () => now });
    if (!store.removeAll(person.id)) {
      io.stdout.write(`${person.name} has no two-step sign-in.\n`);
      return 0;
    }
    const audit = await openAuditLog(auditPath, db);
    try {
      recordAudit(audit, now, {
        what: "second_factor_reset",
        detail: { target: person.id, by: "cli" },
      });
    } finally {
      audit.close();
    }
    io.stdout.write(
      `Two-step sign-in is reset for ${person.name}. They sign in with their password and set it up again.\n`,
    );
    return 0;
  } finally {
    db.close();
    matchOwner(dataDir, sidecars);
  }
}
