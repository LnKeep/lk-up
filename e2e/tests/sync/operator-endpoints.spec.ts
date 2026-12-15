// The every-release check (plan 4.3 item 11, 5.11): an operator gets nothing that is not theirs
// on any endpoint — bootstrap, pull (including a forged `since=0` / `cursor=0`), blobs, the admin
// API — and cannot create a work order. Requests (contracts §22): only the ones they reported,
// never another person's or an anonymous one, nor their comments and photos; no triage. PM
// (contracts §24): never a schedule, but a generated work order assigned to them with its
// checklist, which they may answer. Restricted documents (contracts §50): nothing of one on any
// endpoint — bootstrap, pull, `/blobs`, the restricted routes (`?token=` too), the admin routes.
// Procedures (contracts §53): never a procedure of the library, org-wide or of their site — only
// the copy on a work order assigned to them, which they answer but never change.
// Reliability (contracts §55): `GET /api/reliability` and the resolve route answer 403.
// Password reset (contracts §65.1): the public routes need no session, give an operator's session
// nothing more, and say nothing about an account. The PDFs (contracts §66): the work order sheet —
// even of the operator's own work order — the batch zip and the poster answer 403 to an operator
// and 401 without a session. A viewer (contracts §68.1) reads like a technician — the sheet, the
// zip and the reliability figures answer 200 — and gets 403 on the export, the poster and the
// admin API; every write of theirs is refused.
// Single sign-on (contracts §120.10): start, finish and the callback need no session and give an
// operator's session nothing more; the link routes need a session, and an operator — a role with no
// password — is told `no_password` and sees and removes nothing; the admin routes are p8's.

import type { AcceptedOp, EntityState } from "@lkup/sync";
import { expect, test } from "@playwright/test";
import {
  grantRestricted,
  restrictedAdminRoutes,
  restrictedFilePath,
  restrictedReadRoutes,
  seedRestricted,
} from "./restricted.ts";
import {
  attachment,
  comment,
  idsOf,
  newWorkOrder,
  now,
  patch,
  request,
  syncAll,
  useWorld,
  workOrder,
} from "./world.ts";

const world = useWorld("opcheck");

