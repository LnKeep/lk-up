// Scenario 6 (plan 6, phase 1; plan 5.11): an operator node never receives another person's
// work order — not via pull, not via bootstrap, not via `GET /blobs/:sha`. Assignment makes it
// visible together with its comment and its attachment; un-assignment forgets it all again.
// Requests (contracts §22, plan 4.3 item 11): the operator sees what they reported, through
// triage too, with its comments — never another person's request. Documents (contracts §27): the
// operator reads the documents of their site with their revisions and files — never another
// site's, on pull, bootstrap or `GET /blobs/:sha`. Restricted documents (contracts §50): in
// nobody's replica, the admin's included; a document the admin moves to restricted is forgotten by
// every device and its file stops at `/blobs` (its uploader too); moved back, it is resent.

import { expect, test } from "@playwright/test";
import type { EmulatedNode } from "./node.ts";
import { seedRestricted } from "./restricted.ts";
import {
  attachment,
  comment,
  expectConverged,
  membership,
  newWorkOrder,
  now,
  patch,
  request,
  site,
  syncAll,
  useWorld,
  workOrder,
} from "./world.ts";

const world = useWorld("s06");

test("(6) the operator sees only work orders assigned to them: pull, bootstrap and blobs agree", async () => {
  const w = world();
  const mine = await newWorkOrder(w, w.manager, { assignee_id: w.operator.person_id });
  const theirs = await newWorkOrder(w, w.manager, { assignee_id: null });
  await w.manager.write({
    entity: "comment",
    kind: "append",
    payload: comment(w.manager, theirs, "confidential"),
  });
  // a photo on the other work order: chunk upload, then the link as an append
  const bytes = new Uint8Array(3000);
  crypto.getRandomValues(bytes);
  const sha = await w.manager.uploadBlob(bytes, "image/png");
  await w.manager.write({
    entity: "attachment_link",
    kind: "append",
    payload: attachment(w.manager, sha, theirs, "photo"),
  });
  await syncAll(w.all);

  const visible = () => w.operator.replicaIds("work_order");
  const seesConfidential = () =>
    w.operator.client.replica
      .states()
      .some((s) => s.entity === "comment" && s.fields.body === "confidential");
  const seesLink = () =>
    w.operator.client.replica
      .states()
      .some((s) => s.entity === "attachment_link" && s.fields.blob_sha === sha);

  expect(visible()).toEqual([mine]);
  expect(seesConfidential()).toBe(false);
  expect(seesLink()).toBe(false);
  expect((await w.operator.getBlob(sha)).status).toBe(404);
  expect((await w.operator.headBlob(sha)).status).toBe(404);
  const managerBlob = await w.manager.getBlob(sha);
  expect(managerBlob.status).toBe(200);
  expect(managerBlob.response.headers()["content-type"]).toContain("image/png");
  expect(Buffer.from(await managerBlob.response.body()).equals(Buffer.from(bytes))).toBe(true);

  // a fresh bootstrap says the same
  w.operator.client.clearReplica();
  await w.operator.syncOnce();
  expect(visible()).toEqual([mine]);
  expect(seesConfidential()).toBe(false);

  // assignment makes it visible — with its comment and its photo
  await w.manager.write({
    entity: "work_order",
    entity_id: theirs,
    kind: "update",
    payload: patch({ assignee_id: w.operator.person_id }),
  });
  await syncAll(w.all);
  expect(visible()).toEqual([mine, theirs].sort());
  expect(seesConfidential()).toBe(true);
  expect(seesLink()).toBe(true);
  expect((await w.operator.getBlob(sha)).status).toBe(200);

  // un-assignment forgets it again, blob included
  await w.manager.write({
    entity: "work_order",
    entity_id: theirs,
    kind: "update",
    payload: patch({ assignee_id: null }),
  });
  await syncAll(w.all);
  expect(visible()).toEqual([mine]);
  expect(seesConfidential()).toBe(false);
  expect(seesLink()).toBe(false);
  expect((await w.operator.getBlob(sha)).status).toBe(404);
  await expectConverged(w.all);
});

