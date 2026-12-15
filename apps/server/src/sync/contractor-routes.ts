// The contractor's link to one work order (contracts §99.4–99.6). Two halves:
//
//  - Managers (a session, the role at the work order's site ≥ manager): list the links of a work
//    order, make one (a contractor person by instance-signed op, then the server-only row; the
//    token is answered once and never stored), revoke one.
//  - The contractor (no session, no client version gate): `/api/contractor/:token…` — the page's
//    view of that one work order, its files, and the writes (start, done, a comment, photos, a
//    checklist answer). Every write is one `signerOps` batch: signed by the server's signer node
//    for the contractor person, judged by the authority as the confined actor of §99.3.
//
// A revoked, expired or unknown token answers every public route the same `404 link_inactive`;
// the page then shows one plain text, never data. Rate limits are in memory, like sign-in: 20
// inactive tokens per 10 minutes per address (then 429 for that address on every contractor
// route), 60 writes per 10 minutes per link.

import { createHash } from "node:crypto";
import {
  type Actor,
  canRead,
  type Row,
  roleAt,
  roleAtLeast,
  siteRoleGroups,
  ulid,
  type WoStatus,
} from "@lkup/schema";
import {
  type AppendRow,
  checklistAutoStart,
  checklistItemsOf,
  countingAnswers,
  type EditableState,
  type EntityState,
  type LocalWrite,
  woStatusWrites,
} from "@lkup/sync";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { ClientIp } from "./account.ts";
import { insertBlobRow, readBodyCapped } from "./blobs.ts";
import {
  CONTRACTOR_LINKS_PER_WO,
  CONTRACTOR_NAME_MAX,
  type ContractorLinkRow,
  expiresAt,
  expiresDaysOf,
  insertLink,
  isLinkToken,
  linkById,
  linkByTokenHash,
  linksOfWorkOrder,
  linkTokenHash,
  newLinkToken,
  revokeLink,
  touchLink,
} from "./contractor-links.ts";
import { type ImageType, photoType } from "./file-type.ts";
import { RateLimiter } from "./ratelimit.ts";
import { REPORT_PHOTO_MAX_BYTES, REPORT_PHOTOS_MAX } from "./report.ts";
import { contentDisposition } from "./restricted-documents.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { InstanceWrite, SyncRuntime } from "./runtime.ts";
import { sessionActor } from "./session-actor.ts";

/** Inactive tokens per address in the window, then 429 for that address (contracts §99.6). */
export const CONTRACTOR_REFUSALS = 20;
export const CONTRACTOR_REFUSAL_WINDOW_MS = 10 * 60 * 1000;
/** Writes per link in the window, then 429. */
export const CONTRACTOR_WRITES = 60;
export const CONTRACTOR_WRITE_WINDOW_MS = 10 * 60 * 1000;
/** A comment's body (contracts §99.5). */
export const CONTRACTOR_COMMENT_MAX = 5_000;
/** A text answer (the checklist's own limit). */
export const CONTRACTOR_TEXT_MAX = 2_000;
/** Room for the multipart boundaries and the text fields next to three full-size photos. */
const MULTIPART_OVERHEAD = 256 * 1024;
const PHOTOS_BODY_MAX = REPORT_PHOTOS_MAX * REPORT_PHOTO_MAX_BYTES + MULTIPART_OVERHEAD;
const JSON_BODY_MAX = 64 * 1024;

export interface ContractorRouteOptions {
  /** Oldest client accepted for the managers' routes (contracts §7); default `MIN_CLIENT_VERSION`. */
  minClientVersion?: string;
  clientIp?: ClientIp;
  /** Injected in tests. */
  refusals?: RateLimiter;
  writes?: RateLimiter;
}

/** One link as the work order's Contractor link section lists it (never a token). */
export interface ContractorLinkBody {
  id: string;
  name: string;
  vendor_id: string | null;
  created_by: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  last_used_at: number | null;
  live: boolean;
}

/** A checklist item as the page shows it, with its newest live answer. */
export interface ContractorChecklistItem {
  id: string;
  label: string;
  kind: string;
  required: boolean;
  unit: string | null;
  min: number | null;
  max: number | null;
  visible: boolean;
  answer: { pass?: boolean; text?: string; value?: number; photo_sha?: string } | null;
}

/** What actions the page offers now. */
export interface ContractorCan {
  start: boolean;
  done: boolean;
  comment: boolean;
  photo: boolean;
  answer: boolean;
}

