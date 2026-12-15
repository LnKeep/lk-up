// `lkup backup --profile snapshot|full|keys` and `lkup restore-keys` (contracts §31) — what the
// server binary hands `runCli` (`CliOptions.backup`, `.restoreKeys`). They work on a data
// directory without a running server, with the same code as the server's own tasks: the nightly
// snapshot (`auto-<iso>.db` + manifest, 14 kept), the copy into a folder, the keys file.
//
// Run as root on Linux (sudo), the files a command creates in the data directory are handed to
// the directory's owner (the `lkup` service user), so the service can still open them.

import {
  accessSync,
  chownSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { BackupRequest, CliIo, RestoreKeysRequest } from "@lkup/cli";
import { SCHEMA_VERSION, type SqliteDriver } from "@lkup/schema";
import { resolveDataDir } from "../config.ts";
import { openDatabase, readMeta } from "../db/open.ts";
import { runningServerPid } from "../pidfile.ts";
import { AUDIT_FILE, recordAudit } from "../sync/audit.ts";
import { Projection } from "../sync/persist.ts";
import { restoreMarkerExists, restoreUnfinishedMessage } from "../sync/restore-recovery.ts";
import { DB_FILE } from "../sync/runtime.ts";
import { resolveVersion } from "../version.ts";
import { copyBackups } from "./copier.ts";
import { writeFileAtomic } from "./files.ts";
import {
  collectKeys,
  dataDirInstance,
  decryptKeys,
  encryptKeys,
  installKeys,
  installServerSecrets,
  KeysError,
  keysFileName,
  MIN_PASSPHRASE,
  passphraseProblem,
  recordKeysSaved,
} from "./keys.ts";
import { copyLockPath, tryCopyLock } from "./lock.ts";
import { FRESH_MS } from "./schedule.ts";
import { checkTarget, readBackupState, writeBackupState } from "./service.ts";
import {
  AUTO_PREFIX,
  isoStamp,
  KEEP_AUTO,
  manifestPath,
  newestSnapshot,
  pruneAutoSnapshots,
  vacuumInto,
  writeSnapshotManifest,
} from "./snapshots.ts";

/** Where an installer puts the data directory (installers/windows, installers/linux, apps/mac). */
export function installedDataDir(platform: string, env: CliIo["env"], home: string): string {
  if (platform === "win32")
    return join(env.ProgramData ?? env.PROGRAMDATA ?? "C:\\ProgramData", "LineKeeper Up");
  if (platform === "darwin") return join(home, "Library", "Application Support", "lkup");
  return "/var/lib/lkup";
}

/**
 * `--data-dir`, else `LKUP_DATA_DIR`, else the installed server's data directory when it holds a
 * server (`config.json`), else what `lkup serve` would pick here.
 */
export function resolveCliDataDir(
  explicit: string | undefined,
  io: Pick<CliIo, "env" | "cwd" | "platform">,
  deps: {
    home?: string;
    exists?: (path: string) => boolean;
    isWritable?: (dir: string) => boolean;
  } = {},
): string {
  if (explicit !== undefined) return resolve(io.cwd, explicit);
  const fromEnv = io.env.LKUP_DATA_DIR;
  if (fromEnv !== undefined && fromEnv.trim() !== "") return resolve(io.cwd, fromEnv.trim());
  const platform = (io.platform ?? process.platform) as NodeJS.Platform;
  const home = deps.home ?? homedir();
  const exists = deps.exists ?? existsSync;
  const installed = installedDataDir(platform, io.env, home);
  if (exists(join(installed, "config.json"))) return installed;
  return resolveDataDir(undefined, {
    cwd: io.cwd,
    platform,
    home,
    isWritable:
      deps.isWritable ??
      ((dir) => {
        try {
          accessSync(dir, constants.W_OK);
          return true;
        } catch {
          return false;
        }
      }),
  });
}

function say(io: CliIo, line: string): void {
  io.stdout.write(`${line}\n`);
}

function fail(io: CliIo, command: string, message: string): number {
  io.stderr.write(`lkup ${command}: ${message}\n`);
  return 1;
}

/**
 * Root on Linux or macOS: gives what a command created in the data directory to the directory's
 * owner (the service user), so the service can still open its database and read its keys.
 */
export function matchOwner(dataDir: string, paths: readonly string[]): void {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return;
  let uid: number;
  let gid: number;
  try {
    ({ uid, gid } = statSync(dataDir));
  } catch {
    return;
  }
  if (uid === 0) return;
  const give = (path: string): void => {
    try {
      chownSync(path, uid, gid);
      if (statSync(path).isDirectory()) {
        for (const entry of readdirSync(path)) give(join(path, entry));
      }
    } catch {
      // Not there (a -wal that was never created): nothing to give.
    }
  };
  for (const path of paths) give(path);
}

/** The files SQLite may leave beside a database a command opened. */
function sqliteSidecars(path: string): string[] {
  return [`${path}-wal`, `${path}-shm`, `${path}-journal`];
}

interface ServerDir {
  dataDir: string;
  instanceId: string;
}

function openServerDir(
  io: CliIo,
  command: string,
  explicit: string | undefined,
): ServerDir | number {
  const dataDir = resolveCliDataDir(explicit, io);
  // Contracts §128.4: every `lkup backup` profile opens `lkup.db`; a restore was cut off, so which file lives is not settled.
  if (restoreMarkerExists(dataDir)) return fail(io, command, restoreUnfinishedMessage(dataDir));
  const instanceId = dataDirInstance(dataDir);
  if (instanceId === null) {
    return fail(
      io,
      command,
      `no LineKeeper Up server in ${dataDir} (config.json is missing): pass --data-dir`,
    );
  }
  say(io, `Data directory: ${dataDir} (instance ${instanceId})`);
  return { dataDir, instanceId };
}

/** The nightly snapshot, taken by hand: `auto-<iso>.db` + its manifest, then the 14 kept. */
async function takeSnapshot(io: CliIo, dir: ServerDir, now: number): Promise<string | number> {
  const dbPath = join(dir.dataDir, DB_FILE);
  if (!existsSync(dbPath)) return fail(io, "backup", `no database in ${dir.dataDir} (${DB_FILE})`);
  const snapshotDir = join(dir.dataDir, "backups", "snapshots");
  const file = join(snapshotDir, `${AUTO_PREFIX}${isoStamp(now)}.db`);
  let epoch = "";
  let seqHigh = 0;
  const db = await openDatabase(dbPath, { readonly: true });
  try {
    epoch =
      db.get<{ id: string }>("SELECT id FROM epochs ORDER BY created_at DESC, id DESC LIMIT 1")
        ?.id ?? "";
    seqHigh = epoch === "" ? 0 : new Projection(db).seqHighOf(epoch);
    mkdirSync(snapshotDir, { recursive: true });
    vacuumInto((path) => db.run("VACUUM INTO $file", { file: path }), file);
  } finally {
    db.close();
  }
  await writeSnapshotManifest(file, {
    created_at: new Date(now).toISOString(),
    instance_id: dir.instanceId,
    epoch,
    seq_high: seqHigh,
    schema_version: SCHEMA_VERSION,
    server_version: resolveVersion(),
  });
  const pruned = pruneAutoSnapshots(snapshotDir, KEEP_AUTO);
  matchOwner(dir.dataDir, [file, manifestPath(file), ...sqliteSidecars(dbPath)]);
  say(io, `Snapshot written: ${file} (epoch ${epoch}, seq_high ${seqHigh})`);
  if (pruned.length > 0) say(io, `Older nightly snapshots removed: ${pruned.join(", ")}`);
  return file;
}

/** `lkup backup --profile snapshot|full|keys` (`CliOptions.backup`). */
export async function runBackup(request: BackupRequest, io: CliIo): Promise<number> {
  const dir = openServerDir(io, "backup", request.dataDir);
  if (typeof dir === "number") return dir;
  const now = Date.now();
  if (request.profile === "snapshot") {
    const taken = await takeSnapshot(io, dir, now);
    return typeof taken === "number" ? taken : 0;
  }
  if (request.profile === "full") return runFull(request, io, dir, now);
  return runKeys(request, io, dir, now);
}

async function runFull(
  request: BackupRequest,
  io: CliIo,
  dir: ServerDir,
  now: number,
): Promise<number> {
  const state = readBackupState(dir.dataDir);
  const target = request.to !== undefined ? resolve(io.cwd, request.to) : state.target;
  if (target === null) {
    return fail(
      io,
      "backup",
      "no copy folder: pass --to <folder>, or set one in Settings → Server",
    );
  }
  const problem = checkTarget(target, dir.dataDir);
  if (problem) {
    return fail(
      io,
      "backup",
      `cannot copy to ${target}: ${problem.reason}${problem.detail ? ` (${problem.detail})` : ""}`,
    );
  }
  const newest = newestSnapshot(join(dir.dataDir, "backups", "snapshots"));
  if (newest === null || now - newest.at >= FRESH_MS) {
    const taken = await takeSnapshot(io, dir, now);
    if (typeof taken === "number") return taken;
  }
  const release = await tryCopyLock(copyLockPath(dir.dataDir));
  if (!release)
    return fail(
      io,
      "backup",
      "another copy is running (the server or the macOS app); try again later",
    );
  const auditPath = join(dir.dataDir, AUDIT_FILE);
  try {
    const report = await copyBackups({
      dataDir: dir.dataDir,
      target,
      instanceId: dir.instanceId,
      now,
      vacuumAudit: async (path) => {
        const audit = await openDatabase(auditPath, { readonly: true });
        try {
          audit.run("VACUUM INTO $file", { file: path });
        } finally {
          audit.close();
        }
      },
    });
    if (target === state.target) {
      writeBackupState(dir.dataDir, {
        ...readBackupState(dir.dataDir),
        last_copy_at: Date.now(),
        last_copy_attempt_at: now,
        last_copy_error: null,
      });
    }
    say(
      io,
      `Copied to ${report.destination}: +${report.snapshots_copied.length} snapshot(s), -${report.snapshots_removed.length}, ${report.journal_files_copied} journal file(s), audit log ${report.audit_copied ? "copied" : "unchanged"}, ${report.blobs_copied} of ${report.blobs_total} attachment(s), ${report.bytes_copied} bytes`,
    );
    return 0;
  } catch (err) {
    return fail(io, "backup", err instanceof Error ? err.message : String(err));
  } finally {
    release();
    matchOwner(dir.dataDir, [
      copyLockPath(dir.dataDir),
      join(dir.dataDir, "backups", "state.json"),
      ...sqliteSidecars(auditPath),
    ]);
  }
}

async function runKeys(
  request: BackupRequest,
  io: CliIo,
  dir: ServerDir,
  now: number,
): Promise<number> {
  const passphrase = request.passphrase ?? "";
  if (passphraseProblem(passphrase)) {
    return fail(io, "backup", `the passphrase needs ${MIN_PASSPHRASE} characters or more`);
  }
  const dbPath = join(dir.dataDir, DB_FILE);
  let db: SqliteDriver | null = null;
  let text: string;
  try {
    db = existsSync(dbPath) ? await openDatabase(dbPath, { readonly: true }) : null;
    text = await encryptKeys(collectKeys(dir.dataDir, dir.instanceId, db, now), passphrase);
  } catch (err) {
    return fail(io, "backup", err instanceof Error ? err.message : String(err));
  } finally {
    db?.close();
  }
  const out =
    request.to !== undefined
      ? resolve(io.cwd, request.to)
      : join(io.cwd, keysFileName(dir.instanceId));
  try {
    writeFileAtomic(out, text, 0o600);
  } catch (err) {
    return fail(
      io,
      "backup",
      `could not write ${out}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  // Best effort, like the page's: when the keys were saved (Settings → Server stops asking) and
  // who did it (the audit log).
  try {
    if (existsSync(dbPath)) {
      const rw = await openDatabase(dbPath);
      try {
        recordKeysSaved(rw, now);
      } finally {
        rw.close();
      }
    }
    const auditPath = join(dir.dataDir, AUDIT_FILE);
    if (existsSync(auditPath)) {
      const audit = await openDatabase(auditPath);
      try {
        recordAudit(audit, now, {
          what: "keys_exported",
          detail: { file: keysFileName(dir.instanceId), via: "cli" },
        });
      } finally {
        audit.close();
      }
    }
  } catch (err) {
    io.stderr.write(
      `lkup backup: the keys file is written, but the server could not record it: ${String(err)}\n`,
    );
  } finally {
    matchOwner(dir.dataDir, [
      ...sqliteSidecars(dbPath),
      ...sqliteSidecars(join(dir.dataDir, AUDIT_FILE)),
    ]);
  }
  say(io, `Recovery keys written to ${out}.`);
  say(io, "Store this file away from this PC. Without its passphrase it cannot be opened.");
  return 0;
}

/** `lkup restore-keys <file> [--data-dir] [--force]` (`CliOptions.restoreKeys`). */
export async function runRestoreKeys(request: RestoreKeysRequest, io: CliIo): Promise<number> {
  const command = "restore-keys";
  const dataDir = resolveCliDataDir(request.dataDir, io);
  const pid = runningServerPid(dataDir);
  if (pid !== null) {
    return fail(
      io,
      command,
      `the server is running on ${dataDir} (pid ${pid}): stop it first (if it is not running, delete ${join(dataDir, "server.pid")})`,
    );
  }
  // Contracts §128.4: a restore was cut off; the next start settles which database lives.
  if (restoreMarkerExists(dataDir)) {
    return fail(io, command, restoreUnfinishedMessage(dataDir));
  }
  let text: string;
  const file = resolve(io.cwd, request.file);
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    return fail(
      io,
      command,
      `cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let payload: Awaited<ReturnType<typeof decryptKeys>>;
  try {
    payload = await decryptKeys(text, request.passphrase);
  } catch (err) {
    if (err instanceof KeysError) {
      return fail(
        io,
        command,
        err.code === "bad_passphrase" ? "wrong passphrase: the file did not open" : err.message,
      );
    }
    throw err;
  }
  const now = Date.now();
  const result = installKeys(payload, dataDir, { force: request.force, now });
  if ("error" in result) {
    return fail(
      io,
      command,
      `${dataDir} holds the keys of another instance (${result.current}); the file is for ${payload.instance_id}. Add --force to replace them (they are moved aside, not deleted).`,
    );
  }
  say(io, `Data directory: ${dataDir}`);
  say(
    io,
    result.written.length > 0
      ? `Keys of instance ${payload.instance_id} restored: ${result.written.join(", ")}.`
      : `The keys of instance ${payload.instance_id} were already in place.`,
  );
  if (result.movedAside) say(io, `The keys they replaced were moved to ${result.movedAside}.`);
  const dbPath = join(dataDir, DB_FILE);
  const owned = [
    ...result.written.map((name) => join(dataDir, name)),
    ...(result.movedAside ? [result.movedAside] : []),
  ];
  if (existsSync(dbPath) && payload.server_secrets.length > 0) {
    try {
      const db = await openDatabase(dbPath);
      try {
        if (readMeta(db, "instance_id") === payload.instance_id) {
          const n = installServerSecrets(db, payload);
          say(io, `${n} server secret(s) restored into ${DB_FILE}.`);
        } else {
          say(
            io,
            `${DB_FILE} belongs to another instance: its secrets come back with the snapshot you restore.`,
          );
        }
      } finally {
        db.close();
      }
    } catch (err) {
      io.stderr.write(`lkup ${command}: the server secrets were not restored: ${String(err)}\n`);
    }
    owned.push(...sqliteSidecars(dbPath));
  }
  matchOwner(dataDir, owned);
  say(
    io,
    "Next: start the server. If this PC is new, trust its certificate again (the /trust page, or",
  );
  say(
    io,
    "on Windows: certutil -addstore Root ca.crt), then restore the newest snapshot in Settings → Server.",
  );
  if (result.replacedInstance) {
    say(
      io,
      `lkup.db still holds instance ${result.replacedInstance}'s data until you restore a snapshot.`,
    );
  }
  return 0;
}
