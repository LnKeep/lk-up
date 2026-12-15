// Problem reports without sign-in (contracts §22; plan 4.1, 4.2, 4.3 item 2a). The public
// `/report` page asks `GET /api/report/context` for the least it needs (the org's name, the sites,
// the asset of a QR code) and sends `POST /api/report` — JSON, or multipart with up to three
// photos. The server files the photos as blobs of the system actor, then commits the `request`
// create (`reporter_id: null`) and one `attachment_link` append per photo as instance-signed ops,
// exactly like the admin endpoints. `stopped=true` with an asset also records the stop
// (contracts §29): a `downtime_event` (`unspecified`, as an anonymous reporter never chose a
// reason, §144; `reported_by: null`) in the same batch, or, when the asset is already down, the
// request is linked to that ongoing event. On unless
// `org.settings.anonymous_reports` is `false`; ten reports per ten minutes per peer address;
// every report is audited (`request_reported`). Contracts §65.2–65.3: the context also lists the
// request fields shown on the page (`on_report`) and the work-order categories («What kind of
// problem?»); the report may carry a `category_id` and `custom` values by field key, written as
// `custom_field_value` creates in the same batch; a required field left empty is
// `400 field_required { field }`. Contracts §66.4: the poster's QR opens `/report?s=<site>&l=<location>`;
// the context names that location (`?l=`, its path and site) and the report may carry a
// `location_id` — a live location, on the report's site. Contracts §66.6: the page shows the org's
// logo through `GET /api/report/logo` — exactly the live org's `settings.logo_sha`, never a sha from
// the request, so the anonymous page never touches `/blobs`.

