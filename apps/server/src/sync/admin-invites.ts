// Invite management for the Settings screens (plan 5.5, 5.8): list a person's invites and revoke
// one. Invites are server-only rows (`invite` table); `id` is the opaque `code_hash`, the code
// itself is never stored. Registered next to `registerAdminRoutes`; session role `admin` only.

import type { SqliteDriver } from "@lkup/schema";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { InviteRow } from "./auth.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";

/** One invite as the API lists it: `id` is the code hash (opaque, used for DELETE). */
export interface InviteSummary {
  id: string;
  person_id: string;
  created_at: number;
  expires_at: number;
  used_at: number | null;
  used_by_node: string | null;
}

/** Every invite, or one person's, newest first; expired and used ones included. */
export function listInvites(db: SqliteDriver, personId?: string): InviteRow[] {
  if (personId === undefined) {
    return db.all<InviteRow>("SELECT * FROM invite ORDER BY created_at DESC, code_hash");
  }
  return db.all<InviteRow>(
    "SELECT * FROM invite WHERE person_id = $person ORDER BY created_at DESC, code_hash",
    { person: personId },
  );
}

/** Removes the invite; false when no row had that hash. A used invite may go too. */
export function deleteInvite(db: SqliteDriver, codeHash: string): boolean {
  return db.run("DELETE FROM invite WHERE code_hash = $hash", { hash: codeHash }).changes > 0;
}

export function inviteSummary(row: InviteRow): InviteSummary {
  return {
    id: row.code_hash,
    person_id: row.person_id,
    created_at: row.created_at,
    expires_at: row.expires_at,
    used_at: row.used_at,
    used_by_node: row.used_by_node,
  };
}

const HASH = /^[0-9a-f]{64}$/;

export interface AdminInviteRouteOptions {
  /** Overrides `MIN_CLIENT_VERSION` (tests); the same gate as every other admin route (§7). */
  minClientVersion?: string;
  clientIp?: (c: Context) => string | null;
}

export function registerAdminInviteRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: AdminInviteRouteOptions = {},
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
  // Both spellings: Hono's `/x/*` also matches `/x`, but the bare path is the documented one.
  r.use("/api/admin/invites", ...guards);
  r.use("/api/admin/invites/*", ...guards);

  r.get("/api/admin/invites", (c) => {
    const personId = c.req.query("person_id");
    if (personId !== undefined && personId.length === 0) return c.json({ error: "invalid" }, 400);
    // An unused invite whose maker is removed pairs nobody (contracts §127.4, review2 N1): not offered.
    const open = (row: InviteRow) =>
      row.used_at !== null || !runtime.inviteMakerRemoved(row.created_by);
    return c.json({ invites: listInvites(runtime.db, personId).filter(open).map(inviteSummary) });
  });

  r.delete("/api/admin/invites/:id", (c) => {
    const id = c.req.param("id");
    if (!HASH.test(id) || !deleteInvite(runtime.db, id)) {
      return c.json({ error: "invite_not_found" }, 404);
    }
    const session = c.get("session");
    runtime.audit({
      who: session.person_id,
      what: "invite_deleted",
      node: session.node_id,
      ip: opts.clientIp?.(c) ?? null,
      detail: { invite_id: id },
    });
    return c.body(null, 204);
  });

  app.route("/", r);
}
