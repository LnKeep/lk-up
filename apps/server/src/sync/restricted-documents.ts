// Restricted documents (contracts §50; plan 4.2 phase 3, 5.5, 5.10, 5.11; plan 4.3 item 11): a
// document with `access_class: restricted` lives on the server only — never in a replica, the
// document cache or `/blobs`. Admins open every one of the org; a technician or a manager of its
// site with a live `document_grant` opens it; an operator never. Every open and every refusal of
// a file is audited. The admin creates one, uploads its revisions, changes its access and keeps
// its grants through `/api/admin/documents…` (instance-signed ops through the authority, §18);
// everyone else reads it through `/api/documents/restricted…` (`Cache-Control: no-store`).

import { createHash } from "node:crypto";
import {
  type Actor,
  canOpenRestricted,
  DOCUMENT_DESCRIPTION_MAX,
  DOCUMENT_FILE_NAME_MAX,
  DOCUMENT_KINDS,
  DOCUMENT_LABEL_MAX,
  DOCUMENT_NOTE_MAX,
  type DocumentKind,
  type Row,
  roleAt,
  type SqliteDriver,
  siteRoleGroups,
  ulid,
} from "@lkup/schema";
import type { AppendRow, EditableState } from "@lkup/sync";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { ClientIp } from "./account.ts";
import type { AuditWhat } from "./audit.ts";
import { insertBlobRow, tooLargeBody } from "./blobs.ts";
import { documentType } from "./file-type.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { InstanceWrite, SessionCtx, SyncRuntime } from "./runtime.ts";
import { matrixActor, sessionActor } from "./session-actor.ts";

export interface RestrictedDocumentRouteOptions {
  /** Oldest client accepted (contracts §7); default `MIN_CLIENT_VERSION`. */
  minClientVersion?: string;
  clientIp?: ClientIp;
}

/** A multipart body may carry this much besides the file (field names, boundaries, label, note). */
const MULTIPART_OVERHEAD = 64 * 1024;
const TITLE_MAX = 200;

// ----- rows ---------------------------------------------------------------------------------

/** One row of the server-only `document_grant` table (migration 0016). */
export interface GrantRow {
  id: string;
  document_id: string;
  person_id: string;
  granted_by: string;
  granted_at: number;
  revoked_by: string | null;
  revoked_at: number | null;
}

export function grantsOfDocument(db: SqliteDriver, documentId: string): GrantRow[] {
  return db.all<GrantRow>(
    "SELECT * FROM document_grant WHERE document_id = $document_id ORDER BY granted_at, id",
    { document_id: documentId },
  );
}

function liveGrantsOfPerson(db: SqliteDriver, personId: string): GrantRow[] {
  return db.all<GrantRow>(
    "SELECT * FROM document_grant WHERE person_id = $person_id AND revoked_at IS NULL",
    { person_id: personId },
  );
}

function liveGrant(db: SqliteDriver, documentId: string, personId: string): GrantRow | undefined {
  return db.get<GrantRow>(
    "SELECT * FROM document_grant WHERE document_id = $document_id AND person_id = $person_id AND revoked_at IS NULL",
    { document_id: documentId, person_id: personId },
  );
}

/** One restricted document as `GET /api/documents/restricted` lists it (contracts §50). */
export interface RestrictedDocumentBody {
  id: string;
  site_id: string;
  title: string;
  kind: string;
  description: string | null;
  access_class: "restricted";
  current_revision: {
    id: string;
    file_name: string;
    mime: string;
    size: number;
    label: string | null;
    at: number;
  } | null;
  revisions: number;
  updated_at: number;
  /** Admins only: the live grants. */
  grants?: Array<{ person_id: string; name: string; granted_by: string; granted_at: number }>;
}

