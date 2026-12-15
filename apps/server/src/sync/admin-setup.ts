// Admin write endpoints of the macOS app's setup assistant (contracts §18, plan 5.3, 5.5): the
// plant (org + sites), a person's name and email, and the first work order. The app has no sync
// engine, so every change is an instance-signed op of the system actor, exactly like
// `POST /api/admin/people`. Session role `admin` only; every change is audited with the acting
// admin as `who`. Registered next to `registerAdminRoutes`.

import { isUlid, PRIORITIES, type Priority, ulid } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { ClientIp } from "./account.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { InstanceWrite, SyncRuntime } from "./runtime.ts";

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

const NAME_MAX = 200;
const EMAIL_MAX = 200;
const TIMEZONE_MAX = 64;
const DESCRIPTION_MAX = 20_000;

/** `ShortText` of @lkup/schema: trimmed, 1–200 characters. Null when the value is not one. */
function shortText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= NAME_MAX ? trimmed : null;
}

/**
 * The login of `POST /api/sign-in` (contracts §18): trimmed, at most 200 characters, exactly one
 * `@`, no whitespace. The person's Zod schema (`z.email()`) has the last word on the authority.
 */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > EMAIL_MAX) return null;
  if (/\s/.test(trimmed)) return null;
  const at = trimmed.indexOf("@");
  if (at <= 0 || at === trimmed.length - 1 || at !== trimmed.lastIndexOf("@")) return null;
  return trimmed;
}

/** An IANA zone name the runtime knows (`Intl` refuses unknown ones), 1–64 characters. */
function timezoneName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > TIMEZONE_MAX) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
  } catch {
    return null;
  }
  return trimmed;
}