test("an operator gets nothing that is not theirs on any endpoint", async () => {
  const w = world();
  const mine = await newWorkOrder(w, w.manager, { assignee_id: w.operator.person_id });
  const theirs = await newWorkOrder(w, w.manager, { assignee_id: null });
  await w.manager.write({
    entity: "comment",
    kind: "append",
    payload: comment(w.manager, theirs, "not for the operator"),
  });
  const bytes = new TextEncoder().encode("manager only");
  const sha = await w.manager.uploadBlob(bytes, "text/plain");
  await w.manager.write({
    entity: "attachment_link",
    kind: "append",
    payload: attachment(w.manager, sha, theirs, "document"),
  });
  await syncAll(w.all);

  const mentionsTheirs = (states: readonly EntityState[]) =>
    states.some((s) => s.entity_id === theirs || s.fields.entity_id === theirs);
  const opsMentionTheirs = (ops: readonly AcceptedOp[]) =>
    ops.some((o) => o.entity_id === theirs || o.payload.entity_id === theirs);

  // bootstrap: own work order, self, own membership; nothing of the other work order
  const boot = await w.operator.bootstrap();
  expect(idsOf(boot.states, "work_order")).toEqual([mine]);
  expect(mentionsTheirs(boot.states)).toBe(false);
  expect(idsOf(boot.states, "person")).toEqual([w.operator.person_id]);
  expect(
    boot.states.filter((s) => s.entity === "membership").map((s) => s.fields.person_id),
  ).toEqual([w.operator.person_id]);
  expect(idsOf(boot.states, "inventory_movement")).toEqual([]);

  // pull from the beginning of the log with a real cursor: the filter holds for every op
  const own = new Set([
    ...(w.operator.client.outboxes.get(w.operator.person_id)?.confirmed.keys() ?? []),
  ]);
  const pulled = await w.operator.pull(0, boot.cursor);
  expect(opsMentionTheirs(pulled.ops)).toBe(false);
  expect(mentionsTheirs(pulled.resend)).toBe(false);
  for (const op of pulled.ops) {
    if (op.entity === "work_order") expect(op.entity_id).toBe(mine);
  }
  // receipts are only for ops in the reply or the node's own ops
  const inReply = new Set(pulled.ops.map((o) => o.op_id));
  for (const r of pulled.receipts) expect(inReply.has(r.op_id) || own.has(r.op_id)).toBe(true);

  // a forged cursor: refused (409 cursor_unknown) or filtered all the same
  const forged = await w.operator.pullRaw(0, 0);
  if (forged.status === 200) {
    const body = forged.body as { ops: AcceptedOp[]; resend: EntityState[] };
    expect(opsMentionTheirs(body.ops)).toBe(false);
    expect(mentionsTheirs(body.resend)).toBe(false);
  } else {
    expect(forged.status).toBe(409);
  }

  // blobs: 404 for the operator, 200 for the manager — also through `?token=` (contracts §4:
  // an iframe cannot send Authorization), and never for a made-up token
  expect((await w.operator.getBlob(sha)).status).toBe(404);
  expect((await w.operator.headBlob(sha)).status).toBe(404);
  expect((await w.manager.getBlob(sha)).status).toBe(200);
  const viaQuery = (token: string) => w.stand.call("GET", `/blobs/${sha}?token=${token}`);
  expect((await viaQuery(w.operator.token)).status).toBe(404);
  expect((await viaQuery(w.manager.token)).status).toBe(200);
  expect((await viaQuery("not-a-session")).status).toBe(401);

  // admin API refuses an operator session (403), and everything refuses no session (401)
  const calls = [
    ["GET", "/api/admin/journal"],
    ["POST", "/api/admin/snapshot"],
    ["POST", "/api/admin/people"],
    ["POST", "/api/admin/invites"],
    // contracts §55: the server's reliability figures and a stop's time are not an operator's
    ["GET", `/api/reliability?site_id=${w.site_id}&from=0&to=${Date.now()}`],
    ["POST", `/api/reliability/stops/${mine}/resolve`],
    // contracts §66: the work order PDF (their own too, for now), the zip and the poster
    ["GET", `/api/work-orders/${mine}/pdf`],
    ["POST", "/api/work-orders/pdf.zip"],
    ["GET", `/api/report/poster.pdf?site=${w.site_id}`],
  ] as const;
  for (const [method, path] of calls) {
    const r = await w.stand.call(method, path, { token: w.operator.token, body: {} });
    expect(r.status, `${method} ${path} as operator`).toBe(403);
  }
  for (const [method, path] of [
    ["GET", "/sync/bootstrap"],
    ["GET", "/sync/pull?since=0&cursor=0"],
    ["POST", "/sync/push"],
    ["GET", `/blobs/${sha}`],
    ["GET", "/api/session"],
    ["GET", `/api/reliability?from=0&to=${Date.now()}`],
    // contracts §66
    ["GET", `/api/work-orders/${mine}/pdf`],
    ["POST", "/api/work-orders/pdf.zip"],
    ["GET", `/api/report/poster.pdf?site=${w.site_id}`],
  ] as const) {
    const r = await w.stand.call(method, path, { body: {} });
    expect(r.status, `${method} ${path} without a session`).toBe(401);
  }

  // the write matrix: an operator may not create a work order
  await w.operator.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({ site_id: w.site_id, title: "operator request" }),
  });
  await w.operator.syncOnce();
  const [item] = w.operator.client.attention();
  expect(item?.reason).toMatch(/operator may not create work orders/);
  expect(w.operator.client.pendingOps()).toEqual([]);
});

