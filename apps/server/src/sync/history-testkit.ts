// A plant for the history tests (contracts §117): two sites, an admin, a manager, a technician, two
// operators and a viewer at the main site, a technician at the other one — each with a paired
// device — and a work order that has been through every kind of write the history shows.

import { ulid } from "@lkup/schema";
import { expect } from "vitest";
import type { ChangeLogRow } from "./change-log.ts";
import { HISTORY_MONEY_FIELDS, type HistoryAnswer } from "./history-routes.ts";
import { storeroomIdOf } from "./storerooms.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
  woPayload,
} from "./testkit.ts";

export const historyServers: TestServer[] = [];

export interface HistoryWorld {
  s: TestServer;
  site: string;
  other: string;
  admin: TestClient;
  mia: TestClient;
  tom: TestClient;
  /** Operator, assigned to the main work order. */
  olive: TestClient;
  /** Operator with nothing assigned. */
  oscar: TestClient;
  vic: TestClient;
  eve: TestClient;
  everyone: TestClient[];
}

export async function historyWorld(): Promise<HistoryWorld> {
  const s = await createTestServer();
  historyServers.push(s);
  const admin = await pairClient(s, FIRST_INVITE, "browser", "Office PC");
  const site = mainSiteId(s);
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  const other = ulid(s.clock.now());
  const created = await s.runtime.instanceOps([
    {
      entity: "site",
      entity_id: other,
      kind: "create",
      payload: {
        org_id: org,
        name: "Plant B",
        timezone: "UTC",
        locale: "en-US",
        currency: "USD",
        created_at: s.clock.now(),
        updated_at: s.clock.now(),
      },
    },
  ]);
  expect(created.rejected).toEqual([]);
  const pair = async (
    name: string,
    role: "manager" | "technician" | "operator" | "viewer",
    at = site,
  ) => pairClient(s, (await inviteFor(admin, name, role, at)).code, "phone", name);
  const mia = await pair("Mia", "manager");
  const tom = await pair("Tom", "technician");
  const olive = await pair("Olive", "operator");
  const oscar = await pair("Oscar", "operator");
  const vic = await pair("Vic", "viewer");
  const eve = await pair("Eve", "technician", other);
  const everyone = [admin, mia, tom, olive, oscar, vic, eve];
  for (const c of everyone) await c.sync();
  return { s, site, other, admin, mia, tom, olive, oscar, vic, eve, everyone };
}

/** Syncs every device twice (a push, then what the others pushed). */
export async function syncAll(w: HistoryWorld): Promise<void> {
  for (let i = 0; i < 2; i++) for (const c of w.everyone) await c.sync();
}

/** A local write by one device, synced at once; the write must be accepted. */
export async function write(
  w: HistoryWorld,
  by: TestClient,
  entity: string,
  kind: "create" | "update" | "append" | "retract" | "delete",
  payload: Record<string, unknown>,
  entityId?: string,
): Promise<string> {
  w.s.clock.advance(1000);
  const op = await by.node.localWrite({
    entity,
    kind,
    payload,
    ...(entityId === undefined ? {} : { entity_id: entityId }),
  });
  const out = await by.sync();
  expect(out.push?.rejected, `${entity} ${kind}`).toEqual([]);
  return op.entity_id;
}

export interface Plant {
  /** The work order everything below belongs to; Olive (operator) is its assignee. */
  wo: string;
  /** A second work order Olive does not work on. */
  hidden: string;
  asset: string;
  part: string;
  entry: string;
  cost: string;
  movement: string;
  reservation: string;
}