/** One revision of `GET /api/documents/restricted/:id`, newest first. */
export interface RestrictedRevisionBody {
  id: string;
  file_name: string;
  mime: string;
  size: number;
  label: string | null;
  note: string | null;
  by: string;
  at: number;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => (typeof v === "number" ? v : 0);

function asRow(state: EditableState): Row {
  return { id: state.entity_id, ...state.fields };
}

function isRestricted(state: EditableState | undefined): state is EditableState {
  return state?.fields.access_class === "restricted";
}

function documentState(runtime: SyncRuntime, id: string): EditableState | undefined {
  const state = runtime.authority.store.get("document", id);
  return state?.cls === "editable" && !state.fields.deleted_at ? state : undefined;
}

/** Live (not retracted) revisions of a document, newest first (by `at`, then the op's clock). */
function liveRevisions(runtime: SyncRuntime, documentId: string): AppendRow[] {
  const out: AppendRow[] = [];
  for (const row of runtime.authority.store.rows.values()) {
    if (row.entity !== "document_revision" || row.retracted_by !== null) continue;
    if (row.fields.document_id === documentId) out.push(row);
  }
  return out.sort(
    (a, b) => num(b.fields.at) - num(a.fields.at) || (a.hlc < b.hlc ? 1 : a.hlc > b.hlc ? -1 : 0),
  );
}

/** The revision a document opens with: the one it names when live, else the newest live one. */
function currentRevision(doc: EditableState, revisions: readonly AppendRow[]): AppendRow | null {
  const named = str(doc.fields.current_revision_id);
  return revisions.find((r) => r.entity_id === named) ?? revisions[0] ?? null;
}

function personName(runtime: SyncRuntime, personId: string): string {
  const state = runtime.authority.store.get("person", personId);
  return (state?.cls === "editable" ? str(state.fields.name) : null) ?? "";
}

function documentBody(
  runtime: SyncRuntime,
  doc: EditableState,
  revisions: readonly AppendRow[],
  withGrants: boolean,
): RestrictedDocumentBody {
  const current = currentRevision(doc, revisions);
  const body: RestrictedDocumentBody = {
    id: doc.entity_id,
    site_id: str(doc.fields.site_id) ?? "",
    title: str(doc.fields.title) ?? "",
    kind: str(doc.fields.kind) ?? "manual",
    description: str(doc.fields.description),
    access_class: "restricted",
    current_revision: current
      ? {
          id: current.entity_id,
          file_name: str(current.fields.file_name) ?? "",
          mime: str(current.fields.mime) ?? "application/octet-stream",
          size: num(current.fields.size),
          label: str(current.fields.label),
          at: num(current.fields.at),
        }
      : null,
    revisions: revisions.length,
    updated_at: num(doc.fields.updated_at),
  };
  if (withGrants) {
    body.grants = grantsOfDocument(runtime.db, doc.entity_id)
      .filter((g) => g.revoked_at === null)
      .map((g) => ({
        person_id: g.person_id,
        name: personName(runtime, g.person_id),
        granted_by: g.granted_by,
        granted_at: g.granted_at,
      }));
  }
  return body;
}

function revisionBody(row: AppendRow): RestrictedRevisionBody {
  return {
    id: row.entity_id,
    file_name: str(row.fields.file_name) ?? "",
    mime: str(row.fields.mime) ?? "application/octet-stream",
    size: num(row.fields.size),
    label: str(row.fields.label),
    note: str(row.fields.note),
    by: str(row.fields.by) ?? "",
    at: num(row.fields.at),
  };
}

function actorOf(session: SessionCtx): Actor | null {
  return sessionActor(session);
}

/** Roles that may open a restricted document with a grant, besides admins (contracts §50). */
const OPENS: ReadonlySet<string> = new Set(["technician", "manager", "admin"]);

/**
 * Contracts §68.2: whether the person may open restricted documents at some site — the gate
 * before anything is looked up (an operator or a viewer everywhere is refused, as an operator
 * was before).
 */
function opensSomewhere(actor: Actor): boolean {
  return siteRoleGroups(actor).some((g) => OPENS.has(g.role));
}

/** `inline; filename="…"; filename*=UTF-8''…` — an ASCII fallback beside the exact name. */
export function contentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "file";
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

// ----- the access decision -------------------------------------------------------------------

type Refusal = "operator" | "viewer" | "no_role" | "other_site" | "role_at_site" | "no_grant";

type Access =
  | { ok: true; doc: EditableState; admin: boolean }
  | { ok: false; status: 403 | 404; reason: Refusal | null };

/**
 * Who opens what (contracts §50): operators (and people without a membership) are refused
 * before anything is looked up; a document that is not restricted, deleted or unknown is 404;
 * another site's is 404 for non-admins; no live grant is 403. The pure rule is
 * `canOpenRestricted`; this adds the status codes and the audit reasons.
 */
function decide(runtime: SyncRuntime, session: SessionCtx, documentId: string): Access {
  if (session.role === "operator") return { ok: false, status: 403, reason: "operator" };
  const actor = actorOf(session);
  if (!actor) return { ok: false, status: 403, reason: "no_role" };
  if (!opensSomewhere(actor)) {
    return { ok: false, status: 403, reason: session.role === "viewer" ? "viewer" : "operator" };
  }
  const doc = documentState(runtime, documentId);
  if (!isRestricted(doc)) return { ok: false, status: 404, reason: null };
  if (actor.role === "admin") return { ok: true, doc, admin: true };
  if (!actor.site_ids.includes(str(doc.fields.site_id) ?? "")) {
    return { ok: false, status: 404, reason: "other_site" };
  }
  // Contracts §68.2: the role at the document's site (a viewer or an operator there: 403).
  if (!OPENS.has(roleAt(actor, doc.fields.site_id) ?? "")) {
    return { ok: false, status: 403, reason: "role_at_site" };
  }
  const grants = grantsOfDocument(runtime.db, documentId) as unknown as Row[];
  if (!canOpenRestricted(actor, asRow(doc), grants)) {
    return { ok: false, status: 403, reason: "no_grant" };
  }
  return { ok: true, doc, admin: false };
}

function refusalResponse(c: Context, status: 403 | 404): Response {
  return status === 403 ? c.json({ error: "forbidden" }, 403) : c.json({ error: "not_found" }, 404);
}

// ----- request helpers -----------------------------------------------------------------------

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

function isMultipart(c: Context): boolean {
  return (c.req.header("content-type") ?? "").toLowerCase().startsWith("multipart/form-data");
}

/** Contracts §74.1: a declared body larger than the org's file limit plus the multipart overhead. */
function declaredTooLarge(c: Context, maxBytes: number): boolean {
  const declared = Number(c.req.header("content-length") ?? "0");
  return Number.isFinite(declared) && declared > maxBytes + MULTIPART_OVERHEAD;
}

/** The fields of a multipart body (strings) and its `file` part, or null when unreadable. */
async function readMultipart(
  c: Context,
): Promise<{ fields: Record<string, string>; file: File | null } | null> {
  let parsed: Record<string, string | File | (string | File)[]>;
  try {
    parsed = await c.req.parseBody();
  } catch {
    return null;
  }
  const fields: Record<string, string> = {};
  let file: File | null = null;
  for (const [key, value] of Object.entries(parsed)) {
    if (Array.isArray(value)) return null;
    if (typeof value === "string") fields[key] = value;
    else if (key === "file") file = value;
  }
  return { fields, file };
}

/** Trimmed text of 1…max characters; `undefined` when absent; null when invalid. */
function text(value: unknown, max: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t.length >= 1 && t.length <= max ? t : null;
}

/** Optional trimmed text: empty = null (cleared); too long or not a string = invalid. */
function optionalText(value: unknown, max: number): { ok: true; value: string | null } | null {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string") return null;
  const t = value.trim();
  if (t.length > max) return null;
  return { ok: true, value: t === "" ? null : t };
}

function isKind(value: unknown): value is DocumentKind {
  return typeof value === "string" && (DOCUMENT_KINDS as readonly string[]).includes(value);
}

interface FilePart {
  sha: string;
  file_name: string;
  mime: string;
  size: number;
}

/** Hashes and files the bytes like every blob (`blobs/<sha[0..2]>/<sha>`, a `blobs` row). */
async function storeFile(
  runtime: SyncRuntime,
  file: File,
  createdBy: string,
  maxBytes: number,
): Promise<FilePart | "too_large" | "invalid"> {
  if (file.size > maxBytes) return "too_large";
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength > maxBytes) return "too_large";
  const name = file.name.trim().slice(0, DOCUMENT_FILE_NAME_MAX) || "file";
  const mime = documentType(file.type, file.name, bytes).slice(0, 255);
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (!runtime.blobs.has(sha)) runtime.blobs.writeChunk(sha, 0, bytes);
  const done = await runtime.blobs.complete(sha, bytes.byteLength, maxBytes);
  if (!done.ok) return done.error === "too_large" ? "too_large" : "invalid";
  insertBlobRow(runtime.db, {
    sha256: sha,
    size: bytes.byteLength,
    mime,
    created_at: runtime.now(),
    created_by: createdBy,
  });
  return { sha, file_name: name, mime, size: bytes.byteLength };
}