test("an operator gets no request but their own on any endpoint, and cannot triage", async () => {
  const w = world();
  const mine = (
    await w.operator.write({
      entity: "request",
      kind: "create",
      payload: request(w.operator, w.site_id, "my report opcheck"),
    })
  ).entity_id;
  const theirs = (
    await w.technician.write({
      entity: "request",
      kind: "create",
      payload: request(w.technician, w.site_id, "technician report opcheck"),
    })
  ).entity_id;
  // an anonymous report through the public endpoint (no session)
  const anon = await w.stand.call<{ request_id: string; number: string }>("POST", "/api/report", {
    body: { title: "anonymous report opcheck", name: "Night shift" },
  });
  expect(anon.status).toBe(201);
  const anonId = anon.body?.request_id ?? "";
  expect(anon.body?.number).toMatch(/^REQ-\d+$/);
  await syncAll(w.all);
  // a photo on the technician's request, comments on both others
  const bytes = new Uint8Array(1500);
  crypto.getRandomValues(bytes);
  const sha = await w.technician.uploadBlob(bytes, "image/png");
  await w.technician.write({
    entity: "attachment_link",
    kind: "append",
    payload: attachment(w.technician, sha, theirs, "photo", "request"),
  });
  await w.manager.write({
    entity: "comment",
    kind: "append",
    payload: comment(w.manager, anonId, "not for the operator", "request"),
  });
  await w.manager.write({
    entity: "comment",
    kind: "append",
    payload: comment(w.manager, mine, "we are on it", "request"),
  });
  await syncAll(w.all);
  const others = new Set([theirs, anonId]);
  const mentionsOthers = (states: readonly EntityState[]) =>
    states.some((s) => others.has(s.entity_id) || others.has(String(s.fields.entity_id)));
  const opsMentionOthers = (ops: readonly AcceptedOp[]) =>
    ops.some((o) => others.has(o.entity_id) || others.has(String(o.payload.entity_id)));

  // bootstrap: own request with its comment, nothing of the others
  const boot = await w.operator.bootstrap();
  expect(idsOf(boot.states, "request")).toEqual([mine]);
  expect(mentionsOthers(boot.states)).toBe(false);
  expect(
    boot.states.filter((s) => s.entity === "comment" && s.fields.entity === "request"),
  ).toHaveLength(1);
  // the technician and the manager see all three
  expect(idsOf((await w.technician.bootstrap()).states, "request")).toEqual(
    expect.arrayContaining([mine, theirs, anonId].sort()),
  );

  // pull from the start of the log: no op about the others
  const pulled = await w.operator.pull(0, boot.cursor);
  expect(opsMentionOthers(pulled.ops)).toBe(false);
  expect(mentionsOthers(pulled.resend)).toBe(false);

  // the photo: 404 for the operator, readable for the manager (through the link)
  expect((await w.operator.getBlob(sha)).status).toBe(404);
  expect((await w.manager.getBlob(sha)).status).toBe(200);

  // the write matrix: no report as someone else, no triage of their own request
  await w.operator.write({
    entity: "request",
    kind: "create",
    payload: request(w.technician, w.site_id, "in someone else's name"),
  });
  await w.operator.write({
    entity: "request",
    entity_id: mine,
    kind: "update",
    payload: patch({ status: "rejected", reject_reason: "never mind" }),
  });
  await w.operator.syncOnce();
  const reasons = w.operator.client.attention().map((i) => i.reason);
  expect(reasons).toContain("operator may report a request only as themselves");
  expect(reasons).toContain("the reporter may not change status, reject_reason on a request");
  expect(w.operator.client.pendingOps()).toEqual([]);
  expect(w.operator.get("request", mine)?.fields.status).toBe("new");
});