/** The history of one work order: created, edited, started, worked on, costed, stocked. */
export async function buildPlant(w: HistoryWorld): Promise<Plant> {
  const { s, site, mia, tom, olive } = w;
  const room = storeroomIdOf(site);
  const asset = await write(w, mia, "asset", "create", {
    site_id: site,
    name: "Press 1",
    purchase_cost: 12000,
  });
  const part = await write(w, mia, "part", "create", {
    site_id: site,
    name: "Bearing 6205",
    unit: "pc",
    unit_cost: 7.5,
  });
  const wo = await write(
    w,
    mia,
    "work_order",
    "create",
    woPayload(site, s.clock.now(), {
      title: "Press 1 seal",
      assignee_id: olive.person_id,
      asset_id: asset,
    }),
  );
  const hidden = await write(
    w,
    mia,
    "work_order",
    "create",
    woPayload(site, s.clock.now(), { title: "Press 2 belt" }),
  );
  await write(w, mia, "work_order", "update", { priority: "high" }, wo);
  await write(w, tom, "work_order", "update", { status: "in_progress" }, wo);
  await write(w, tom, "wo_status_transition", "append", {
    work_order_id: wo,
    from_status: "open",
    to_status: "in_progress",
  });
  const entry = await write(w, tom, "labor_entry", "append", {
    site_id: site,
    work_order_id: wo,
    person_id: tom.person_id,
    minutes: 90,
    rate_at: 40,
    worked_on: s.clock.now(),
  });
  const cost = await write(w, mia, "additional_cost", "append", {
    site_id: site,
    work_order_id: wo,
    amount: 250,
    label: "Crane hire",
  });
  await write(w, tom, "comment", "append", {
    entity: "work_order",
    entity_id: wo,
    body: "Seal is worn",
  });
  const movement = await write(w, mia, "inventory_movement", "append", {
    site_id: site,
    part_id: part,
    storeroom_id: room,
    delta: 10,
    reason: "receipt",
    unit_cost_at: 7.5,
  });
  await write(w, mia, "inventory_movement", "append", {
    site_id: site,
    part_id: part,
    storeroom_id: room,
    delta: -1,
    reason: "consumption",
    work_order_id: wo,
    unit_cost_at: 7.5,
  });
  const reservation = await write(w, mia, "part_reservation", "create", {
    site_id: site,
    work_order_id: wo,
    part_id: part,
    storeroom_id: room,
    qty: 2,
  });
  await write(w, mia, "work_order", "update", { priority: "critical" }, wo);
  await syncAll(w);
  return { wo, hidden, asset, part, entry, cost, movement, reservation };
}

/** `GET /api/history/:entity/:id` as one device, with the query string as given. */
export async function history(
  _w: HistoryWorld,
  as: TestClient,
  entity: string,
  id: string,
  query = "",
): Promise<{ status: number; body: Record<string, unknown> & Partial<HistoryAnswer> }> {
  const res = await as.fetch(`/api/history/${entity}/${id}${query === "" ? "" : `?${query}`}`);
  const text = await res.text();
  return {
    status: res.status,
    body: (text ? JSON.parse(text) : {}) as Record<string, unknown> & Partial<HistoryAnswer>,
  };
}

/** Pages through a record's history with `limit`, collecting every line; fails on a loop. */
export async function allLines(
  w: HistoryWorld,
  as: TestClient,
  entity: string,
  id: string,
  limit: number,
): Promise<NonNullable<HistoryAnswer["lines"]>> {
  const lines: NonNullable<HistoryAnswer["lines"]> = [];
  let before: number | null = null;
  for (let page = 0; page < 500; page++) {
    const res = await history(
      w,
      as,
      entity,
      id,
      `limit=${limit}${before === null ? "" : `&before=${before}`}`,
    );
    expect(res.status).toBe(200);
    lines.push(...(res.body.lines ?? []));
    before = res.body.next ?? null;
    if (before === null) return lines;
  }
  throw new Error("the history does not end");
}

/** Every field name the money list hides, for `grep`-style assertions. */
export const MONEY_NAMES = new Set(Object.values(HISTORY_MONEY_FIELDS).flat());

export function table(s: TestServer): ChangeLogRow[] {
  return s.runtime.db.all<ChangeLogRow>("SELECT * FROM change_log ORDER BY id");
}
