// Restricted documents on the web (contracts §50): a typed client of the server's online-only
// routes. Nothing here touches the replica, the queue or the document cache: a restricted document
// lives on the server, the list and the page are fetched while online, and the file is opened by
// its server URL (`?token=` for the PDF frame) with `Cache-Control: no-store`.

import { type DocumentKind, ROLES, type Role } from "@lkup/schema";
import type { EntityState } from "@lkup/sync";
import { createContext, useContext } from "react";
import { SyncError } from "../sync/transport.ts";
import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";

/** The current revision as the list carries it. */
export interface RestrictedRevisionSummary {
  id: string;
  file_name: string;
  mime: string;
  size: number;
  label: string | null;
  at: number;
}

/** A live grant (admins only). */
export interface RestrictedGrant {
  person_id: string;
  name: string;
  granted_by: string;
  granted_at: number;
}

/** One restricted document as `GET /api/documents/restricted` lists it. */
export interface RestrictedDocument {
  id: string;
  site_id: string;
  title: string;
  kind: DocumentKind;
  description: string | null;
  access_class: "restricted";
  current_revision: RestrictedRevisionSummary | null;
  /** How many live revisions it has. */
  revisions: number;
  updated_at: number;
  /** Admins only. */
  grants?: RestrictedGrant[];
}

/** One revision of `GET /api/documents/restricted/:id`, newest first. */
export interface RestrictedRevision {
  id: string;
  file_name: string;
  mime: string;
  size: number;
  label: string | null;
  note: string | null;
  by: string;
  at: number;
}

export interface RestrictedDocumentDetail {
  document: RestrictedDocument;
  revisions: RestrictedRevision[];
}

export interface NewRestrictedDocument {
  site_id: string;
  title: string;
  kind: DocumentKind;
  description?: string;
  /** The first revision (optional on the server; the web always sends one). */
  file?: File;
  label?: string;
  note?: string;
}

export interface RestrictedDocumentPatch {
  title?: string;
  kind?: DocumentKind;
  description?: string | null;
  access_class?: "general" | "restricted";
}

type FetchLike = typeof fetch;

async function readError(res: Response): Promise<SyncError> {
  let code = `http_${res.status}`;
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = (await res.json()) as Record<string, unknown>;
    if (typeof parsed.error === "string") code = parsed.error;
    else if (typeof parsed.code === "string") code = parsed.code;
  } catch {
    // no JSON body
  }
  return new SyncError(res.status, code, undefined, parsed);
}

/** Failures are `SyncError { status, code }` with the server's `error`; a lost network rejects. */
export class RestrictedDocsApi {
  private readonly fetchFn: FetchLike;