test("(6, requests) the operator sees what they reported, through triage, and nothing else", async () => {
  const w = world();
  const mine = (
    await w.operator.write({
      entity: "request",
      kind: "create",
      payload: request(w.operator, w.site_id, "s06 my report"),
    })
  ).entity_id;
  const theirs = (
    await w.technician.write({
      entity: "request",
      kind: "create",
      payload: request(w.technician, w.site_id, "s06 technician report"),
    })
  ).entity_id;
  await syncAll(w.all);
  await w.manager.write({
    entity: "comment",
    kind: "append",
    payload: comment(w.manager, mine, "s06 on it", "request"),
  });
  await w.manager.write({
    entity: "comment",
    kind: "append",
    payload: comment(w.manager, theirs, "s06 confidential", "request"),
  });
  await syncAll(w.all);
  const requests = () => w.operator.replicaIds("request");
  const comments = () =>
    w.operator.client.replica
      .states()
      .filter((s) => s.entity === "comment" && s.fields.entity === "request")
      .map((s) => s.fields.body);
  expect(requests()).toEqual([mine]);
  expect(comments()).toEqual(["s06 on it"]);

  // the manager accepts the operator's request (a work order for the technician) and rejects
  // the other; the operator keeps theirs, now accepted, and still sees neither the work order
  // nor the other request
  const wo = await w.manager.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({
      site_id: w.site_id,
      title: "s06 my report",
      assignee_id: w.technician.person_id,
      source_request_id: mine,
    }),
  });
  await w.manager.write({
    entity: "request",
    entity_id: mine,
    kind: "update",
    payload: patch({
      status: "accepted",
      work_order_id: wo.entity_id,
      triaged_by: w.manager.person_id,
      triaged_at: Date.now(),
    }),
  });
  await w.manager.write({
    entity: "request",
    entity_id: theirs,
    kind: "update",
    payload: patch({ status: "rejected", reject_reason: "s06 duplicate" }),
  });
  await syncAll(w.all);
  expect(requests()).toEqual([mine]);
  expect(w.operator.get("request", mine)?.fields.status).toBe("accepted");
  expect(w.operator.get("work_order", wo.entity_id)).toBeUndefined();
  expect(comments()).toEqual(["s06 on it"]);
  expect(w.technician.get("work_order", wo.entity_id)?.fields.source_request_id).toBe(mine);

  // a fresh bootstrap says the same
  w.operator.client.clearReplica();
  await w.operator.syncOnce();
  expect(requests()).toEqual([mine]);
  expect(comments()).toEqual(["s06 on it"]);
  await expectConverged(w.all);
});

/** A document on `siteId` with one PDF revision uploaded by `by`, pushed. */
async function documentOn(by: EmulatedNode, siteId: string, title: string) {
  const bytes = new Uint8Array(2500);
  crypto.getRandomValues(bytes);
  const sha = await by.uploadBlob(bytes, "application/pdf");
  const t = now();
  const doc = await by.write({
    entity: "document",
    kind: "create",
    payload: { created_at: t, updated_at: t, site_id: siteId, title, kind: "manual" },
  });
  const revision = await by.write({
    entity: "document_revision",
    kind: "append",
    payload: {
      by: by.person_id,
      at: now(),
      document_id: doc.entity_id,
      blob_sha: sha,
      file_name: `${title}.pdf`,
      mime: "application/pdf",
      size: bytes.length,
    },
  });
  await by.write({
    entity: "document",
    entity_id: doc.entity_id,
    kind: "update",
    payload: patch({ current_revision_id: revision.entity_id }),
  });
  const pushed = await by.syncOnce();
  expect(pushed.push?.rejected ?? []).toEqual([]);
  return { doc: doc.entity_id, revision: revision.entity_id, sha };
}