function isUnixMs(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPriority(value: unknown): value is Priority {
  return typeof value === "string" && (PRIORITIES as readonly string[]).includes(value);
}

function str(fields: Record<string, unknown>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" ? v : null;
}

function num(fields: Record<string, unknown>, key: string): number | null {
  const v = fields[key];
  return typeof v === "number" ? v : null;
}

function live(state: EditableState | undefined): state is EditableState {
  return state !== undefined && !state.fields.deleted_at;
}

/** Oldest first: by `created_at`, then by id (ULIDs are time-ordered too). */
function byAge(a: EditableState, b: EditableState): number {
  return (
    (num(a.fields, "created_at") ?? 0) - (num(b.fields, "created_at") ?? 0) ||
    a.entity_id.localeCompare(b.entity_id)
  );
}

// ----- GET / PATCH /api/admin/plant -----

export interface PlantOrg {
  id: string;
  name: string;
  currency: string | null;
  /** Unix ms of the setup wizard's "Finish"; null until then (or after "Run the setup again"). */
  setup_completed_at: number | null;
}

export interface PlantSite {
  id: string;
  name: string;
  code: string | null;
  timezone: string;
  locale: string;
  currency: string;
}

/** `GET /api/admin/plant`: the live org and the live sites, oldest first. */
export interface PlantResponse {
  org: PlantOrg;
  sites: PlantSite[];
}

function liveOf(runtime: SyncRuntime, entity: string): EditableState[] {
  const out: EditableState[] = [];
  for (const state of runtime.authority.store.editable.values()) {
    if (state.entity === entity && live(state)) out.push(state);
  }
  return out.sort(byAge);
}

/** The live org's name (contracts §51: the trust profile's display name), or null before setup. */
export function orgNameOf(runtime: SyncRuntime): string | null {
  const org = liveOf(runtime, "org")[0];
  if (!org) return null;
  const name = str(org.fields, "name")?.trim() ?? "";
  return name.length > 0 ? name : null;
}

function plantOf(runtime: SyncRuntime): PlantResponse | null {
  const org = liveOf(runtime, "org")[0];
  if (!org) return null;
  return {
    org: {
      id: org.entity_id,
      name: str(org.fields, "name") ?? "",
      currency: str(org.fields, "currency"),
      setup_completed_at: num(org.fields, "setup_completed_at"),
    },
    sites: liveOf(runtime, "site").map((site) => ({
      id: site.entity_id,
      name: str(site.fields, "name") ?? "",
      code: str(site.fields, "code"),
      timezone: str(site.fields, "timezone") ?? "",
      locale: str(site.fields, "locale") ?? "",
      currency: str(site.fields, "currency") ?? "",
    })),
  };
}

// ----- work orders -----

/** One row of `GET /api/admin/work-orders` (contracts §18). */
export interface AdminWorkOrder {
  work_order_id: string;
  /** `WO-{n}` assigned by the authority; null only for a record that never got one. */
  number: string | null;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  type: string;
  site_id: string;
  assignee_id: string | null;
  created_at: number | null;
  updated_at: number | null;
  closed_at: number | null;
}

/** The engine's own reading of a state without the field: the schema default. */
function workOrderOf(state: EditableState): AdminWorkOrder {
  const f = state.fields;
  return {
    work_order_id: state.entity_id,
    number: str(f, "number"),
    title: str(f, "title") ?? "",
    description: str(f, "description"),
    status: str(f, "status") ?? "open",
    priority: str(f, "priority") ?? "medium",
    type: str(f, "type") ?? "corrective",
    site_id: str(f, "site_id") ?? "",
    assignee_id: str(f, "assignee_id"),
    created_at: num(f, "created_at"),
    updated_at: num(f, "updated_at"),
    closed_at: num(f, "closed_at"),
  };
}

export interface AdminSetupRouteOptions {
  /** Overrides `MIN_CLIENT_VERSION` (tests); the same gate as every other admin route (§7). */
  minClientVersion?: string;
  clientIp?: ClientIp;
}

export function registerAdminSetupRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: AdminSetupRouteOptions = {},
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
  for (const path of ["/api/admin/plant", "/api/admin/people/:id", "/api/admin/work-orders"]) {
    r.use(path, ...guards);
  }
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  const audit = (
    c: Context<SyncEnv>,
    what: "plant_updated" | "person_updated" | "work_order_created",
    detail: Record<string, unknown>,
  ) => {
    const session = c.get("session");
    runtime.audit({ who: session.person_id, what, node: session.node_id, ip: ipOf(c), detail });
  };
  const rejected = (c: Context, reason: string | undefined) =>
    c.json(reason ? { error: "rejected", reason } : { error: "rejected" }, 409);

  r.get("/api/admin/plant", (c) => {
    const plant = plantOf(runtime);
    return plant ? c.json(plant) : c.json({ error: "org_not_found" }, 404);
  });

  r.patch("/api/admin/plant", async (c) => {
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid" }, 400);
    const orgName = body.org_name === undefined ? undefined : shortText(body.org_name);
    const siteName = body.site_name === undefined ? undefined : shortText(body.site_name);
    const timezone = body.timezone === undefined ? undefined : timezoneName(body.timezone);
    if (orgName === null || siteName === null || timezone === null) {
      return c.json({ error: "invalid" }, 400);
    }
    const completedAt = body.setup_completed_at;
    if (completedAt !== undefined && completedAt !== null && !isUnixMs(completedAt)) {
      return c.json({ error: "invalid" }, 400);
    }
    if (body.site_id !== undefined && typeof body.site_id !== "string") {
      return c.json({ error: "invalid" }, 400);
    }
    const org = liveOf(runtime, "org")[0];
    if (!org) return c.json({ error: "org_not_found" }, 404);
    const siteId = (body.site_id as string | undefined) ?? runtime.defaultSiteId();
    const site = siteId ? runtime.authority.store.get("site", siteId) : undefined;
    if (site?.cls !== "editable" || !live(site)) {
      return c.json({ error: "site_not_found" }, 404);
    }

    // Only the given fields, and only those that differ from the live value.
    const now = runtime.now();
    const orgPatch: Record<string, unknown> = {};
    const sitePatch: Record<string, unknown> = {};
    const changed: string[] = [];
    const detail: Record<string, unknown> = { org_id: org.entity_id, site_id: site.entity_id };
    if (orgName !== undefined && orgName !== org.fields.name) {
      orgPatch.name = orgName;
      changed.push("org_name");
      detail.org_name = orgName;
    }
    if (completedAt !== undefined && completedAt !== (org.fields.setup_completed_at ?? null)) {
      orgPatch.setup_completed_at = completedAt;
      changed.push("setup_completed_at");
      detail.setup_completed_at = completedAt;
    }
    if (siteName !== undefined && siteName !== site.fields.name) {
      sitePatch.name = siteName;
      changed.push("site_name");
      detail.site_name = siteName;
    }
    if (timezone !== undefined && timezone !== site.fields.timezone) {
      sitePatch.timezone = timezone;
      changed.push("timezone");
      detail.timezone = timezone;
    }
    const writes: InstanceWrite[] = [];
    if (Object.keys(orgPatch).length > 0) {
      writes.push({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { ...orgPatch, updated_at: now },
      });
    }
    if (Object.keys(sitePatch).length > 0) {
      writes.push({
        entity: "site",
        entity_id: site.entity_id,
        kind: "update",
        payload: { ...sitePatch, updated_at: now },
      });
    }
    if (writes.length > 0) {
      const res = await runtime.instanceOps(writes);
      if (res.rejected.length > 0) return rejected(c, res.rejected[0]?.reason);
      audit(c, "plant_updated", { ...detail, fields: changed });
    }
    const plant = plantOf(runtime);
    return plant ? c.json(plant) : c.json({ error: "org_not_found" }, 404);
  });

  r.patch("/api/admin/people/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid" }, 400);
    const name = body.name === undefined ? undefined : shortText(body.name);
    if (name === null) return c.json({ error: "invalid" }, 400);
    // `email: null` clears the login; absent = unchanged.
    let email: string | null | undefined;
    if (body.email === null) email = null;
    else if (body.email !== undefined) {
      const normalized = normalizeEmail(body.email);
      if (normalized === null) return c.json({ error: "invalid" }, 400);
      email = normalized;
    }
    const person = runtime.authority.store.get("person", id);
    if (person?.cls !== "editable" || !live(person)) {
      return c.json({ error: "person_not_found" }, 404);
    }
    const patch: Record<string, unknown> = {};
    const fields: string[] = [];
    if (name !== undefined && name !== person.fields.name) {
      patch.name = name;
      fields.push("name");
    }
    // A person without a login has no `email` field or a null one.
    if (email !== undefined && email !== (person.fields.email ?? null)) {
      patch.email = email;
      fields.push("email");
    }
    if (fields.length > 0) {
      const res = await runtime.instanceOps([
        {
          entity: "person",
          entity_id: id,
          kind: "update",
          payload: { ...patch, updated_at: runtime.now() },
        },
      ]);
      if (res.rejected.length > 0) return rejected(c, res.rejected[0]?.reason);
      audit(c, "person_updated", { target: id, fields });
    }
    return c.body(null, 204);
  });

  r.post("/api/admin/work-orders", async (c) => {
    const body = await readJson(c);
    const title = shortText(body?.title);
    if (!body || title === null) return c.json({ error: "invalid" }, 400);
    const description = body.description;
    if (
      description !== undefined &&
      description !== null &&
      (typeof description !== "string" || description.length > DESCRIPTION_MAX)
    ) {
      return c.json({ error: "invalid" }, 400);
    }
    const priority = body.priority === undefined ? "medium" : body.priority;
    if (!isPriority(priority)) return c.json({ error: "invalid" }, 400);
    const assigneeId = body.assignee_id ?? undefined;
    if (assigneeId !== undefined && typeof assigneeId !== "string") {
      return c.json({ error: "invalid" }, 400);
    }
    if (body.site_id !== undefined && body.site_id !== null && typeof body.site_id !== "string") {
      return c.json({ error: "invalid" }, 400);
    }
    if (assigneeId !== undefined && !(isUlid(assigneeId) && runtime.livePerson(assigneeId))) {
      return c.json({ error: "person_not_found" }, 404);
    }
    // The site: the given one, else the assignee's lowest site, else the oldest live site.
    let siteId: string | undefined;
    if (typeof body.site_id === "string") {
      const site = runtime.authority.store.get("site", body.site_id);
      if (site?.cls !== "editable" || !live(site)) {
        return c.json({ error: "site_not_found" }, 404);
      }
      siteId = site.entity_id;
    } else {
      const actor = assigneeId === undefined ? undefined : runtime.authority.getActor(assigneeId);
      siteId = actor && actor.site_ids.length > 0 ? [...actor.site_ids].sort()[0] : undefined;
      siteId ??= runtime.defaultSiteId();
    }
    if (!siteId) return c.json({ error: "no_site" }, 409);

    const now = runtime.now();
    const workOrderId = ulid(now);
    const payload: Record<string, unknown> = {
      site_id: siteId,
      title,
      type: "corrective",
      status: "open",
      priority,
      created_at: now,
      updated_at: now,
    };
    if (typeof description === "string") payload.description = description;
    if (assigneeId !== undefined) payload.assignee_id = assigneeId;
    const res = await runtime.instanceOps([
      { entity: "work_order", entity_id: workOrderId, kind: "create", payload },
    ]);
    if (res.rejected.length > 0) return rejected(c, res.rejected[0]?.reason);
    const state = runtime.authority.store.get("work_order", workOrderId);
    const number = state?.cls === "editable" ? str(state.fields, "number") : null;
    audit(c, "work_order_created", {
      work_order_id: workOrderId,
      number,
      assignee_id: assigneeId ?? null,
    });
    return c.json({ work_order_id: workOrderId, number }, 201);
  });

  r.get("/api/admin/work-orders", (c) => {
    const assigneeId = c.req.query("assignee_id");
    if (assigneeId !== undefined && assigneeId.length === 0) {
      return c.json({ error: "invalid" }, 400);
    }
    const work_orders: AdminWorkOrder[] = [];
    for (const state of runtime.authority.store.editable.values()) {
      if (state.entity !== "work_order" || !live(state)) continue;
      if (assigneeId !== undefined && state.fields.assignee_id !== assigneeId) continue;
      work_orders.push(workOrderOf(state));
    }
    // Newest first.
    work_orders.sort(
      (a, b) =>
        (b.created_at ?? 0) - (a.created_at ?? 0) || b.work_order_id.localeCompare(a.work_order_id),
    );
    return c.json({ work_orders });
  });

  app.route("/", r);
}