/** The revision append and the pointer update that make a stored file a document's current one. */
function revisionWrites(
  documentId: string,
  revisionId: string,
  part: FilePart,
  meta: { label: string | null; note: string | null; by: string; at: number },
): InstanceWrite[] {
  const payload: Record<string, unknown> = {
    document_id: documentId,
    blob_sha: part.sha,
    file_name: part.file_name,
    mime: part.mime,
    size: part.size,
    by: meta.by,
    at: meta.at,
  };
  if (meta.label !== null) payload.label = meta.label;
  if (meta.note !== null) payload.note = meta.note;
  return [
    { entity: "document_revision", entity_id: revisionId, kind: "append", payload },
    {
      entity: "document",
      entity_id: documentId,
      kind: "update",
      payload: { current_revision_id: revisionId, updated_at: meta.at },
    },
  ];
}

// ----- routes --------------------------------------------------------------------------------

export function registerRestrictedDocumentRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: RestrictedDocumentRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const min = opts.minClientVersion ?? MIN_CLIENT_VERSION;
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  const notRestoring: MiddlewareHandler<SyncEnv> = async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  };
  const audit = (c: Context<SyncEnv>, what: AuditWhat, detail: Record<string, unknown>): void => {
    const session = c.get("session");
    runtime.audit({ who: session.person_id, what, node: session.node_id, ip: ipOf(c), detail });
  };

  // ----- reading: technicians and up (contracts §50) -----

  const FILE_PATH = "/api/documents/restricted/:id/revisions/:rev/file";
  // The file is opened in an <iframe> by `?token=` (and `?v=`), like `/blobs/:sha`.
  r.on(
    ["GET", "HEAD"],
    FILE_PATH,
    notRestoring,
    clientVersionGate<SyncEnv>(min, { query: true }),
    requireSession(runtime, { query: true }),
    (c) => {
      const session = c.get("session");
      const documentId = c.req.param("id");
      const head = c.req.method === "HEAD";
      const access = decide(runtime, session, documentId);
      if (!access.ok) {
        if (!head && access.reason !== null) {
          audit(c, "document_refused", { document_id: documentId, reason: access.reason });
        }
        return refusalResponse(c, access.status);
      }
      const revision = runtime.authority.store.get("document_revision", c.req.param("rev"));
      if (
        revision?.cls !== "row" ||
        revision.retracted_by !== null ||
        revision.fields.document_id !== documentId
      ) {
        return c.json({ error: "not_found" }, 404);
      }
      const sha = str(revision.fields.blob_sha) ?? "";
      const file = runtime.blobs.open(sha);
      if (!file) return c.json({ error: "not_found" }, 404);
      const fileName = str(revision.fields.file_name) ?? "file";
      const headers = {
        "Content-Type": str(revision.fields.mime) ?? "application/octet-stream",
        "Content-Length": String(file.size),
        "Content-Disposition": contentDisposition(fileName),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      };
      if (head) {
        file.stream.cancel().catch(() => {});
        return new Response(null, { status: 200, headers });
      }
      audit(c, "document_opened", {
        document_id: documentId,
        revision_id: revision.entity_id,
        file_name: fileName,
      });
      return new Response(file.stream, { status: 200, headers });
    },
  );

  const gate = clientVersionGate<SyncEnv>(min);
  const auth = requireSession(runtime);

  r.get("/api/documents/restricted", notRestoring, gate, auth, (c) => {
    const session = c.get("session");
    const actor = actorOf(session);
    if (!actor || !opensSomewhere(actor)) return c.json({ error: "forbidden" }, 403);
    const admin = actor.role === "admin";
    const granted = admin
      ? null
      : new Set(liveGrantsOfPerson(runtime.db, actor.person_id).map((g) => g.document_id));
    const documents: RestrictedDocumentBody[] = [];
    for (const state of runtime.authority.store.editable.values()) {
      if (state.entity !== "document" || state.fields.deleted_at || !isRestricted(state)) continue;
      if (granted && !granted.has(state.entity_id)) continue;
      if (!admin && decide(runtime, session, state.entity_id).ok !== true) continue;
      documents.push(documentBody(runtime, state, liveRevisions(runtime, state.entity_id), admin));
    }
    documents.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
    c.header("Cache-Control", "no-store");
    return c.json({ documents });
  });

  r.get("/api/documents/restricted/:id", notRestoring, gate, auth, (c) => {
    const access = decide(runtime, c.get("session"), c.req.param("id"));
    if (!access.ok) return refusalResponse(c, access.status);
    const revisions = liveRevisions(runtime, access.doc.entity_id);
    c.header("Cache-Control", "no-store");
    return c.json({
      document: documentBody(runtime, access.doc, revisions, access.admin),
      revisions: revisions.map(revisionBody),
    });
  });

  // ----- the admin's side (contracts §50, §18 pattern) -----

  const adminGuards: MiddlewareHandler<SyncEnv>[] = [
    notRestoring,
    gate,
    auth,
    async (c, next) => {
      if (c.get("session").role !== "admin") return c.json({ error: "forbidden" }, 403);
      await next();
    },
  ];
  for (const path of ["/api/admin/documents", "/api/admin/documents/*"]) {
    r.use(path, ...adminGuards);
  }
  const rejected = (c: Context, reason: string | undefined) =>
    c.json(reason ? { error: "rejected", reason } : { error: "rejected" }, 409);

  // Create: JSON `{ site_id, title, kind, description?, access_class: "restricted" }`, or the same
  // fields as a multipart body with the first revision's `file` (and `label?`, `note?`) — the web's
  // "Add restricted document" is one request.
  r.post("/api/admin/documents", async (c) => {
    const multipart = isMultipart(c);
    // Contracts §74.1: the org's file limit (Settings → Organization → Largest file).
    const maxBytes = runtime.maxFileBytes();
    if (multipart && declaredTooLarge(c, maxBytes)) return c.json(tooLargeBody(maxBytes), 413);
    let body: Record<string, unknown> | null;
    let file: File | null = null;
    if (multipart) {
      const parsed = await readMultipart(c);
      body = parsed?.fields ?? null;
      file = parsed?.file ?? null;
    } else {
      body = await readJson(c);
    }
    if (!body) return c.json({ error: "invalid" }, 400);
    const title = text(body.title, TITLE_MAX);
    const kind = body.kind === undefined || body.kind === "" ? "manual" : body.kind;
    const description = optionalText(body.description, DOCUMENT_DESCRIPTION_MAX);
    const label = optionalText(body.label, DOCUMENT_LABEL_MAX);
    const note = optionalText(body.note, DOCUMENT_NOTE_MAX);
    if (
      typeof body.site_id !== "string" ||
      !title ||
      !isKind(kind) ||
      !description ||
      !label ||
      !note ||
      body.access_class !== "restricted"
    ) {
      return c.json({ error: "invalid" }, 400);
    }
    const site = runtime.authority.store.get("site", body.site_id);
    if (site?.cls !== "editable" || site.fields.deleted_at) {
      return c.json({ error: "site_not_found" }, 404);
    }
    const session = c.get("session");
    let part: FilePart | null = null;
    if (file) {
      const stored = await storeFile(runtime, file, session.person_id, maxBytes);
      if (stored === "too_large") return c.json(tooLargeBody(maxBytes), 413);
      if (stored === "invalid") return c.json({ error: "invalid" }, 400);
      part = stored;
    }
    const now = runtime.now();
    const documentId = ulid(now);
    const payload: Record<string, unknown> = {
      site_id: body.site_id,
      title,
      kind,
      access_class: "restricted",
      created_at: now,
      updated_at: now,
    };
    if (description.value !== null) payload.description = description.value;
    const writes: InstanceWrite[] = [
      { entity: "document", entity_id: documentId, kind: "create", payload },
    ];
    const revisionId = part ? ulid(now) : null;
    if (part && revisionId) {
      writes.push(
        ...revisionWrites(documentId, revisionId, part, {
          label: label.value,
          note: note.value,
          by: session.person_id,
          at: now,
        }),
      );
    }
    const res = await runtime.instanceOps(writes);
    if (res.rejected.length > 0) return rejected(c, res.rejected[0]?.reason);
    audit(c, "document_created", {
      document_id: documentId,
      site_id: body.site_id,
      access_class: "restricted",
    });
    if (part && revisionId) {
      audit(c, "document_revision_added", {
        document_id: documentId,
        revision_id: revisionId,
        file_name: part.file_name,
      });
      return c.json({ id: documentId, revision_id: revisionId, sha: part.sha }, 201);
    }
    return c.json({ id: documentId }, 201);
  });

  // Edit a document of any access class; general ↔ restricted is the authority's visibility
  // change: `forget` (or a resend) to every node at its next pull (contracts §5.11).
  r.patch("/api/admin/documents/:id", async (c) => {
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid" }, 400);
    const title = text(body.title, TITLE_MAX);
    const description =
      body.description === undefined
        ? undefined
        : optionalText(body.description, DOCUMENT_DESCRIPTION_MAX);
    if (
      title === null ||
      (body.kind !== undefined && !isKind(body.kind)) ||
      description === null ||
      (body.access_class !== undefined &&
        body.access_class !== "general" &&
        body.access_class !== "restricted")
    ) {
      return c.json({ error: "invalid" }, 400);
    }
    const id = c.req.param("id");
    const doc = documentState(runtime, id);
    if (!doc) return c.json({ error: "document_not_found" }, 404);
    const patch: Record<string, unknown> = {};
    if (title !== undefined && title !== doc.fields.title) patch.title = title;
    if (body.kind !== undefined && body.kind !== (doc.fields.kind ?? "manual")) {
      patch.kind = body.kind;
    }
    if (description !== undefined && description.value !== (str(doc.fields.description) ?? null)) {
      patch.description = description.value;
    }
    const wasRestricted = isRestricted(doc);
    const accessChanged =
      body.access_class !== undefined && (body.access_class === "restricted") !== wasRestricted;
    if (accessChanged) patch.access_class = body.access_class;
    if (Object.keys(patch).length === 0) return c.body(null, 204);
    patch.updated_at = runtime.now();
    const res = await runtime.instanceOps([
      { entity: "document", entity_id: id, kind: "update", payload: patch },
    ]);
    if (res.rejected.length > 0) return rejected(c, res.rejected[0]?.reason);
    const fields = Object.keys(patch).filter((k) => k !== "updated_at" && k !== "access_class");
    if (fields.length > 0) audit(c, "document_updated", { document_id: id, fields });
    if (accessChanged) {
      audit(c, "document_access_set", { document_id: id, access_class: body.access_class });
    }
    return c.body(null, 204);
  });

  // A new revision: multipart `file`, `label?`, `note?`; at most the org's file limit (§74.1).
  r.post("/api/admin/documents/:id/revisions", async (c) => {
    if (!isMultipart(c)) return c.json({ error: "invalid" }, 400);
    const maxBytes = runtime.maxFileBytes();
    if (declaredTooLarge(c, maxBytes)) return c.json(tooLargeBody(maxBytes), 413);
    const parsed = await readMultipart(c);
    if (!parsed?.file) return c.json({ error: "invalid" }, 400);
    const label = optionalText(parsed.fields.label, DOCUMENT_LABEL_MAX);
    const note = optionalText(parsed.fields.note, DOCUMENT_NOTE_MAX);
    if (!label || !note) return c.json({ error: "invalid" }, 400);
    const id = c.req.param("id");
    const doc = documentState(runtime, id);
    if (!doc) return c.json({ error: "document_not_found" }, 404);
    const session = c.get("session");
    const stored = await storeFile(runtime, parsed.file, session.person_id, maxBytes);
    if (stored === "too_large") return c.json(tooLargeBody(maxBytes), 413);
    if (stored === "invalid") return c.json({ error: "invalid" }, 400);
    const now = runtime.now();
    const revisionId = ulid(now);
    const res = await runtime.instanceOps(
      revisionWrites(id, revisionId, stored, {
        label: label.value,
        note: note.value,
        by: session.person_id,
        at: now,
      }),
    );
    if (res.rejected.length > 0) return rejected(c, res.rejected[0]?.reason);
    audit(c, "document_revision_added", {
      document_id: id,
      revision_id: revisionId,
      file_name: stored.file_name,
    });
    return c.json({ revision_id: revisionId, sha: stored.sha }, 201);
  });

  r.get("/api/admin/documents/:id/grants", (c) => {
    const doc = documentState(runtime, c.req.param("id"));
    if (!doc) return c.json({ error: "document_not_found" }, 404);
    return c.json({ grants: documentBody(runtime, doc, [], true).grants ?? [] });
  });

  r.post("/api/admin/documents/:id/grants", async (c) => {
    const body = await readJson(c);
    if (!body || typeof body.person_id !== "string") return c.json({ error: "invalid" }, 400);
    const personId = body.person_id;
    const doc = documentState(runtime, c.req.param("id"));
    if (!doc) return c.json({ error: "document_not_found" }, 404);
    if (!isRestricted(doc)) return c.json({ error: "not_restricted" }, 409);
    if (!runtime.livePerson(personId)) return c.json({ error: "person_not_found" }, 404);
    const target = runtime.authority.getActor(personId);
    const siteId = str(doc.fields.site_id) ?? "";
    // Contracts §68: a technician or a manager at the document's site; a viewer is refused like
    // an operator (and an admin needs no grant).
    const there = target ? roleAt(matrixActor(target), siteId) : null;
    if (there !== "technician" && there !== "manager") {
      return c.json({ error: "role_too_low" }, 409);
    }
    const existing = liveGrant(runtime.db, doc.entity_id, personId);
    if (existing) {
      return c.json({ person_id: personId, granted_at: existing.granted_at }, 200);
    }
    const session = c.get("session");
    const now = runtime.now();
    runtime.db.run(
      "INSERT INTO document_grant (id, document_id, person_id, granted_by, granted_at) VALUES ($id, $document_id, $person_id, $granted_by, $granted_at)",
      {
        id: ulid(now),
        document_id: doc.entity_id,
        person_id: personId,
        granted_by: session.person_id,
        granted_at: now,
      },
    );
    audit(c, "document_grant_added", { document_id: doc.entity_id, person_id: personId });
    return c.json({ person_id: personId, granted_at: now }, 201);
  });

  r.delete("/api/admin/documents/:id/grants/:person_id", (c) => {
    const documentId = c.req.param("id");
    const personId = c.req.param("person_id");
    if (!documentState(runtime, documentId)) return c.json({ error: "document_not_found" }, 404);
    const existing = liveGrant(runtime.db, documentId, personId);
    if (!existing) return c.json({ error: "grant_not_found" }, 404);
    const session = c.get("session");
    runtime.db.run("UPDATE document_grant SET revoked_by = $by, revoked_at = $at WHERE id = $id", {
      by: session.person_id,
      at: runtime.now(),
      id: existing.id,
    });
    audit(c, "document_grant_revoked", { document_id: documentId, person_id: personId });
    return c.body(null, 204);
  });

  app.route("/", r);
}