test("(6, documents) the operator reads their site's documents and files, never another site's", async () => {
  const w = world();
  // site 2 with its own operator; the admin joins it to write there
  const site2 = await w.admin.node.write({
    entity: "site",
    kind: "create",
    payload: site(w.org_id, "Site 2 s06", "S6"),
  });
  await w.admin.node.write({
    entity: "membership",
    kind: "create",
    payload: membership(w.admin.node.person_id, site2.entity_id, "admin"),
  });
  const seeded = await w.admin.node.syncOnce();
  expect(seeded.push?.rejected ?? []).toEqual([]);
  const operatorB = await w.admin.pairPerson("Operator s06 site 2", "operator", site2.entity_id);

  const mine = await documentOn(w.manager, w.site_id, "s06 press manual");
  await w.admin.node.syncOnce();
  const theirs = await documentOn(w.admin.node, site2.entity_id, "s06 oven manual");
  const everyone = [...w.all, operatorB];
  await syncAll(everyone);

  const sees = (node: EmulatedNode, d: { doc: string; revision: string }) => ({
    document: node.replicaIds("document").includes(d.doc),
    revision: node.replicaIds("document_revision").includes(d.revision),
  });
  expect(sees(w.operator, mine)).toEqual({ document: true, revision: true });
  expect(sees(w.operator, theirs)).toEqual({ document: false, revision: false });
  expect(sees(operatorB, theirs)).toEqual({ document: true, revision: true });
  expect(sees(operatorB, mine)).toEqual({ document: false, revision: false });
  expect((await w.operator.getBlob(mine.sha)).status).toBe(200);
  expect((await w.operator.getBlob(theirs.sha)).status).toBe(404);
  expect((await w.operator.headBlob(theirs.sha)).status).toBe(404);
  expect((await operatorB.getBlob(theirs.sha)).status).toBe(200);
  expect((await operatorB.getBlob(mine.sha)).status).toBe(404);
  expect((await operatorB.headBlob(mine.sha)).status).toBe(404);

  // a fresh bootstrap says the same
  w.operator.client.clearReplica();
  await w.operator.syncOnce();
  expect(sees(w.operator, mine)).toEqual({ document: true, revision: true });
  expect(sees(w.operator, theirs)).toEqual({ document: false, revision: false });
  await expectConverged(everyone);
});

test("(6, restricted) a restricted document is in nobody's replica; restricting forgets, general resends", async () => {
  const w = world();
  const everyone = [...w.all, w.admin.node];
  const restricted = await seedRestricted(w.stand, w.admin.node.token, w.site_id, "s06 wiring");
  await syncAll(everyone);
  for (const node of everyone) {
    expect(node.replicaIds("document"), node.person_id).not.toContain(restricted.id);
    expect(node.replicaIds("document_revision"), node.person_id).not.toContain(
      restricted.revision_id,
    );
    expect((await node.getBlob(restricted.sha)).status).toBe(404);
  }

  // a general manual of the manager's: everyone of the site reads it and its file
  const manual = await documentOn(w.manager, w.site_id, "s06 restricting manual");
  await syncAll(everyone);
  expect(w.operator.replicaIds("document")).toContain(manual.doc);
  expect((await w.operator.getBlob(manual.sha)).status).toBe(200);

  // the admin restricts it: forgotten on every device, `/blobs` stops (the uploader too)
  await w.stand.expect("PATCH", `/api/admin/documents/${manual.doc}`, {
    token: w.admin.node.token,
    body: { access_class: "restricted" },
  });
  await syncAll(everyone);
  for (const node of everyone) {
    expect(node.replicaIds("document"), node.person_id).not.toContain(manual.doc);
    expect(node.replicaIds("document_revision"), node.person_id).not.toContain(manual.revision);
  }
  expect((await w.operator.getBlob(manual.sha)).status).toBe(404);
  expect((await w.manager.getBlob(manual.sha)).status, "its uploader").toBe(404);
  // a fresh bootstrap says the same
  w.operator.client.clearReplica();
  await w.operator.syncOnce();
  expect(w.operator.replicaIds("document")).not.toContain(manual.doc);

  // back to general: resent to the site
  await w.stand.expect("PATCH", `/api/admin/documents/${manual.doc}`, {
    token: w.admin.node.token,
    body: { access_class: "general" },
  });
  await syncAll(everyone);
  expect(w.operator.replicaIds("document")).toContain(manual.doc);
  expect(w.operator.replicaIds("document_revision")).toContain(manual.revision);
  expect((await w.operator.getBlob(manual.sha)).status).toBe(200);
  await expectConverged(w.all);
});