test("the password reset routes need no session and tell nobody about an account (contracts §65.1)", async () => {
  const w = world();
  for (const token of [undefined, w.operator.token]) {
    const options = await w.stand.call<Record<string, unknown>>("GET", "/api/sign-in/options", {
      token,
    });
    expect(options.status).toBe(200);
    expect(Object.keys(options.body ?? {})).toEqual(["reset_by_email"]);
    const forgot = await w.stand.call("POST", "/api/sign-in/forgot", {
      token,
      body: { email: "nobody.opcheck@plant.example" },
    });
    expect(forgot.status).toBe(202);
    const reset = await w.stand.call<{ error: string }>("POST", "/api/sign-in/reset", {
      token,
      body: { token: "A".repeat(43), new_password: "opcheck password" },
    });
    expect(reset.status).toBe(400);
    expect(reset.body).toEqual({ error: "reset_link_invalid" });
  }
});

test("the single sign-on routes: start, finish and the callback need no session and give an operator nothing more; the link routes need a session and a password (contracts §120.10)", async () => {
  const w = world();
  // No provider on this server: the public routes answer the same with and without a session.
  for (const token of [undefined, w.operator.token]) {
    const start = await w.stand.call<{ error: string }>("POST", "/api/sso/start", {
      token,
      body: {},
    });
    expect(start.status, `POST /api/sso/start, token ${token ? "operator" : "none"}`).toBe(404);
    expect(start.body).toEqual({ error: "sso_off" });
    const finish = await w.stand.call<{ error: string }>("POST", "/api/sso/finish", {
      token,
      body: {},
    });
    expect(finish.status, `POST /api/sso/finish, token ${token ? "operator" : "none"}`).toBe(400);
    expect(finish.body).toEqual({ error: "invalid" });
    // The callback is a browser's: a `303` to the page with a fragment, whatever it is sent.
    const callback = await w.stand.call("GET", "/api/sso/callback?state=opcheck", { token });
    expect(callback.status).toBe(303);
    expect(callback.response.headers().location).toBe("/sign-in/sso#error=expired");
  }

  // A session is needed for everything of one's own.
  for (const [method, path] of [
    ["POST", "/api/sso/link/start"],
    ["GET", "/api/session/sso"],
    ["DELETE", "/api/session/sso"],
  ] as const) {
    const r = await w.stand.call(method, path, { body: {} });
    expect(r.status, `${method} ${path} without a session`).toBe(401);
  }
  // An operator has no password to prove with: nothing to link, nothing linked, nothing to remove.
  const link = await w.stand.call<{ error: string }>("POST", "/api/sso/link/start", {
    token: w.operator.token,
    body: {},
  });
  expect(link.status).toBe(409);
  expect(link.body).toEqual({ error: "no_password" });
  const own = await w.stand.call("GET", "/api/session/sso", { token: w.operator.token });
  expect(own.status).toBe(200);
  expect(own.body).toEqual({ provider: null, identity: null });
  const unlink = await w.stand.call("DELETE", "/api/session/sso", { token: w.operator.token });
  expect(unlink.status).toBe(404);
  expect(unlink.body).toEqual({ error: "not_linked" });
});