/** `GET /api/contractor/:token`: the one work order, as the page shows it (contracts §99.5). */
export interface ContractorView {
  org_name: string;
  link: { name: string; expires_at: number };
  work_order: {
    number: string | null;
    title: string;
    status: string;
    priority: string;
    due_at: number | null;
    description: string | null;
    asset: { name: string; code: string | null; location: string | null } | null;
    site_name: string;
    require_scan: boolean;
    round: boolean;
  };
  checklist: { items: ContractorChecklistItem[] } | null;
  photos: Array<{ sha: string; mime: string; at: number }>;
  documents: Array<{ id: string; title: string; file_name: string; mime: string; sha: string }>;
  comments: Array<{ body: string; at: number }>;
  can: ContractorCan;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);

function liveEditable(state: EntityState | undefined): state is EditableState {
  return state?.cls === "editable" && !state.fields.deleted_at;
}

function liveRow(state: EntityState): state is AppendRow {
  return state.cls === "row" && state.retracted_by === null;
}

function rowOf(state: EditableState): Row {
  return { id: state.entity_id, ...state.fields };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The status a work order holds (`open` when unset, as the schema defaults it). */
function statusOf(wo: EditableState): WoStatus {
  return (str(wo.fields.status) ?? "open") as WoStatus;
}

/** Whether the work order is a round (contracts §62): it has live extra assets. */
function isRound(runtime: SyncRuntime, workOrderId: string): boolean {
  for (const s of runtime.authority.store.scan("work_order_asset")) {
    if (liveEditable(s) && s.fields.work_order_id === workOrderId) return true;
  }
  return false;
}

/** What the page may do on this work order now (contracts §99.5). */
export function contractorCan(status: WoStatus, round: boolean): ContractorCan {
  const working = status === "open" || status === "in_progress";
  return {
    start: status === "open",
    done: status === "in_progress",
    comment: working || status === "on_hold",
    photo: working || status === "on_hold",
    answer: working && !round,
  };
}

/** "Plant / Hall A": a live location and its parents. */
function locationPath(runtime: SyncRuntime, locationId: unknown): string | null {
  const names: string[] = [];
  const seen = new Set<string>();
  let id = str(locationId);
  while (id && !seen.has(id)) {
    seen.add(id);
    const loc = runtime.authority.store.get("location", id);
    if (!liveEditable(loc)) break;
    names.unshift(str(loc.fields.name) ?? "");
    id = str(loc.fields.parent_id);
  }
  return names.length ? names.join(" / ") : null;
}

function blobMime(runtime: SyncRuntime, sha: string): string | null {
  return (
    runtime.db.get<{ mime: string }>("SELECT mime FROM blobs WHERE sha256 = $sha", { sha })?.mime ??
    null
  );
}

/** The work order's photos: live `attachment_link`s of kind photo, oldest first. */
function photosOf(runtime: SyncRuntime, workOrderId: string): ContractorView["photos"] {
  const out: ContractorView["photos"] = [];
  for (const s of runtime.authority.store.scan("attachment_link")) {
    if (!liveRow(s)) continue;
    const f = s.fields;
    if (f.entity !== "work_order" || f.entity_id !== workOrderId || f.kind !== "photo") continue;
    const sha = str(f.blob_sha);
    if (!sha) continue;
    out.push({ sha, mime: blobMime(runtime, sha) ?? "image/jpeg", at: num(f.at) ?? 0 });
  }
  return out.sort((a, b) => a.at - b.at || a.sha.localeCompare(b.sha));
}

/**
 * The documents linked to the work order (contracts §99.5): live links whose document is live
 * and general, with the current revision's file.
 */
function documentsOf(runtime: SyncRuntime, workOrderId: string): ContractorView["documents"] {
  const { store } = runtime.authority;
  const out: ContractorView["documents"] = [];
  const seen = new Set<string>();
  for (const s of store.scan("document_link")) {
    if (!liveEditable(s)) continue;
    if (s.fields.entity !== "work_order" || s.fields.entity_id !== workOrderId) continue;
    const docId = str(s.fields.document_id);
    if (!docId || seen.has(docId)) continue;
    const doc = store.get("document", docId);
    if (!liveEditable(doc) || doc.fields.access_class === "restricted") continue;
    const revId = str(doc.fields.current_revision_id);
    const rev = revId ? store.get("document_revision", revId) : undefined;
    if (!rev || !liveRow(rev)) continue;
    const sha = str(rev.fields.blob_sha);
    if (!sha) continue;
    seen.add(docId);
    out.push({
      id: docId,
      title: str(doc.fields.title) ?? "",
      file_name: str(rev.fields.file_name) ?? "file",
      mime: str(rev.fields.mime) ?? "application/octet-stream",
      sha,
    });
  }
  return out.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

/** The checklist with the newest live answer per visible item, or null without one. */
function checklistOf(runtime: SyncRuntime, wo: EditableState): ContractorView["checklist"] {
  const items = checklistItemsOf(wo.fields.checklist_snapshot);
  if (!items || items.length === 0) return null;
  const counting = countingAnswers(
    wo.entity_id,
    items,
    runtime.authority.store.scan("checklist_result"),
  );
  return {
    items: items.map((item) => {
      const visible = counting.visible.has(item.id);
      const row = visible ? counting.answers.get(item.id) : undefined;
      let answer: ContractorChecklistItem["answer"] = null;
      if (row) {
        const f = row.fields;
        answer = {};
        if (typeof f.pass === "boolean") answer.pass = f.pass;
        if (typeof f.text === "string") answer.text = f.text;
        if (typeof f.value === "number") answer.value = f.value;
        if (typeof f.blob_sha === "string") answer.photo_sha = f.blob_sha;
      }
      return {
        id: item.id,
        label: item.label,
        kind: item.kind,
        required: item.required,
        unit: item.unit,
        min: item.min,
        max: item.max,
        visible,
        answer,
      };
    }),
  };
}

/** The view of the page (contracts §99.5): nothing but the one work order and what hangs on it. */
export function contractorView(
  runtime: SyncRuntime,
  link: ContractorLinkRow,
  wo: EditableState,
): ContractorView {
  const { store } = runtime.authority;
  const f = wo.fields;
  const asset = str(f.asset_id) ? store.get("asset", str(f.asset_id) ?? "") : undefined;
  const site = store.get("site", link.site_id);
  let orgName = "";
  for (const s of store.scan("org")) {
    if (liveEditable(s)) {
      orgName = str(s.fields.name) ?? "";
      break;
    }
  }
  const round = isRound(runtime, wo.entity_id);
  const comments: ContractorView["comments"] = [];
  for (const s of store.scan("comment")) {
    if (!liveRow(s)) continue;
    const c = s.fields;
    if (c.entity !== "work_order" || c.entity_id !== wo.entity_id || c.by !== link.person_id)
      continue;
    comments.push({ body: str(c.body) ?? "", at: num(c.at) ?? 0 });
  }
  comments.sort((a, b) => a.at - b.at);
  return {
    org_name: orgName,
    link: { name: link.name, expires_at: link.expires_at },
    work_order: {
      number: str(f.number),
      title: str(f.title) ?? "",
      status: statusOf(wo),
      priority: str(f.priority) ?? "medium",
      due_at: num(f.due_at),
      description: str(f.description),
      asset: liveEditable(asset)
        ? {
            name: str(asset.fields.name) ?? "",
            code: str(asset.fields.code),
            location: locationPath(runtime, asset.fields.location_id),
          }
        : null,
      site_name: liveEditable(site) ? (str(site.fields.name) ?? "") : "",
      require_scan: (str(f.require_scan) ?? "none") !== "none",
      round,
    },
    checklist: checklistOf(runtime, wo),
    photos: photosOf(runtime, wo.entity_id),
    documents: documentsOf(runtime, wo.entity_id),
    comments,
    can: contractorCan(statusOf(wo), round),
  };
}

/** The shas the page may fetch: the photos, the photo answers, the documents' current files. */
export function contractorFiles(view: ContractorView): Map<string, string> {
  const files = new Map<string, string>();
  for (const p of view.photos) files.set(p.sha, p.mime);
  for (const item of view.checklist?.items ?? []) {
    if (item.answer?.photo_sha) files.set(item.answer.photo_sha, "image/jpeg");
  }
  for (const d of view.documents) files.set(d.sha, d.mime);
  return files;
}

function linkBody(runtime: SyncRuntime, link: ContractorLinkRow): ContractorLinkBody {
  return {
    id: link.id,
    name: link.name,
    vendor_id: link.vendor_id,
    created_by: link.created_by,
    created_at: link.created_at,
    expires_at: link.expires_at,
    revoked_at: link.revoked_at,
    last_used_at: link.last_used_at,
    live: runtime.contractorLinks.state(link) === "live",
  };
}

type ContractorEnv = { Variables: { link: ContractorLinkRow; wo: EditableState; ip: string } };

/** JSON or multipart (photos), read with a hard cap before anything is parsed. */
async function readBody(
  c: Context,
  max: number,
): Promise<
  { ok: true; fields: Record<string, unknown>; photos: File[] } | { ok: false; status: 400 | 413 }
> {
  const header = c.req.header("content-type") ?? "";
  const type = header.toLowerCase();
  const declared = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) return { ok: false, status: 413 };
  const raw = await readBodyCapped(c.req.raw.body, max);
  if (raw === null) return { ok: false, status: 413 };
  if (type.startsWith("multipart/form-data")) {
    let form: FormData;
    try {
      const body = raw as Uint8Array<ArrayBuffer>;
      form = await new Response(body, { headers: { "content-type": header } }).formData();
    } catch {
      return { ok: false, status: 400 };
    }
    const fields: Record<string, unknown> = {};
    const photos: File[] = [];
    for (const [key, value] of form.entries()) {
      if (key === "photo") {
        if (typeof value === "string") return { ok: false, status: 400 };
        photos.push(value);
      } else if (typeof value === "string") {
        if (key in fields) return { ok: false, status: 400 };
        fields[key] = value;
      } else {
        return { ok: false, status: 400 };
      }
    }
    return { ok: true, fields, photos };
  }
  if (type.startsWith("application/json") || raw.byteLength === 0) {
    if (raw.byteLength === 0) return { ok: true, fields: {}, photos: [] };
    try {
      const body: unknown = JSON.parse(new TextDecoder().decode(raw));
      return typeof body === "object" && body !== null && !Array.isArray(body)
        ? { ok: true, fields: body as Record<string, unknown>, photos: [] }
        : { ok: false, status: 400 };
    } catch {
      return { ok: false, status: 400 };
    }
  }
  return { ok: false, status: 400 };
}

/**
 * A photo of the contractor: not empty, at most 10 MB and raster by its bytes (the §22 list; contracts
 * §130: the type is the sniffed one, the part's own is not read). Its bytes and type, or the refusal.
 */
async function readPhoto(
  photo: File,
): Promise<{ bytes: Uint8Array; mime: ImageType } | "invalid" | "too_large"> {
  if (photo.size === 0) return "invalid";
  if (photo.size > REPORT_PHOTO_MAX_BYTES) return "too_large";
  const bytes = new Uint8Array(await photo.arrayBuffer());
  const mime = photoType(bytes);
  return mime ? { bytes, mime } : "invalid";
}

export function registerContractorRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: ContractorRouteOptions = {},
): void {
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  const refusals =
    opts.refusals ??
    new RateLimiter({ attempts: CONTRACTOR_REFUSALS, windowMs: CONTRACTOR_REFUSAL_WINDOW_MS });
  const writes =
    opts.writes ??
    new RateLimiter({ attempts: CONTRACTOR_WRITES, windowMs: CONTRACTOR_WRITE_WINDOW_MS });

  // ----- managers (contracts §99.4) -----

  const m = new Hono<SyncEnv>();
  const min = opts.minClientVersion ?? MIN_CLIENT_VERSION;
  const notRestoring: MiddlewareHandler = async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  };
  for (const path of ["/api/work-orders/:id/contractor-links", "/api/contractor-links/:id"]) {
    m.use(path, notRestoring, clientVersionGate<SyncEnv>(min), requireSession(runtime));
  }
  /** A manager or an admin somewhere: everyone else is refused before any lookup. */
  const managerSomewhere = (actor: Actor | null): actor is Actor =>
    actor !== null && siteRoleGroups(actor).some((g) => roleAtLeast(g.role, "manager"));
  /** The live work order the session reads and manages, or the answer to give. */
  const managedWorkOrder = (
    c: Context<SyncEnv>,
    id: string,
  ): { actor: Actor; wo: EditableState } | Response => {
    const actor = sessionActor(c.get("session"));
    if (!managerSomewhere(actor)) return c.json({ error: "forbidden" }, 403);
    const wo = runtime.authority.store.get("work_order", id);
    if (!liveEditable(wo) || !canRead(actor, "work_order", rowOf(wo))) {
      return c.json({ error: "not_found" }, 404);
    }
    if (!roleAtLeast(roleAt(actor, wo.fields.site_id), "manager")) {
      return c.json({ error: "forbidden" }, 403);
    }
    return { actor, wo };
  };
  const audit = (
    c: Context<SyncEnv>,
    what: Parameters<SyncRuntime["audit"]>[0]["what"],
    detail: Record<string, unknown>,
  ) => {
    const session = c.get("session");
    runtime.audit({ who: session.person_id, what, node: session.node_id, ip: ipOf(c), detail });
  };

  m.get("/api/work-orders/:id/contractor-links", (c) => {
    const got = managedWorkOrder(c, c.req.param("id"));
    if (got instanceof Response) return got;
    c.header("Cache-Control", "no-store");
    return c.json({
      links: linksOfWorkOrder(runtime.db, got.wo.entity_id).map((l) => linkBody(runtime, l)),
    });
  });

  m.post("/api/work-orders/:id/contractor-links", async (c) => {
    const got = managedWorkOrder(c, c.req.param("id"));
    if (got instanceof Response) return got;
    const { wo } = got;
    const parsed = await readBody(c, JSON_BODY_MAX);
    if (!parsed.ok || parsed.photos.length > 0) return c.json({ error: "invalid" }, 400);
    const body = parsed.fields;
    const days = expiresDaysOf(body.expires_days);
    if (days === null) return c.json({ error: "invalid" }, 400);
    const status = statusOf(wo);
    if (status === "done" || status === "closed") {
      return c.json({ error: "work_order_closed" }, 409);
    }
    const siteId = str(wo.fields.site_id) ?? "";
    let name: string;
    let vendorId: string | null = null;
    if (body.vendor_id !== undefined && body.vendor_id !== null && body.vendor_id !== "") {
      const vendor =
        typeof body.vendor_id === "string"
          ? runtime.authority.store.get("vendor", body.vendor_id)
          : undefined;
      const scope = liveEditable(vendor) ? (vendor.fields.site_id ?? null) : undefined;
      if (!liveEditable(vendor) || (scope !== null && scope !== siteId)) {
        return c.json({ error: "vendor_not_found" }, 404);
      }
      vendorId = vendor.entity_id;
      name = (str(vendor.fields.name) ?? "").trim().slice(0, CONTRACTOR_NAME_MAX);
    } else {
      const raw = typeof body.name === "string" ? body.name.trim() : "";
      if (raw.length === 0 || raw.length > CONTRACTOR_NAME_MAX) {
        return c.json({ error: "invalid" }, 400);
      }
      name = raw;
    }
    if (runtime.contractorLinks.liveOn(wo.entity_id).length >= CONTRACTOR_LINKS_PER_WO) {
      return c.json({ error: "too_many_links" }, 409);
    }
    const now = runtime.now();
    const personId = ulid(now);
    const made = await runtime.instanceOps([
      {
        entity: "person",
        entity_id: personId,
        kind: "create",
        payload: {
          name,
          kind: "contractor",
          contractor_site_id: siteId,
          created_at: now,
          updated_at: now,
        },
      },
    ]);
    const refused = made.rejected[0];
    if (refused) return c.json({ error: "rejected", reason: refused.reason }, 409);
    const { token, hash } = newLinkToken();
    const session = c.get("session");
    const link: ContractorLinkRow = {
      id: ulid(now),
      token_hash: hash,
      work_order_id: wo.entity_id,
      site_id: siteId,
      person_id: personId,
      vendor_id: vendorId,
      name,
      created_by: session.person_id,
      created_at: now,
      expires_at: expiresAt(now, days),
      revoked_by: null,
      revoked_at: null,
      last_used_at: null,
    };
    insertLink(runtime.db, link);
    const detail: Record<string, unknown> = {
      link_id: link.id,
      work_order_id: wo.entity_id,
      person_id: personId,
      expires_at: link.expires_at,
    };
    if (vendorId) detail.vendor_id = vendorId;
    audit(c, "contractor_link_created", detail);
    const path = `/c/${token}`;
    const base = runtime.linkUrl();
    c.header("Cache-Control", "no-store");
    return c.json(
      {
        id: link.id,
        token,
        path,
        url: base ? `${base}${path}` : null,
        expires_at: link.expires_at,
        person_id: personId,
      },
      201,
    );
  });

  m.delete("/api/contractor-links/:id", (c) => {
    const actor = sessionActor(c.get("session"));
    if (!managerSomewhere(actor)) return c.json({ error: "forbidden" }, 403);
    const link = linkById(runtime.db, c.req.param("id"));
    const wo = link ? runtime.authority.store.get("work_order", link.work_order_id) : undefined;
    if (!link || (wo?.cls === "editable" && !canRead(actor, "work_order", rowOf(wo)))) {
      return c.json({ error: "not_found" }, 404);
    }
    if (!roleAtLeast(roleAt(actor, link.site_id), "manager")) {
      return c.json({ error: "forbidden" }, 403);
    }
    const session = c.get("session");
    if (revokeLink(runtime.db, link.id, session.person_id, runtime.now())) {
      audit(c, "contractor_link_revoked", { link_id: link.id, work_order_id: link.work_order_id });
    }
    return c.body(null, 204);
  });

  app.route("/", m);

  // ----- the contractor (contracts §99.5) -----

  const p = new Hono<ContractorEnv>();
  const PREFIX = "/api/contractor/:token";
  /** The link of the token, live, with its work order; every refusal is the same 404. */
  const resolve: MiddlewareHandler<ContractorEnv> = async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const ip = ipOf(c) ?? "unknown";
    const now = runtime.now();
    const verdict = refusals.check(`ip:${ip}`, now);
    if (!verdict.allowed) {
      runtime.audit({ what: "contractor_link_rate_limited", ip, detail: { scope: "address" } });
      c.header("Retry-After", String(verdict.retryAfterS));
      return c.json({ error: "too_many_attempts", retry_after_s: verdict.retryAfterS }, 429);
    }
    const token = c.req.param("token") ?? "";
    const link = isLinkToken(token) ? linkByTokenHash(runtime.db, linkTokenHash(token)) : undefined;
    const state = link ? runtime.contractorLinks.state(link) : null;
    const wo = link ? runtime.contractorLinks.workOrder(link) : undefined;
    if (!link || state !== "live" || !wo) {
      refusals.fail(`ip:${ip}`, now);
      runtime.audit({
        what: "contractor_link_refused",
        ip,
        detail: link ? { reason: state ?? "expired", link_id: link.id } : { reason: "unknown" },
      });
      return c.json({ error: "link_inactive" }, 404);
    }
    c.set("link", link);
    c.set("wo", wo);
    c.set("ip", ip);
    await next();
  };
  p.use(PREFIX, resolve);
  p.use(`${PREFIX}/*`, resolve);

  const auditUse = (c: Context<ContractorEnv>, action: string, reason?: string): void => {
    const link = c.get("link");
    const detail: Record<string, unknown> = {
      link_id: link.id,
      work_order_id: link.work_order_id,
      action,
    };
    if (reason) detail.reason = reason;
    runtime.audit({
      who: link.person_id,
      what: "contractor_link_used",
      node: runtime.signerNodeId,
      ip: c.get("ip"),
      detail,
    });
  };

  p.get(PREFIX, (c) => {
    const link = c.get("link");
    if (link.last_used_at === null) {
      runtime.audit({
        who: link.person_id,
        what: "contractor_link_opened",
        node: runtime.signerNodeId,
        ip: c.get("ip"),
        detail: { link_id: link.id, work_order_id: link.work_order_id },
      });
    }
    touchLink(runtime.db, link.id, runtime.now());
    return c.json(contractorView(runtime, link, c.get("wo")));
  });

  p.get(`${PREFIX}/files/:sha`, (c) => {
    const view = contractorView(runtime, c.get("link"), c.get("wo"));
    const sha = c.req.param("sha");
    const mime = contractorFiles(view).get(sha);
    const file = mime ? runtime.blobs.open(sha) : null;
    if (!mime || !file) return c.json({ error: "not_found" }, 404);
    const doc = view.documents.find((d) => d.sha === sha);
    return new Response(file.stream, {
      status: 200,
      headers: {
        "Content-Type": doc?.mime ?? blobMime(runtime, sha) ?? mime,
        "Content-Length": String(file.size),
        "Content-Disposition": contentDisposition(doc?.file_name ?? "photo"),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      },
    });
  });

  /**
   * One write of the page: the per-link limit, the batch through `signerOps`, the audit, the
   * answer. `writesOf` returns the batch or a refusal (status 400/409/413) before anything is
   * signed.
   */
  const write = async (
    c: Context<ContractorEnv>,
    action: string,
    writesOf: () => Promise<InstanceWrite[] | Response>,
  ): Promise<Response> => {
    const link = c.get("link");
    const now = runtime.now();
    const verdict = writes.check(`link:${link.id}`, now);
    if (!verdict.allowed) {
      runtime.audit({
        who: link.person_id,
        what: "contractor_link_rate_limited",
        ip: c.get("ip"),
        detail: { scope: "link", link_id: link.id },
      });
      c.header("Retry-After", String(verdict.retryAfterS));
      return c.json({ error: "too_many_attempts", retry_after_s: verdict.retryAfterS }, 429);
    }
    writes.fail(`link:${link.id}`, now);
    const batch = await writesOf();
    if (batch instanceof Response) return batch;
    const res = await runtime.signerOps(link.person_id, batch);
    touchLink(runtime.db, link.id, runtime.now());
    const refused = res.rejected[0];
    if (refused) {
      auditUse(c, action, refused.reason);
      return c.json({ error: "refused", reason: refused.reason }, 409);
    }
    auditUse(c, action);
    return c.json({ ok: true });
  };

  /** A status change of the work order (Start, Done) as `woStatusWrites` builds it. */
  const statusWrites = (
    link: ContractorLinkRow,
    wo: EditableState,
    to: WoStatus,
    extra?: Record<string, unknown>,
  ): InstanceWrite[] => {
    const now = runtime.now();
    return toInstanceWrites(
      woStatusWrites({
        workOrderId: wo.entity_id,
        from: statusOf(wo),
        to,
        personId: link.person_id,
        now,
        ...(extra ? { extra } : {}),
      }),
      now,
    );
  };

  p.post(`${PREFIX}/start`, (c) =>
    write(c, "start", async () => {
      const wo = c.get("wo");
      if (!contractorCan(statusOf(wo), false).start) return c.json({ error: "not_allowed" }, 409);
      return statusWrites(c.get("link"), wo, "in_progress");
    }),
  );

  p.post(`${PREFIX}/done`, (c) =>
    write(c, "done", async () => {
      const wo = c.get("wo");
      if (!contractorCan(statusOf(wo), false).done) return c.json({ error: "not_allowed" }, 409);
      const parsed = await readBody(c, JSON_BODY_MAX);
      if (!parsed.ok || parsed.photos.length > 0) return c.json({ error: "invalid" }, 400);
      const cause = parsed.fields.cause;
      if (cause !== undefined && cause !== null && typeof cause !== "string") {
        return c.json({ error: "invalid" }, 400);
      }
      const text = typeof cause === "string" ? cause.trim() : "";
      if (text.length > CONTRACTOR_TEXT_MAX) return c.json({ error: "invalid" }, 400);
      return statusWrites(c.get("link"), wo, "done", text ? { cause: text } : undefined);
    }),
  );

  p.post(`${PREFIX}/comments`, (c) =>
    write(c, "comment", async () => {
      const wo = c.get("wo");
      if (!contractorCan(statusOf(wo), false).comment) {
        return c.json({ error: "not_allowed" }, 409);
      }
      const parsed = await readBody(c, JSON_BODY_MAX);
      if (!parsed.ok || parsed.photos.length > 0) return c.json({ error: "invalid" }, 400);
      const raw = parsed.fields.body;
      const body = typeof raw === "string" ? raw.trim() : "";
      if (body.length === 0 || body.length > CONTRACTOR_COMMENT_MAX) {
        return c.json({ error: "invalid" }, 400);
      }
      return [
        {
          entity: "comment",
          entity_id: ulid(runtime.now()),
          kind: "append",
          payload: { entity: "work_order", entity_id: wo.entity_id, body },
        },
      ];
    }),
  );

  /** Files the photos as blobs of the contractor person; their shas, or the refusal. */
  const filePhotos = async (
    c: Context<ContractorEnv>,
    photos: File[],
  ): Promise<string[] | Response> => {
    const read: Array<{ bytes: Uint8Array; mime: ImageType }> = [];
    for (const photo of photos) {
      const one = await readPhoto(photo);
      if (one === "too_large") return c.json({ error: "too_large" }, 413);
      if (one === "invalid") return c.json({ error: "invalid" }, 400);
      read.push(one);
    }
    const shas: string[] = [];
    const now = runtime.now();
    for (const { bytes, mime } of read) {
      const sha = sha256Hex(bytes);
      if (!runtime.blobs.has(sha)) {
        runtime.blobs.writeChunk(sha, 0, bytes);
        const filed = await runtime.blobs.complete(sha, bytes.byteLength);
        if (!filed.ok) return c.json({ error: "internal_error" }, 500);
      }
      insertBlobRow(runtime.db, {
        sha256: sha,
        size: bytes.byteLength,
        mime,
        created_at: now,
        created_by: c.get("link").person_id,
      });
      shas.push(sha);
    }
    return shas;
  };

  const photoLink = (workOrderId: string, sha: string): InstanceWrite => ({
    entity: "attachment_link",
    entity_id: ulid(runtime.now()),
    kind: "append",
    payload: { blob_sha: sha, entity: "work_order", entity_id: workOrderId, kind: "photo" },
  });

  p.post(`${PREFIX}/photos`, (c) =>
    write(c, "photo", async () => {
      const wo = c.get("wo");
      if (!contractorCan(statusOf(wo), false).photo) return c.json({ error: "not_allowed" }, 409);
      const parsed = await readBody(c, PHOTOS_BODY_MAX);
      if (!parsed.ok) {
        return parsed.status === 413
          ? c.json({ error: "too_large" }, 413)
          : c.json({ error: "invalid" }, 400);
      }
      const { photos } = parsed;
      if (photos.length === 0 || photos.length > REPORT_PHOTOS_MAX) {
        return c.json({ error: "invalid" }, 400);
      }
      const shas = await filePhotos(c, photos);
      if (shas instanceof Response) return shas;
      return shas.map((sha) => photoLink(wo.entity_id, sha));
    }),
  );

  p.post(`${PREFIX}/answers`, (c) =>
    write(c, "answer", async () => {
      const wo = c.get("wo");
      const link = c.get("link");
      if (!contractorCan(statusOf(wo), isRound(runtime, wo.entity_id)).answer) {
        return c.json({ error: "not_allowed" }, 409);
      }
      const parsed = await readBody(c, REPORT_PHOTO_MAX_BYTES + MULTIPART_OVERHEAD);
      if (!parsed.ok) {
        return parsed.status === 413
          ? c.json({ error: "too_large" }, 413)
          : c.json({ error: "invalid" }, 400);
      }
      const { fields, photos } = parsed;
      const itemId = str(fields.item_id);
      const checklist = checklistOf(runtime, wo);
      const item = checklist?.items.find((i) => i.id === itemId);
      if (!item?.visible || item.kind === "section" || item.kind === "signature") {
        return c.json({ error: "invalid" }, 400);
      }
      const answer: Record<string, unknown> = {};
      const extra: InstanceWrite[] = [];
      switch (item.kind) {
        case "pass_fail": {
          const pass = fields.pass;
          const v =
            pass === true || pass === "true"
              ? true
              : pass === false || pass === "false"
                ? false
                : null;
          if (v === null || photos.length > 0) return c.json({ error: "invalid" }, 400);
          answer.pass = v;
          break;
        }
        case "text": {
          const text = typeof fields.text === "string" ? fields.text.trim() : "";
          if (!text || text.length > CONTRACTOR_TEXT_MAX || photos.length > 0) {
            return c.json({ error: "invalid" }, 400);
          }
          answer.text = text;
          break;
        }
        case "number": {
          const raw = fields.value;
          const value =
            typeof raw === "number"
              ? raw
              : typeof raw === "string" && raw.trim() !== ""
                ? Number(raw.trim().replace(",", "."))
                : Number.NaN;
          if (!Number.isFinite(value) || photos.length > 0) {
            return c.json({ error: "invalid" }, 400);
          }
          answer.value = value;
          break;
        }
        case "photo": {
          if (photos.length !== 1) return c.json({ error: "invalid" }, 400);
          const shas = await filePhotos(c, photos);
          if (shas instanceof Response) return shas;
          const sha = shas[0] as string;
          // Decision 5 of part VII: the answer's photo is also the work order's attachment.
          extra.push(photoLink(wo.entity_id, sha));
          answer.blob_sha = sha;
          break;
        }
        default:
          return c.json({ error: "invalid" }, 400);
      }
      const now = runtime.now();
      // Contracts §60.1: the first answer on an `open` work order starts it.
      const start = toInstanceWrites(
        checklistAutoStart({
          workOrder: wo,
          actor: runtime.contractorLinks.matrixActorOf(link),
          now,
        }),
        now,
      );
      return [
        ...start,
        ...extra,
        {
          entity: "checklist_result",
          entity_id: ulid(now),
          kind: "append",
          payload: { work_order_id: wo.entity_id, item_id: item.id, ...answer },
        },
      ];
    }),
  );

  app.route("/", p);
}

/** `LocalWrite`s of the shared helpers as `InstanceWrite`s: an append gets its fresh id. */
function toInstanceWrites(writes: readonly LocalWrite[], now: number): InstanceWrite[] {
  return writes.map((w) => ({
    entity: w.entity,
    entity_id: w.entity_id ?? ulid(now),
    kind: w.kind,
    payload: w.payload,
  }));
}
