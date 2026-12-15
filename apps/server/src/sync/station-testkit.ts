// Helpers of the station tests (contracts §90): a server with a site, a second site, people with
// PINs, and a tablet made a station; station requests signed by the tablet's key; ops the
// tablet's key signs for any person.

import { ulid } from "@lkup/schema";
import {
  fillOpPayload,
  HybridClock,
  type Op,
  type PushResult,
  signOp,
  signStationRequest,
  testkit,
} from "@lkup/sync";
import { expect } from "vitest";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

/** Servers the station tests made; their `afterEach` destroys them. */
export const stationServers: TestServer[] = [];

export const T0 = Date.UTC(2026, 9, 2, 8, 0, 0);
export const MIN = 60_000;

export interface StationWorld {
  s: TestServer;
  admin: TestClient;
  site: string;
  other: string;
  /** The tablet, paired by an invite of «Tablet» (a technician), then made a station. */
  tab: TestClient;
  /** Technician at the site, PIN 1234. */
  ann: string;
  /** Operator at the site, PIN 5678. */
  bob: string;
  /** Technician at the other site only, PIN 1111. */
  eve: string;
  /** Manager at the site (no PIN: managers cannot have one). */
  mia: string;
  hlc: HybridClock;
}

export async function api(
  s: TestServer,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await s.app.request(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

export async function person(
  admin: TestClient,
  name: string,
  role: string,
  site: string,
  pin?: string,
): Promise<string> {
  const res = await admin.fetch("/api/admin/people", {
    method: "POST",
    body: JSON.stringify({ name, role, site_id: site }),
  });
  expect(res.status).toBe(201);
  const { person_id } = (await res.json()) as { person_id: string };
  if (pin) {
    const set = await admin.fetch(`/api/admin/people/${person_id}/pin`, {
      method: "POST",
      body: JSON.stringify({ pin }),
    });
    expect(set.status).toBe(204);
  }
  return person_id;
}

export async function stationWorld(): Promise<StationWorld> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  stationServers.push(s);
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
  const ann = await person(admin, "Ann", "technician", site, "1234");
  const bob = await person(admin, "Bob", "operator", site, "5678");
  const eve = await person(admin, "Eve", "technician", other, "1111");
  const mia = await person(admin, "Mia", "manager", site);
  const tablet = await inviteFor(admin, "Tablet", "technician", site);
  const tab = await pairClient(s, tablet.code, "browser", "Line 1 tablet");
  const made = await admin.fetch(`/api/admin/nodes/${tab.node.node_id}/station`, {
    method: "POST",
    body: JSON.stringify({ site_id: site }),
  });
  expect(made.status).toBe(200);
  return {
    s,
    admin,
    site,
    other,
    tab,
    ann,
    bob,
    eve,
    mia,
    hlc: new HybridClock(tab.node.node_id, s.clock),
  };
}

/** A station request body signed by the tablet's key. */
export async function signed(
  w: StationWorld,
  purpose: "hello" | "sign_in",
  extra: { person_id?: string | null; pin?: string; at?: number } = {},
): Promise<Record<string, unknown>> {
  const req = await signStationRequest(w.tab.node.keys.privateKey, purpose, {
    node_id: w.tab.node.node_id,
    person_id: extra.person_id ?? null,
    at: extra.at ?? w.s.clock.now(),
  });
  return extra.pin === undefined ? { ...req } : { ...req, pin: extra.pin };
}

export async function pinSignIn(
  w: StationWorld,
  personId: string | null,
  pin: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return api(
    w.s,
    "POST",
    "/api/station/sign-in",
    await signed(w, "sign_in", { person_id: personId, pin }),
  );
}

/** A problem report created by `personId`, signed by the station's key. */
export async function reportAs(w: StationWorld, personId: string, site = w.site): Promise<Op> {
  return signOp(
    {
      op_id: ulid(w.s.clock.now()),
      hlc: w.hlc.send(),
      node_id: w.tab.node.node_id,
      actor_id: personId,
      entity: "request",
      entity_id: ulid(w.s.clock.now()),
      kind: "create",
      payload: fillOpPayload(
        "create",
        { site_id: site, title: "Leak", status: "new", priority: "medium", reporter_id: personId },
        personId,
        w.s.clock.now(),
      ),
      schema_v: 1,
    },
    w.tab.node.keys.privateKey,
  );
}

export async function push(
  w: StationWorld,
  token: string,
  ops: Op[],
): Promise<{ status: number; body: PushResult }> {
  const res = await api(w.s, "POST", "/sync/push", { ops }, token);
  return { status: res.status, body: res.body as unknown as PushResult };
}