  constructor(opts: { fetch?: FetchLike } = {}) {
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  private async call<T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json", ...authHeaders() };
    let payload: BodyInit | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await this.fetchFn(apiUrl(path), {
      method,
      headers,
      body: payload,
      cache: "no-store",
    });
    if (!res.ok) throw await readError(res);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  async list(): Promise<RestrictedDocument[]> {
    const res = await this.call<{ documents: RestrictedDocument[] }>(
      "GET",
      "/api/documents/restricted",
    );
    return res.documents;
  }

  get(id: string): Promise<RestrictedDocumentDetail> {
    return this.call("GET", `/api/documents/restricted/${encodeURIComponent(id)}`);
  }

  /** One multipart request: the document and its first file. */
  create(input: NewRestrictedDocument): Promise<{ id: string; revision_id?: string }> {
    const form = new FormData();
    form.set("site_id", input.site_id);
    form.set("title", input.title);
    form.set("kind", input.kind);
    form.set("access_class", "restricted");
    if (input.description) form.set("description", input.description);
    if (input.label) form.set("label", input.label);
    if (input.note) form.set("note", input.note);
    if (input.file) form.set("file", input.file, input.file.name);
    return this.call("POST", "/api/admin/documents", form);
  }

  update(id: string, patch: RestrictedDocumentPatch): Promise<void> {
    return this.call("PATCH", `/api/admin/documents/${encodeURIComponent(id)}`, patch);
  }

  uploadRevision(
    id: string,
    input: { file: File; label?: string; note?: string },
  ): Promise<{ revision_id: string }> {
    const form = new FormData();
    form.set("file", input.file, input.file.name);
    if (input.label) form.set("label", input.label);
    if (input.note) form.set("note", input.note);
    return this.call("POST", `/api/admin/documents/${encodeURIComponent(id)}/revisions`, form);
  }

  addGrant(id: string, personId: string): Promise<{ person_id: string; granted_at: number }> {
    return this.call("POST", `/api/admin/documents/${encodeURIComponent(id)}/grants`, {
      person_id: personId,
    });
  }

  /**
   * The file's bytes by the bearer header, for the phone app (contracts §60.4): answered
   * `no-store`, read with `cache: "no-store"` and kept by the caller in memory only (an object URL
   * revoked when the viewer goes) — never in Cache Storage, the document cache or the replica. One
   * call is one load of the file on the server, so one audit row.
   */
  async file(id: string, revisionId: string, signal?: AbortSignal): Promise<Blob> {
    const res = await this.fetchFn(apiUrl(restrictedFilePath(id, revisionId)), {
      headers: authHeaders(),
      cache: "no-store",
      signal,
    });
    if (!res.ok) throw await readError(res);
    return res.blob();
  }

  /**
   * Opens the file on the server without keeping a byte of it, for a type the phone app cannot
   * show (contracts §61.1): the same request as `file()` — so the opening is one audit row and a
   * refusal is known — whose body is dropped as soon as the answer starts.
   */
  async recordOpening(id: string, revisionId: string, signal?: AbortSignal): Promise<void> {
    const res = await this.fetchFn(apiUrl(restrictedFilePath(id, revisionId)), {
      headers: authHeaders(),
      cache: "no-store",
      signal,
    });
    if (!res.ok) throw await readError(res);
    await res.body?.cancel().catch(() => undefined);
  }

  revokeGrant(id: string, personId: string): Promise<void> {
    return this.call(
      "DELETE",
      `/api/admin/documents/${encodeURIComponent(id)}/grants/${encodeURIComponent(personId)}`,
    );
  }
}

/**
 * The file's server URL with the session in `?token=` (an `<iframe>` or a link cannot send the
 * header): answered with `Cache-Control: no-store`, so no copy stays on the device.
 */
export function restrictedFileUrl(documentId: string, revisionId: string, token: string): string {
  return apiUrl(`${restrictedFilePath(documentId, revisionId)}?token=${encodeURIComponent(token)}`);
}

/** The file's path on the server, without the session. */
export function restrictedFilePath(documentId: string, revisionId: string): string {
  return `/api/documents/restricted/${encodeURIComponent(documentId)}/revisions/${encodeURIComponent(
    revisionId,
  )}/file`;
}

export const RestrictedDocsApiContext = createContext<RestrictedDocsApi>(new RestrictedDocsApi());

export function useRestrictedDocsApi(): RestrictedDocsApi {
  return useContext(RestrictedDocsApiContext);
}

export interface GrantCandidate {
  person_id: string;
  name: string;
  role: "technician" | "manager";
}

/**
 * Whom the admin may grant a document of `siteId` (the server's rule; anyone else is `409
 * role_too_low`): live people who are a technician or a manager at that site (contracts §68.2:
 * the role of their membership there; viewers and operators never, admins need no grant). By
 * name.
 */
export function grantCandidates(
  people: readonly EntityState[],
  memberships: readonly EntityState[],
  siteId: string,
): GrantCandidate[] {
  // Contracts §68.2: the role at the document's site decides (an admin anywhere needs no grant).
  const best = new Map<string, { role: Role; here: Role | null }>();
  const higher = (a: Role | null, b: Role): Role =>
    a === null || ROLES.indexOf(b) > ROLES.indexOf(a) ? b : a;
  for (const m of memberships) {
    if (m.cls !== "editable" || m.fields.deleted_at) continue;
    const personId = m.fields.person_id;
    const role = m.fields.role;
    if (typeof personId !== "string" || !(ROLES as readonly unknown[]).includes(role)) continue;
    const seen = best.get(personId);
    best.set(personId, {
      role: higher(seen?.role ?? null, role as Role),
      here:
        m.fields.site_id === siteId
          ? higher(seen?.here ?? null, role as Role)
          : (seen?.here ?? null),
    });
  }
  const out: GrantCandidate[] = [];
  for (const p of people) {
    if (p.cls !== "editable" || p.fields.deleted_at) continue;
    const info = best.get(p.entity_id);
    if (!info || info.role === "admin") continue;
    if (info.here !== "technician" && info.here !== "manager") continue;
    const name = typeof p.fields.name === "string" ? p.fields.name : p.entity_id.slice(-6);
    out.push({ person_id: p.entity_id, name, role: info.here });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.person_id.localeCompare(b.person_id));
}
