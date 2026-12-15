// The stand's own checks, no server needed: the payload builders produce what `@lkup/schema`
// accepts (the real shapes the scenarios push), and the client registry covers every synced
// entity with the right class.

import {
  AttachmentLinkAppendSchema,
  CommentAppendSchema,
  DeletePayloadSchema,
  MembershipInsertSchema,
  SCHEMA_VERSION,
  SiteInsertSchema,
  SYNCED_ENTITIES,
  TABLES,
  WorkOrderInsertSchema,
  WorkOrderUpdateSchema,
} from "@lkup/schema";
import { generateKeyPair, ulid, verifyOp } from "@lkup/sync";
import { expect, test } from "@playwright/test";
import { clientPolicies } from "./policies.ts";
import { attachment, comment, deletion, membership, patch, site, workOrder } from "./world.ts";

const id = () => ulid(Date.now(), Math.random);
const person = { person_id: id() } as Parameters<typeof comment>[0];
const withId = (payload: Record<string, unknown>) => ({ id: id(), ...payload });

test("work order create and update payloads pass the schema", () => {
  const create = workOrder({ site_id: id(), assignee_id: person.person_id, priority: "high" });
  expect(WorkOrderInsertSchema.safeParse(withId(create)).success).toBe(true);
  expect("id" in create).toBe(false);
  expect(WorkOrderUpdateSchema.safeParse(patch({ title: "renamed" })).success).toBe(true);
  expect(
    WorkOrderUpdateSchema.safeParse(patch({ status: "on_hold", hold_reason: "waiting_parts" }))
      .success,
  ).toBe(true);
  // the schema itself refuses on_hold without a reason: that is what scenario 3's retry relies on
  expect(WorkOrderUpdateSchema.safeParse(patch({ status: "on_hold" })).success).toBe(false);
});

test("append rows, deletes and admin payloads pass the schema", () => {
  expect(CommentAppendSchema.safeParse(withId(comment(person, id(), "hello"))).success).toBe(true);
  const sha = "a".repeat(64);
  expect(AttachmentLinkAppendSchema.safeParse(withId(attachment(person, sha, id()))).success).toBe(
    true,
  );
  expect(DeletePayloadSchema.safeParse(deletion()).success).toBe(true);
  expect(SiteInsertSchema.safeParse(withId(site(id(), "Site 2"))).success).toBe(true);
  expect(
    MembershipInsertSchema.safeParse(withId(membership(id(), id(), "technician"))).success,
  ).toBe(true);
});

test("the client registry mirrors the synced entities of @lkup/schema", () => {
  const registry = clientPolicies();
  expect(registry.schema_v).toBe(SCHEMA_VERSION);
  expect(registry.entities().sort()).toEqual([...SYNCED_ENTITIES].sort());
  for (const entity of SYNCED_ENTITIES) {
    expect(registry.require(entity).kind).toBe(TABLES[entity].kind);
  }
});

test("Node WebCrypto signs and verifies an Ed25519 op", async () => {
  const keys = await generateKeyPair();
  const { signOp } = await import("@lkup/sync");
  const op = await signOp(
    {
      op_id: id(),
      hlc: `${String(Date.now()).padStart(13, "0")}-0000-${id()}`,
      node_id: id(),
      actor_id: id(),
      entity: "comment",
      entity_id: id(),
      kind: "append",
      payload: comment(person, id(), "signed"),
      schema_v: SCHEMA_VERSION,
    },
    keys.privateKey,
  );
  expect(await verifyOp(op, keys.publicKey)).toBe(true);
});
