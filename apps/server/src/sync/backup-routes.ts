// Backup endpoints (contracts §31; plan 5.3), admin only, the same gates as every admin route
// (`503 restoring`, the client version gate, a live session, role `admin`):
// - `PUT /api/admin/backup/target { path | null }`: the folder of the `full` copies (another disk,
//   a NAS, a USB drive). The server checks that it can create and remove a file there
//   (`400 path_not_writable { reason, detail? }`), then starts a copy. Answers the `backups`
//   object of `GET /api/admin/server`. Audit `backup_target_set { path }` / `backup_target_cleared`.
// - `POST /api/admin/backup/keys { passphrase }`: the `keys` file (`lkup-keys-<id>.lkupkeys`,
//   `backup/keys.ts`) as a download; records `keys_saved_at` and audits `keys_exported`.

import { type Context, Hono, type MiddlewareHandler } from "hono";
import {
  collectKeys,
  encryptKeys,
  KeysError,
  keysFileName,
  MIN_PASSPHRASE,
  passphraseProblem,
  recordKeysSaved,
} from "../backup/keys.ts";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { ClientIp } from "./account.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

export interface BackupRouteOptions {
  minClientVersion?: string;
  clientIp?: ClientIp;
}

/** Longest folder path accepted (Windows long paths included). */
const MAX_PATH = 4096;

export function registerBackupRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: BackupRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const guards: MiddlewareHandler<SyncEnv>[] = [
    async (c, next) => {
      if (runtime.restoring) return c.json({ error: "restoring" }, 503);
      await next();
    },
    clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION),
    requireSession(runtime),
    async (c, next) => {
      if (c.get("session").role !== "admin") return c.json({ error: "forbidden" }, 403);
      await next();
    },
  ];
  r.use("/api/admin/backup/*", ...guards);
  const audit = (
    c: Context<SyncEnv>,
    what: "backup_target_set" | "backup_target_cleared" | "keys_exported",
    detail: Record<string, unknown>,
  ) => {
    const session = c.get("session");
    runtime.audit({
      who: session.person_id,
      what,
      node: session.node_id,
      ip: opts.clientIp?.(c) ?? null,
      detail,
    });
  };

  r.put("/api/admin/backup/target", async (c) => {
    const body = await readJson(c);
    if (!body || !("path" in body)) return c.json({ error: "invalid" }, 400);
    const raw = body.path;
    if (raw !== null && typeof raw !== "string") return c.json({ error: "invalid" }, 400);
    const path = typeof raw === "string" ? raw.trim() : null;
    if (path !== null && (path === "" || path.length > MAX_PATH)) {
      return c.json({ error: "invalid" }, 400);
    }
    const res = runtime.backups.setTarget(path);
    if (!res.ok) {
      const { reason, detail } = res;
      return c.json(
        detail
          ? { error: "path_not_writable", reason, detail }
          : { error: "path_not_writable", reason },
        400,
      );
    }
    if (path === null) {
      audit(c, "backup_target_cleared", {});
    } else {
      audit(c, "backup_target_set", { path: runtime.backups.target });
      // The first copy right away, so the page shows its result (or its error) within a minute.
      void runtime.backups.runNow({ forceCopy: true }).catch(() => undefined);
    }
    return c.json(runtime.backups.status());
  });

  r.post("/api/admin/backup/keys", async (c) => {
    const body = await readJson(c);
    if (!body || typeof body.passphrase !== "string") return c.json({ error: "invalid" }, 400);
    const problem = passphraseProblem(body.passphrase);
    if (problem) return c.json({ error: problem, min_length: MIN_PASSPHRASE }, 400);
    const now = runtime.now();
    let text: string;
    try {
      const payload = collectKeys(runtime.dataDir, runtime.instanceId, runtime.db, now);
      text = await encryptKeys(payload, body.passphrase);
    } catch (err) {
      if (err instanceof KeysError && err.code === "keys_missing") {
        return c.json({ error: "keys_missing", missing: err.missing }, 409);
      }
      throw err;
    }
    recordKeysSaved(runtime.db, now);
    const file = keysFileName(runtime.instanceId);
    audit(c, "keys_exported", { file });
    c.header("Content-Type", "application/octet-stream");
    c.header("Content-Disposition", `attachment; filename="${file}"`);
    c.header("Cache-Control", "no-store");
    return c.body(text);
  });

  app.route("/", r);
}