import { createHash } from "node:crypto";
import {
  type CustomValue,
  DEFAULT_DOWNTIME_REASON,
  isUlid,
  logoShaOf,
  PRIORITIES,
  type Priority,
  reportsEnabled,
  ulid,
  valueFitsKind,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import type { ClientIp } from "./account.ts";
import { insertBlobRow, type LogoFile, logoFileOf, readBodyCapped } from "./blobs.ts";
import { IMAGE_TYPES, type ImageType, photoType } from "./file-type.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import { RateLimiter } from "./ratelimit.ts";
import type { InstanceWrite, SyncRuntime } from "./runtime.ts";

export const REPORT_LIMIT = 10;
export const REPORT_WINDOW_MS = 10 * 60 * 1000;
export const REPORT_TITLE_MAX = 200;
export const REPORT_DESCRIPTION_MAX = 5_000;
/** `name` and `contact`. */
export const REPORT_FIELD_MAX = 200;
export const REPORT_PHOTOS_MAX = 3;
export const REPORT_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
/** Room for the multipart boundaries and the text fields next to three full-size photos. */
const MULTIPART_OVERHEAD = 256 * 1024;
export const REPORT_BODY_MAX = REPORT_PHOTOS_MAX * REPORT_PHOTO_MAX_BYTES + MULTIPART_OVERHEAD;

/**
 * Raster images only. `image/svg+xml` is refused on purpose: an SVG can carry script, and a blob is
 * served from the app's own origin with its stored type — an anonymous upload must never run there.
 * Contracts §130: the list is the sniffer's (`file-type.ts`); a photo's type is decided from its bytes.
 */
export const REPORT_PHOTO_TYPES: readonly string[] = IMAGE_TYPES;

/** A request field shown on the public page (contracts §65.2): only what the input needs. */
export interface ReportField {
  key: string;
  label: string;
  kind: string;
  options: string[];
  required: boolean;
}

/** `GET /api/report/context`: what the public page needs, nothing more. */
export interface ReportContext {
  org_name: string;
  sites: Array<{ id: string; name: string }>;
  asset?: { id: string; code: string | null; name: string; site_id: string };
  /** Contracts §66.4: the location of a poster's QR (`?l=`): its path ("Plant / Hall A"). */
  location?: { id: string; name: string; site_id: string };
  /** Contracts §65.2: the live request fields marked `on_report`, in their order. */
  fields: ReportField[];
  /** Contracts §65.3: the live work-order categories, by name («What kind of problem?»). */
  categories: Array<{ id: string; name: string }>;
  /**
   * Contracts §66.6: `"/api/report/logo?v=<first 12 hex of the sha>"` while the org has a logo the
   * server holds (PNG/JPEG); absent otherwise.
   */
  logo?: string;
}

/** The path of the logo on `/report` (contracts §66.6); `v` changes with the logo. */
export function reportLogoPath(sha: string): string {
  return `/api/report/logo?v=${sha.slice(0, 12)}`;
}

/** Whether an `If-None-Match` header names the entity tag `"<sha>"` (a weak one or `*` too). */
export function etagMatches(header: string | undefined, sha: string): boolean {
  if (!header) return false;
  return header.split(",").some((tag) => {
    const t = tag.trim().replace(/^W\//, "");
    return t === "*" || t === `"${sha}"`;
  });
}

export interface ReportRouteOptions {
  clientIp?: ClientIp;
  /** Injected in tests; default 10 reports per 10 minutes per peer address. */
  limiter?: RateLimiter;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(fields: Record<string, unknown>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" ? v : null;
}

function live(state: EditableState | undefined): state is EditableState {
  return state !== undefined && state.cls === "editable" && !state.fields.deleted_at;
}

function liveOf(runtime: SyncRuntime, entity: string): EditableState[] {
  const out: EditableState[] = [];
  for (const state of runtime.authority.store.editable.values()) {
    if (state.entity === entity && live(state)) out.push(state);
  }
  // Oldest first: by `created_at`, then by id (ULIDs are time-ordered too).
  return out.sort(
    (a, b) =>
      Number(a.fields.created_at ?? 0) - Number(b.fields.created_at ?? 0) ||
      a.entity_id.localeCompare(b.entity_id),
  );
}

function liveRecord(runtime: SyncRuntime, entity: string, id: unknown): EditableState | null {
  if (typeof id !== "string" || !isUlid(id)) return null;
  const state = runtime.authority.store.get(entity, id);
  return state?.cls === "editable" && live(state) ? state : null;
}

/** `stopped`: a JSON boolean or a form value; absent or empty is "no". Null = not a yes/no. */
function yesNo(value: unknown): boolean | null {
  if (value === undefined || value === null || value === "" || value === false) return false;
  if (value === true) return true;
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "on" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "off" || v === "no") return false;
  return null;
}

/**
 * The ongoing downtime a stop reported now joins (contracts §29): the asset's live events without
 * an end, newest start first. The request goes to the newest one that has no request yet; when
 * every ongoing one already has its request, nothing changes.
 */
export function ongoingDowntime(runtime: SyncRuntime, assetId: string): EditableState[] {
  return liveOf(runtime, "downtime_event")
    .filter((d) => d.fields.asset_id === assetId && d.fields.ended_at == null)
    .sort(
      (a, b) =>
        Number(b.fields.started_at ?? 0) - Number(a.fields.started_at ?? 0) ||
        b.entity_id.localeCompare(a.entity_id),
    );
}

/** "Plant / Hall A": a live location and its parents, as the app names it. */
function locationName(runtime: SyncRuntime, location: EditableState): string {
  const names: string[] = [];
  const seen = new Set<string>();
  let cursor: EditableState | null = location;
  while (cursor && !seen.has(cursor.entity_id)) {
    seen.add(cursor.entity_id);
    names.unshift(str(cursor.fields, "name") ?? "");
    cursor = liveRecord(runtime, "location", cursor.fields.parent_id);
  }
  return names.join(" / ");
}

/** The live request field definitions shown on `/report`, by position then label. */
export function reportFieldDefs(runtime: SyncRuntime): Array<ReportField & { id: string }> {
  return liveOf(runtime, "custom_field_def")
    .filter((d) => d.fields.entity === "request" && d.fields.on_report === true)
    .map((d) => ({
      id: d.entity_id,
      key: str(d.fields, "key") ?? "",
      label: str(d.fields, "label") ?? "",
      kind: str(d.fields, "kind") ?? "text",
      options: Array.isArray(d.fields.options)
        ? d.fields.options.filter((o): o is string => typeof o === "string")
        : [],
      required: d.fields.required === true,
      position: typeof d.fields.position === "number" ? d.fields.position : 0,
    }))
    .sort(
      (a, b) =>
        a.position - b.position || a.label.localeCompare(b.label) || a.id.localeCompare(b.id),
    )
    .map(({ position: _position, ...field }) => field);
}

/** The live work-order categories (contracts §65.3), by name. */
export function reportCategories(runtime: SyncRuntime): Array<{ id: string; name: string }> {
  return liveOf(runtime, "category")
    .filter((c) => c.fields.applies_to === "work_order")
    .map((c) => ({ id: c.entity_id, name: str(c.fields, "name") ?? "" }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/**
 * One custom value as sent: JSON keeps its type; a multipart form sends text, so a number field
 * takes a numeric text, a yes/no field `true`/`false`, a date field unix ms or `YYYY-MM-DD` (noon
 * UTC). Empty is null. Undefined: not a value of this kind.
 */
export function reportValue(kind: string, raw: unknown): CustomValue | undefined {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (text === "") return null;
    switch (kind) {
      case "number": {
        const n = Number(text.replace(",", "."));
        return Number.isFinite(n) ? n : undefined;
      }
      case "boolean":
        return yesNo(text) ?? undefined;
      case "date": {
        if (/^\d+$/.test(text)) return Number(text);
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
        return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12) : undefined;
      }
      default:
        return text;
    }
  }
  if (typeof raw === "number" || typeof raw === "boolean") return raw;
  return undefined;
}

/** Whether a value leaves a required field empty (an unticked box counts as empty). */
function emptyValue(value: CustomValue): boolean {
  return value === null || value === "" || value === false;
}

function isPriority(value: unknown): value is Priority {
  return typeof value === "string" && (PRIORITIES as readonly string[]).includes(value);
}

/**
 * An optional text field: absent or blank → undefined; too long or not a string → null (invalid);
 * otherwise the trimmed value.
 */
function optionalText(value: unknown, max: number): string | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= max ? trimmed : null;
}

type Parsed =
  | { ok: true; fields: Record<string, unknown>; photos: File[] }
  | { ok: false; status: 400 | 413 };

/** JSON or multipart, read with a hard cap before anything is parsed. */
async function parseReportBody(c: Context): Promise<Parsed> {
  // The multipart boundary is case-sensitive: compare in lower case, parse with the original.
  const header = c.req.header("content-type") ?? "";
  const type = header.toLowerCase();
  const declared = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > REPORT_BODY_MAX) return { ok: false, status: 413 };
  const raw = await readBodyCapped(c.req.raw.body, REPORT_BODY_MAX);
  if (raw === null) return { ok: false, status: 413 };
  if (type.startsWith("multipart/form-data")) {
    let form: FormData;
    try {
      // `readBodyCapped` allocates a fresh ArrayBuffer; the cast only narrows the generic.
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
  if (type.startsWith("application/json")) {
    try {
      const body: unknown = JSON.parse(new TextDecoder().decode(raw));
      return isRecord(body) ? { ok: true, fields: body, photos: [] } : { ok: false, status: 400 };
    } catch {
      return { ok: false, status: 400 };
    }
  }
  return { ok: false, status: 400 };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function registerReportRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: ReportRouteOptions = {},
): void {
  const r = new Hono();
  const limiter =
    opts.limiter ?? new RateLimiter({ attempts: REPORT_LIMIT, windowMs: REPORT_WINDOW_MS });
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;

  const notRestoring: MiddlewareHandler = async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  };

  /** The live org, or null; its settings decide whether anonymous reports are on. */
  const orgOf = () => liveOf(runtime, "org")[0] ?? null;
  const disabled = (c: Context) => c.json({ error: "reports_disabled" }, 403);
  /** Contracts §66.6: the org's logo file the page may show, or null. */
  const logoOf = (org: EditableState): LogoFile | null =>
    logoFileOf(runtime.db, runtime.blobs, logoShaOf(org.fields.settings));

  r.get("/api/report/context", notRestoring, (c) => {
    const org = orgOf();
    if (!org || !reportsEnabled(org.fields.settings)) return disabled(c);
    c.header("Cache-Control", "no-store");
    const body: ReportContext = {
      org_name: str(org.fields, "name") ?? "",
      sites: liveOf(runtime, "site").map((s) => ({
        id: s.entity_id,
        name: str(s.fields, "name") ?? "",
      })),
      fields: reportFieldDefs(runtime).map(({ id: _id, ...field }) => field),
      categories: reportCategories(runtime),
    };
    const logo = logoOf(org);
    if (logo) body.logo = reportLogoPath(logo.sha);
    const asset = liveRecord(runtime, "asset", c.req.query("a"));
    if (asset) {
      body.asset = {
        id: asset.entity_id,
        code: str(asset.fields, "code"),
        name: str(asset.fields, "name") ?? "",
        site_id: str(asset.fields, "site_id") ?? "",
      };
    }
    const location = liveRecord(runtime, "location", c.req.query("l"));
    if (location) {
      body.location = {
        id: location.entity_id,
        name: locationName(runtime, location),
        site_id: str(location.fields, "site_id") ?? "",
      };
    }
    return c.json(body);
  });

  // Contracts §66.6: the bytes of exactly the live org's logo. No session; nothing of the request
  // (no query parameter, no sha) chooses what is served.
  r.get("/api/report/logo", notRestoring, (c) => {
    const org = orgOf();
    if (!org || !reportsEnabled(org.fields.settings)) return disabled(c);
    const logo = logoOf(org);
    const file = logo ? runtime.blobs.open(logo.sha) : null;
    if (!logo || !file) return c.json({ error: "not_found" }, 404);
    const headers: Record<string, string> = {
      "Content-Type": logo.mime,
      "Content-Length": String(file.size),
      "Cache-Control": "no-cache",
      ETag: `"${logo.sha}"`,
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
    };
    if (etagMatches(c.req.header("if-none-match"), logo.sha)) {
      file.stream.cancel().catch(() => {});
      const { "Content-Length": _length, ...rest } = headers;
      return new Response(null, { status: 304, headers: rest });
    }
    return new Response(file.stream, { status: 200, headers });
  });

  r.post("/api/report", notRestoring, async (c) => {
    const org = orgOf();
    if (!org || !reportsEnabled(org.fields.settings)) return disabled(c);
    const ip = ipOf(c);
    const now = runtime.now();
    // Every attempt counts, sent or refused: the limit guards the parsing as much as the log.
    const key = `ip:${ip ?? "unknown"}`;
    const verdict = limiter.check(key, now);
    if (!verdict.allowed) {
      c.header("Retry-After", String(verdict.retryAfterS));
      return c.json({ error: "too_many_reports", retry_after_s: verdict.retryAfterS }, 429);
    }
    limiter.fail(key, now);

    const parsed = await parseReportBody(c);
    if (!parsed.ok) {
      return parsed.status === 413
        ? c.json({ error: "too_large" }, 413)
        : c.json({ error: "invalid" }, 400);
    }
    const { fields, photos } = parsed;
    const invalid = () => c.json({ error: "invalid" }, 400);

    const titleRaw = fields.title;
    if (typeof titleRaw !== "string") return invalid();
    const title = titleRaw.trim();
    if (title.length === 0 || title.length > REPORT_TITLE_MAX) return invalid();
    const description = optionalText(fields.description, REPORT_DESCRIPTION_MAX);
    const name = optionalText(fields.name, REPORT_FIELD_MAX);
    const contact = optionalText(fields.contact, REPORT_FIELD_MAX);
    if (description === null || name === null || contact === null) return invalid();
    const priority =
      fields.priority === undefined || fields.priority === "" ? "medium" : fields.priority;
    if (!isPriority(priority)) return invalid();
    const stopped = yesNo(fields.stopped);
    if (stopped === null) return invalid();
    if (photos.length > REPORT_PHOTOS_MAX) return invalid();
    // Contracts §130: the type is decided from the bytes (read once, filed below), never from the
    // part's own `Content-Type`, which Bun's `formData()` does not keep.
    const read: Array<{ bytes: Uint8Array; mime: ImageType }> = [];
    for (const photo of photos) {
      if (photo.size === 0) return invalid();
      if (photo.size > REPORT_PHOTO_MAX_BYTES) return c.json({ error: "too_large" }, 413);
      const bytes = new Uint8Array(await photo.arrayBuffer());
      const mime = photoType(bytes);
      if (!mime) return invalid();
      read.push({ bytes, mime });
    }

    // The asset (optional) and the site: the given one, else the asset's, else the oldest.
    const assetId = fields.asset_id === "" ? undefined : fields.asset_id;
    const siteIdRaw = fields.site_id === "" ? undefined : fields.site_id;
    const asset = assetId === undefined ? null : liveRecord(runtime, "asset", assetId);
    if (assetId !== undefined && !asset) return invalid();
    let siteId: string | undefined;
    if (siteIdRaw !== undefined) {
      const site = liveRecord(runtime, "site", siteIdRaw);
      if (!site) return invalid();
      siteId = site.entity_id;
    }
    const assetSite = asset ? (str(asset.fields, "site_id") ?? undefined) : undefined;
    if (siteId && assetSite && siteId !== assetSite) return invalid();
    // Contracts §66.4: the location of the poster, on the same site as the rest.
    const locationRaw = fields.location_id === "" ? undefined : fields.location_id;
    const location =
      locationRaw === undefined ? null : liveRecord(runtime, "location", locationRaw);
    if (locationRaw !== undefined && !location) return invalid();
    const locationSite = location ? (str(location.fields, "site_id") ?? undefined) : undefined;
    if (
      locationSite &&
      ((siteId && siteId !== locationSite) || (assetSite && assetSite !== locationSite))
    ) {
      return invalid();
    }
    siteId ??= assetSite ?? locationSite ?? liveOf(runtime, "site")[0]?.entity_id;
    if (!siteId) return c.json({ error: "no_site" }, 409);

    // Contracts §65.3: the kind of problem, a live work-order category.
    const categoryRaw = fields.category_id === "" ? undefined : fields.category_id;
    const category =
      categoryRaw === undefined ? null : liveRecord(runtime, "category", categoryRaw);
    if (categoryRaw !== undefined && category?.fields.applies_to !== "work_order") return invalid();

    // Contracts §65.2: the custom values by field key — only fields shown on this page.
    let customRaw: unknown = fields.custom;
    if (typeof customRaw === "string") {
      try {
        customRaw = customRaw.trim() === "" ? undefined : JSON.parse(customRaw);
      } catch {
        return invalid();
      }
    }
    if (customRaw !== undefined && customRaw !== null && !isRecord(customRaw)) return invalid();
    const sentValues = (customRaw ?? {}) as Record<string, unknown>;
    const defs = reportFieldDefs(runtime);
    for (const key of Object.keys(sentValues)) {
      if (!defs.some((d) => d.key === key)) return invalid();
    }
    const custom: Array<{ def_id: string; value: CustomValue }> = [];
    for (const def of defs) {
      const value = reportValue(def.kind, sentValues[def.key]);
      if (value === undefined || !valueFitsKind(def.kind, def.options, value)) return invalid();
      if (def.required && emptyValue(value)) {
        return c.json({ error: "field_required", field: def.key }, 400);
      }
      if (!emptyValue(value)) custom.push({ def_id: def.id, value });
    }

    // Photos first ("operations first, then blobs" does not apply: the server holds both).
    const shas: string[] = [];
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
        created_by: SYSTEM_ACTOR_ID,
      });
      shas.push(sha);
    }

    const requestId = ulid(now);
    const payload: Record<string, unknown> = {
      site_id: siteId,
      title,
      priority,
      status: "new",
      reporter_id: null,
      created_at: now,
      updated_at: now,
    };
    if (asset) payload.asset_id = asset.entity_id;
    if (location) payload.location_id = location.entity_id;
    if (category) payload.category_id = category.entity_id;
    if (description !== undefined) payload.description = description;
    if (name !== undefined) payload.reporter_name = name;
    if (contact !== undefined) payload.reporter_contact = contact;
    const writes: InstanceWrite[] = [
      { entity: "request", entity_id: requestId, kind: "create", payload },
      ...shas.map(
        (sha): InstanceWrite => ({
          entity: "attachment_link",
          entity_id: ulid(now),
          kind: "append",
          payload: {
            blob_sha: sha,
            entity: "request",
            entity_id: requestId,
            kind: "photo",
            by: SYSTEM_ACTOR_ID,
            at: now,
          },
        }),
      ),
      ...custom.map(
        (v): InstanceWrite => ({
          entity: "custom_field_value",
          entity_id: ulid(now),
          kind: "create",
          payload: {
            site_id: siteId,
            entity: "request",
            entity_id: requestId,
            def_id: v.def_id,
            value: v.value,
            created_at: now,
            updated_at: now,
          },
        }),
      ),
    ];
    // The machine is stopped (contracts §29): a new downtime event, or the request joins the
    // asset's ongoing one when that has no request yet. Without an asset there is nothing to stop.
    let downtimeId: string | null = null;
    const downtimeOp = ulid(now);
    if (stopped && asset) {
      const ongoing = ongoingDowntime(runtime, asset.entity_id);
      if (ongoing.length === 0) {
        downtimeId = ulid(now);
        writes.push({
          entity: "downtime_event",
          entity_id: downtimeId,
          kind: "create",
          op_id: downtimeOp,
          payload: {
            site_id: siteId,
            asset_id: asset.entity_id,
            started_at: now,
            reason: DEFAULT_DOWNTIME_REASON,
            request_id: requestId,
            reported_by: null,
            created_at: now,
            updated_at: now,
          },
        });
      } else {
        const free = ongoing.find((d) => d.fields.request_id == null);
        if (free) {
          downtimeId = free.entity_id;
          writes.push({
            entity: "downtime_event",
            entity_id: free.entity_id,
            kind: "update",
            op_id: downtimeOp,
            payload: { request_id: requestId, updated_at: now },
          });
        }
      }
    }
    const res = await runtime.instanceOps(writes);
    // The report stands on the request and its photos; a refused downtime op (the asset's events
    // changed in between) leaves the report sent and the stop for the triage to record.
    const refused = res.rejected.filter((r) => r.op_id !== downtimeOp);
    if (refused.length > 0) {
      const reason = refused[0]?.reason;
      return c.json(reason ? { error: "rejected", reason } : { error: "rejected" }, 409);
    }
    if (res.rejected.length > 0) downtimeId = null;
    const state = runtime.authority.store.get("request", requestId);
    const number = state?.cls === "editable" ? str(state.fields, "number") : null;
    const detail: Record<string, unknown> = {
      request_id: requestId,
      number,
      ip,
      photos: shas.length,
    };
    if (custom.length > 0) detail.fields = custom.length;
    if (downtimeId) detail.downtime_id = downtimeId;
    runtime.audit({ what: "request_reported", ip, detail });
    return c.json({ request_id: requestId, number }, 201);
  });

  app.route("/", r);
}
