// Helpers of the electronic records tests (contracts §108): a plant with a technician who has a
// password, a work order with two signature items, the mode switch, the proof route and the
// signature answer as the device writes it. Shared by `esign.test.ts` and `audit-trail.test.ts`.

import { type Role, ulid } from "@lkup/schema";
import { ClientNode, generateKeyPair } from "@lkup/sync";
import { expect } from "vitest";
import { serverPolicies } from "./policies.ts";
import {
  clientFor,
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
  woPayload,
} from "./testkit.ts";

export const CHECKLIST = {
  version: 1,
  items: [
    { id: "p1", label: "Guard intact?", kind: "pass_fail" },
    { id: "sig", label: "Technician", kind: "signature" },
    { id: "rev", label: "Supervisor", kind: "signature", meaning: "reviewed" },
  ],
};
export const SHA = "b".repeat(64);
export const PASSWORD = "correct horse battery";

/** `pairClient` with a device whose clock is the server's (the test moves both). */
export async function pairOnClock(s: TestServer, code: string): Promise<TestClient> {
  const keys = await generateKeyPair();
  const node = new ClientNode({
    node_id: ulid(),
    keys,
    policies: serverPolicies().policies,
    clock: s.clock,
  });
  const res = await s.app.request("/api/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      node: { node_id: node.node_id, public_key: keys.publicKeyB64, kind: "phone", label: "p" },
    }),
  });
  const body = (await res.json()) as {
    token: string;
    person_id: string;
    role: Role;
    site_ids: string[];
  };
  node.signIn(body.person_id);
  return clientFor(s, node, body);
}

/** The org's electronic records mode, set by the admin through sync. */
export async function setMode(s: TestServer, admin: TestClient, on: boolean): Promise<void> {
  const org = [...s.runtime.authority.store.scan("org")][0];
  if (!org) throw new Error("no org");
  const settings = (org.fields.settings ?? {}) as Record<string, unknown>;
  await admin.node.localWrite({
    entity: "org",
    entity_id: org.entity_id,
    kind: "update",
    payload: { settings: { ...settings, electronic_records: on }, updated_at: s.clock.now() },
  });
  const out = await admin.sync();
  expect(out.push?.rejected).toEqual([]);
}

/** A plant: the admin, a technician with a password, a work order with two signature items. */
export async function plant(servers: TestServer[]) {
  const s = await createTestServer();
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const invited = await inviteFor(admin, "Tom Tech", "technician");
  const tech = await pairOnClock(s, invited.code);
  const set = await admin.fetch(`/api/admin/people/${tech.person_id}/password`, {
    method: "POST",
    body: JSON.stringify({ new_password: PASSWORD }),
  });
  expect(set.status).toBe(204);
  const op = await admin.node.localWrite({
    entity: "work_order",
    kind: "create",
    payload: woPayload(mainSiteId(s), s.clock.now(), {
      title: "Press 4 guard",
      assignee_id: tech.person_id,
      checklist_snapshot: CHECKLIST,
    }),
  });
  expect((await admin.sync()).push?.rejected).toEqual([]);
  await tech.sync();
  return { s, admin, tech, wo: op.entity_id };
}

export async function askProof(
  client: TestClient,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await client.fetch("/api/esign/proof", {
    method: "POST",
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The signature answer as the device writes it (one push); the push's verdict. */
export async function signAnswer(
  client: TestClient,
  wo: string,
  item: string,
  extra: Record<string, unknown> = {},
) {
  await client.node.localWrite({
    entity: "checklist_result",
    kind: "append",
    payload: { work_order_id: wo, item_id: item, blob_sha: SHA, text: "Tom Tech", ...extra },
  });
  const out = await client.sync();
  return {
    accepted: (out.push?.accepted.length ?? 0) > 0 && (out.push?.rejected.length ?? 0) === 0,
    reason: out.push?.rejected[0]?.reason ?? null,
  };
}