test("an operator never receives PM schedules, but answers the checklist of a PM work order assigned to them", async () => {
  const w = world();
  // contracts §24: a weekly schedule whose first date is tomorrow is generated at once
  const schedule = (
    await w.manager.write({
      entity: "pm_schedule",
      kind: "create",
      payload: {
        site_id: w.site_id,
        title: "Guard check opcheck",
        interval_count: 1,
        interval_unit: "week",
        start_at: Date.now() + 86_400_000,
        assignee_id: w.operator.person_id,
        checklist: {
          version: 1,
          items: [{ id: "guard", label: "Guard interlock stops the line", kind: "pass_fail" }],
        },
      },
    })
  ).entity_id;
  await syncAll(w.all);
  let generated: EntityState | undefined;
  await expect
    .poll(
      async () => {
        await w.operator.syncOnce();
        const boot = await w.operator.bootstrap();
        generated = boot.states.find(
          (s) => s.entity === "work_order" && s.fields.source_pm_id === schedule,
        );
        return generated !== undefined;
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  expect(generated?.fields).toMatchObject({
    type: "preventive",
    assignee_id: w.operator.person_id,
    checklist_snapshot: { version: 1 },
  });

  // no schedule on any endpoint; the manager and the technician read it
  const boot = await w.operator.bootstrap();
  expect(idsOf(boot.states, "pm_schedule")).toEqual([]);
  const pulled = await w.operator.pull(0, boot.cursor);
  expect(pulled.ops.filter((o) => o.entity === "pm_schedule")).toEqual([]);
  expect(idsOf((await w.technician.bootstrap()).states, "pm_schedule")).toContain(schedule);

  // the write matrix: no schedule of their own, but the answer on their work order
  await w.operator.write({
    entity: "pm_schedule",
    kind: "create",
    payload: {
      site_id: w.site_id,
      title: "mine",
      interval_count: 1,
      interval_unit: "day",
      start_at: Date.now(),
    },
  });
  const workOrderId = generated?.entity_id ?? "";
  const answer = await w.operator.write({
    entity: "checklist_result",
    kind: "append",
    payload: { work_order_id: workOrderId, item_id: "guard", pass: true },
  });
  await w.operator.syncOnce();
  expect(w.operator.client.attention().map((i) => i.reason)).toContain(
    "operator may not create PM schedules",
  );
  expect(w.operator.client.pendingOps()).toEqual([]);
  await syncAll(w.all);
  expect(w.manager.get("checklist_result", answer.entity_id)?.fields).toMatchObject({
    work_order_id: workOrderId,
    item_id: "guard",
    pass: true,
    by: w.operator.person_id,
  });
});

test("an operator never receives a procedure, only its copy on a work order assigned to them, which they answer but never change (contracts §53)", async () => {
  const w = world();
  const checklist = {
    version: 1,
    items: [
      { id: "s", label: "Before you start", kind: "section" },
      { id: "guard", label: "Guard intact?", kind: "pass_fail" },
    ],
  };
  const orgWide = (
    await w.manager.write({
      entity: "procedure",
      kind: "create",
      payload: {
        site_id: null,
        title: "Lockout opcheck",
        checklist,
        created_at: now(),
        updated_at: now(),
      },
    })
  ).entity_id;
  const ofSite = (
    await w.manager.write({
      entity: "procedure",
      kind: "create",
      payload: {
        site_id: w.site_id,
        title: "Guard check opcheck",
        checklist,
        created_at: now(),
        updated_at: now(),
      },
    })
  ).entity_id;
  const copy = { ...checklist, procedure_id: ofSite, procedure_title: "Guard check opcheck" };
  const mine = (
    await w.manager.write({
      entity: "work_order",
      kind: "create",
      payload: {
        ...workOrder({ site_id: w.site_id, assignee_id: w.operator.person_id }),
        procedure_id: ofSite,
        checklist_snapshot: copy,
      },
    })
  ).entity_id;
  await syncAll(w.all);
  const procedures = new Set([orgWide, ofSite]);

  // bootstrap and pull: no procedure row or op, but the copy on their work order
  const boot = await w.operator.bootstrap();
  expect(idsOf(boot.states, "procedure")).toEqual([]);
  const wo = boot.states.find((s) => s.entity === "work_order" && s.entity_id === mine);
  expect(wo?.fields).toMatchObject({ procedure_id: ofSite, checklist_snapshot: copy });
  const pulled = await w.operator.pull(0, boot.cursor);
  expect(pulled.ops.filter((o) => o.entity === "procedure")).toEqual([]);
  expect(pulled.resend.filter((s) => procedures.has(s.entity_id))).toEqual([]);
  // the technician reads both, the org-wide one included
  expect(idsOf((await w.technician.bootstrap()).states, "procedure").sort()).toEqual(
    [...procedures].sort(),
  );

  // the write matrix: no procedure of their own, no change of the copy — but the answer
  await w.operator.write({
    entity: "procedure",
    kind: "create",
    payload: { site_id: w.site_id, title: "mine", checklist, created_at: now(), updated_at: now() },
  });
  await w.operator.write({
    entity: "work_order",
    entity_id: mine,
    kind: "update",
    payload: patch({ checklist_snapshot: { version: 1, items: [] } }),
  });
  const answer = await w.operator.write({
    entity: "checklist_result",
    kind: "append",
    payload: { work_order_id: mine, item_id: "guard", pass: true },
  });
  await w.operator.syncOnce();
  const reasons = w.operator.client.attention().map((i) => i.reason);
  expect(reasons).toContain("operator may not create procedures");
  expect(reasons).toContain("operator may not change checklist_snapshot on a work order");
  expect(w.operator.client.pendingOps()).toEqual([]);
  await syncAll(w.all);
  expect(w.manager.get("checklist_result", answer.entity_id)?.fields).toMatchObject({
    work_order_id: mine,
    item_id: "guard",
    pass: true,
  });
  // answered: the copy is locked for the manager too (`checklist_locked`)
  await w.manager.write({
    entity: "work_order",
    entity_id: mine,
    kind: "update",
    payload: patch({ checklist_snapshot: checklist, procedure_id: null }),
  });
  await w.manager.syncOnce();
  expect(w.manager.client.attention().map((i) => i.reason)).toContain("checklist_locked");
});

test("an operator gets nothing of a restricted document on any endpoint (contracts §50)", async () => {
  const w = world();
  const doc = await seedRestricted(w.stand, w.admin.node.token, w.site_id, "Wiring opcheck");
  await grantRestricted(w.stand, w.admin.node.token, doc.id, w.technician.person_id);
  await syncAll([...w.all, w.admin.node]);
  const mentions = (fields: Record<string, unknown>, id: string) =>
    id === doc.id ||
    id === doc.revision_id ||
    fields.document_id === doc.id ||
    fields.blob_sha === doc.sha;

  // bootstrap and pull: nothing of it for anyone, the operator and the admin included
  for (const node of [w.operator, w.technician, w.admin.node]) {
    const boot = await node.bootstrap();
    expect(boot.states.filter((s) => mentions(s.fields, s.entity_id))).toEqual([]);
    const pulled = await node.pull(0, boot.cursor);
    expect(pulled.ops.filter((o) => mentions(o.payload, o.entity_id))).toEqual([]);
    expect(pulled.resend.filter((s) => mentions(s.fields, s.entity_id))).toEqual([]);
  }
  const forged = await w.operator.pullRaw(0, 0);
  if (forged.status === 200) {
    const body = forged.body as { ops: AcceptedOp[]; resend: EntityState[] };
    expect(body.ops.filter((o) => mentions(o.payload, o.entity_id))).toEqual([]);
  } else {
    expect(forged.status).toBe(409);
  }

  // `/blobs`: 404 for the operator, the granted technician and the admin who uploaded it
  for (const node of [w.operator, w.technician, w.admin.node]) {
    expect((await node.getBlob(doc.sha)).status).toBe(404);
    expect((await node.headBlob(doc.sha)).status).toBe(404);
    const viaQuery = await w.stand.call("GET", `/blobs/${doc.sha}?token=${node.token}`);
    expect(viaQuery.status).toBe(404);
  }

  // the restricted routes: 403 for the operator, `?token=` too; the technician's grant opens it
  for (const path of restrictedReadRoutes(doc)) {
    const r = await w.stand.call("GET", path, { token: w.operator.token });
    expect(r.status, `GET ${path} as operator`).toBe(403);
    expect(r.body).toEqual({ error: "forbidden" });
  }
  const viaQuery = await w.stand.call(
    "GET",
    `${restrictedFilePath(doc)}?token=${w.operator.token}`,
  );
  expect(viaQuery.status).toBe(403);
  const opened = await w.stand.call("GET", restrictedFilePath(doc), {
    token: w.technician.token,
  });
  expect(opened.status, "the granted technician opens it").toBe(200);
  expect(opened.response.headers()["cache-control"]).toBe("no-store");
  expect(Buffer.from(await opened.response.body()).equals(doc.bytes)).toBe(true);
  // without a session: 401
  expect((await w.stand.call("GET", restrictedFilePath(doc))).status).toBe(401);

  // every admin route of the document refuses the operator (and the technician)
  for (const node of [w.operator, w.technician]) {
    for (const [method, path] of restrictedAdminRoutes(doc.id, w.technician.person_id)) {
      const r = await w.stand.call(method, path, { token: node.token, body: {} });
      expect(r.status, `${method} ${path} as ${node.person_id}`).toBe(403);
    }
  }
  // a phone cannot make a document restricted or link one: the authority refuses
  await w.manager.write({
    entity: "document",
    kind: "create",
    payload: {
      site_id: w.site_id,
      title: "sneaky opcheck",
      kind: "manual",
      access_class: "restricted",
    },
  });
  await w.manager.syncOnce();
  expect(w.manager.client.attention().map((i) => i.reason)).toContain("restricted_server_only");
});

test("a viewer reads like a technician and writes nothing: the sheet and reliability 200; export, poster and admin 403 (contracts §68.1)", async () => {
  const w = world();
  const viewer = await w.admin.pairPerson("Viewer opcheck", "viewer", w.site_id);
  const wo = await newWorkOrder(w, w.manager, { assignee_id: null });
  await syncAll([...w.all, viewer]);

  // reads: every work order of the site, colleagues, the storeroom's catalog like a technician
  const boot = await viewer.bootstrap();
  expect(idsOf(boot.states, "work_order")).toContain(wo);
  expect(idsOf(boot.states, "person")).toContain(w.technician.person_id);

  // the reads of the server: the work order sheet, the zip and the reliability figures
  const sheet = await w.stand.call("GET", `/api/work-orders/${wo}/pdf`, { token: viewer.token });
  expect(sheet.status, "the work order sheet").toBe(200);
  const zip = await w.stand.call("POST", "/api/work-orders/pdf.zip", {
    token: viewer.token,
    body: { ids: [wo] },
  });
  expect(zip.status, "the zip").toBe(200);
  const figures = await w.stand.call(
    "GET",
    `/api/reliability?site_id=${w.site_id}&from=0&to=${Date.now()}`,
    { token: viewer.token },
  );
  expect(figures.status, "the reliability figures").toBe(200);

  // everything else: 403 — the export and the poster stay a manager's, the admin API an admin's
  for (const [method, path] of [
    ["GET", "/api/export/work-orders.csv"],
    ["GET", "/api/export/everything.json"],
    ["GET", `/api/report/poster.pdf?site=${w.site_id}`],
    ["GET", "/api/documents/restricted"],
    ["GET", "/api/admin/journal"],
    ["POST", "/api/admin/people"],
    ["POST", "/api/admin/invites"],
  ] as const) {
    const r = await w.stand.call(method, path, { token: viewer.token, body: {} });
    expect(r.status, `${method} ${path} as viewer`).toBe(403);
  }

  // the write matrix: no work order, no request, no comment — refused, nothing left queued
  await viewer.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({ site_id: w.site_id, title: "viewer work" }),
  });
  await viewer.write({
    entity: "request",
    kind: "create",
    payload: request(viewer, w.site_id, "viewer report"),
  });
  await viewer.write({ entity: "comment", kind: "append", payload: comment(viewer, wo, "seen") });
  await viewer.syncOnce();
  const reasons = viewer.client.attention().map((i) => i.reason);
  expect(reasons).toHaveLength(3);
  for (const reason of reasons) expect(reason).toMatch(/^viewer may not /);
  expect(viewer.client.pendingOps()).toEqual([]);
});
