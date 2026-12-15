// The phase-1 world over HTTPS: the org and site the server seeds on first run, the admin node
// from setup.ts, and a manager, a technician and an operator on fresh phones — plus payload
// builders for the real entity shapes of `@lkup/schema` (contracts §1: no `id` in payloads).
// `ClientNode.localWrite` fills `created_at`/`updated_at`/`by`/`at`/`deleted_at` when omitted;
// the builders set them anyway so a payload reads like the row it produces.

import { DEFAULT_WO_NUMBER_FORMAT, formatNumber } from "@lkup/schema";
import type { EntityState, Payload } from "@lkup/sync";
import { expect, test } from "@playwright/test";
import { Admin } from "./admin.ts";
import type { EmulatedNode } from "./node.ts";
import { type Stand, standOrSkip } from "./stand.ts";
import type { SessionRole } from "./types.ts";

export interface World {
  stand: Stand;
  admin: Admin;
  org_id: string;
  site_id: string;
  manager: EmulatedNode;
  technician: EmulatedNode;
  operator: EmulatedNode;
  /** The three person nodes (not the admin). */
  all: EmulatedNode[];
}

/**
 * Builds the world for one scenario file. `tag` keeps people apart between files: the server is
 * shared by every scenario, so names, not ids, are what a human sees in its log.
 */
export async function createWorld(stand: Stand, tag: string): Promise<World> {
  const admin = await Admin.resume(stand);
  if (!admin) throw new Error("admin node from setup.ts has no live session");
  const { org_id, site_id } = await admin.seeded();
  const manager = await admin.pairPerson(`Manager ${tag}`, "manager", site_id);
  const technician = await admin.pairPerson(`Technician ${tag}`, "technician", site_id);
  const operator = await admin.pairPerson(`Operator ${tag}`, "operator", site_id);
  return {
    stand,
    admin,
    org_id,
    site_id,
    manager,
    technician,
    operator,
    all: [manager, technician, operator],
  };
}

/**
 * The per-file rig: `beforeAll` opens the stand (or skips the file while the server is not there)
 * and builds the world; tests call the returned accessor. `afterAll` closes the request context.
 */
export function useWorld(tag: string): () => World {
  let world: World | undefined;
  test.beforeAll(async () => {
    const stand = await standOrSkip();
    world = await createWorld(stand, tag);
  });
  test.afterAll(async () => {
    await world?.stand.close();
  });
  return () => {
    if (!world) throw new Error("world not built (beforeAll skipped or failed)");
    return world;
  };
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const now = () => Date.now();

/** `WO-{n}` per `DEFAULT_WO_NUMBER_FORMAT` (org-level formats arrive in 2a). */
export const woNumber = (n: number) => formatNumber(DEFAULT_WO_NUMBER_FORMAT, n);

// ----- payload builders (real shapes; the row id is op.entity_id, never in the payload) -----

export interface WorkOrderInput {
  site_id: string;
  title?: string;
  status?: "open";
  priority?: "low" | "medium" | "high" | "critical";
  type?: "corrective" | "preventive" | "inspection" | "other";
  assignee_id?: string | null;
  asset_id?: string | null;
  description?: string | null;
  due_at?: number | null;
  /** The request the work order came from (contracts §22). */
  source_request_id?: string | null;
}

/** `work_order` create payload: `WorkOrderInsertSchema` minus `id`. */
export function workOrder(input: WorkOrderInput): Payload {
  const t = now();
  return {
    created_at: t,
    updated_at: t,
    type: "corrective",
    title: "pump",
    status: "open",
    priority: "medium",
    assignee_id: null,
    ...input,
  };
}

/** `update` payload of an editable entity: the patch plus the required `updated_at`. */
export function patch(fields: Record<string, unknown>): Payload {
  return { ...fields, updated_at: now() };
}

/** `delete` payload of an editable entity (`DeletePayloadSchema`: `deleted_at` only). */
export function deletion(): Payload {
  return { deleted_at: now() };
}

/** The entities comments and attachments hang on (`COMMENTABLE_ENTITIES`, requests since §22). */
export type Commentable = "work_order" | "asset" | "location" | "request";

/** `comment` append payload: `{ by, at, entity, entity_id, body }` (`by` = the signed-in person). */
export function comment(
  by: EmulatedNode,
  entityId: string,
  body: string,
  entity: Commentable = "work_order",
): Payload {
  return { by: by.person_id, at: now(), entity, entity_id: entityId, body };
}

/** `attachment_link` append payload linking an uploaded blob to a record. */
export function attachment(
  by: EmulatedNode,
  blobSha: string,
  entityId: string,
  kind: "photo" | "document" | "other" = "photo",
  entity: Commentable = "work_order",
): Payload {
  return { by: by.person_id, at: now(), blob_sha: blobSha, entity, entity_id: entityId, kind };
}

/**
 * `request` create payload (contracts §22): reported by `by` (null = anonymous, which only the
 * server's `/api/report` or a manager writes), born `new`.
 */
export function request(
  by: EmulatedNode | null,
  siteId: string,
  title: string,
  extra: Record<string, unknown> = {},
): Payload {
  const t = now();
  return {
    created_at: t,
    updated_at: t,
    site_id: siteId,
    title,
    status: "new",
    priority: "medium",
    reporter_id: by?.person_id ?? null,
    ...extra,
  };
}

/** `site` create payload (admin only). */
export function site(orgId: string, name: string, code?: string): Payload {
  const t = now();
  return {
    created_at: t,
    updated_at: t,
    org_id: orgId,
    name,
    code: code ?? null,
    timezone: "America/Los_Angeles",
    locale: "en-US",
    currency: "USD",
  };
}

/** `membership` create payload (admin only). */
export function membership(personId: string, siteId: string, role: SessionRole): Payload {
  const t = now();
  return { created_at: t, updated_at: t, person_id: personId, site_id: siteId, role };
}

// ----- flows -----

/**
 * A work order created by `by` on the world's site, assigned to the technician unless `extra`
 * says otherwise, synced everywhere. Returns its id.
 */
export async function newWorkOrder(
  w: World,
  by: EmulatedNode,
  extra: Partial<WorkOrderInput> = {},
): Promise<string> {
  const op = await by.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({ site_id: w.site_id, assignee_id: w.technician.person_id, ...extra }),
  });
  await syncAll(w.all);
  return op.entity_id;
}

/** Two rounds so everyone sees everyone's confirmations. */
export async function syncAll(nodes: readonly EmulatedNode[], rounds = 2): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    for (const n of nodes) await n.syncOnce();
  }
}

/**
 * Every node has an empty outbox and a replica equal to the server projection filtered for that
 * node — a fresh `GET /sync/bootstrap`, which is the only view of the projection the server
 * exposes. Both sides sort states by entity key, so deep equality is the test.
 */
export async function expectConverged(nodes: readonly EmulatedNode[]): Promise<void> {
  for (const n of nodes) {
    expect(n.client.pendingOps(), `${n.label}: outbox`).toEqual([]);
    const boot = await n.bootstrap();
    expect(n.client.replica.snapshot(), `${n.label}: replica vs bootstrap`).toEqual(boot.states);
  }
}

/** Ids of `entity` records in a state list. */
export function idsOf(states: readonly EntityState[], entity: string): string[] {
  return states
    .filter((s) => s.entity === entity)
    .map((s) => s.entity_id)
    .sort();
}

/** Field `field` of a state, if editable. */
export function fieldOf(state: EntityState | undefined, field: string): unknown {
  return state?.fields[field];
}
