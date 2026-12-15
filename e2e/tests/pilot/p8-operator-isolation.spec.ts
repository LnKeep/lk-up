// Pilot scenario 8 (plan 4.3 item 11, 5.11; contracts §22, §27, §30, §34): an operator gets no
// other person's request, no work order not assigned to them and no document of another site —
// through bootstrap, pull (a real and a forged cursor), `/blobs` (a document revision of another
// site, another person's request photo, also with `?token=`), export and every admin endpoint.
// Positive controls keep the refusals honest: the operator's own request photo and a general
// document of their own site are readable, a manager exports what the operator may not. The two
// non-admin routes of contracts §39 (`/api/assets/:id/open-reports`, `…/ack`) have their own
// assertion: an operator's answer carries only `count` and `newest_at`, the ack names no request
// but its number, another site's asset is 404, and the comment it writes never reaches the operator.
// A restricted document of their own site (contracts §50) is nowhere for them: not in bootstrap or
// pull, 404 at `/blobs`, 403 on the restricted routes (`?token=` too) and on every admin route.
// The history of a record (contracts §117) answers 404 for another person's request, a work order
// not theirs and another site's machine — the answer for an id that does not exist — and their own
// request's history names no hidden record.
// The REST API (contracts §115) is one more endpoint: a read token the admin makes for the operator
// lists nothing hidden on any `/api/v1` resource (all pages), 404 for every hidden id, and is 401
// on the admin routes. The same token through MCP (contracts §123): no write tool is offered, every
// `list_records` page holds nothing hidden, and a hidden record is a tool error saying what REST's
// 404 says.

import type { AcceptedOp, EntityState } from "@lkup/sync";
import { expect, test } from "@playwright/test";
import type { EmulatedNode } from "../sync/node.ts";
import {
  grantRestricted,
  restrictedFilePath,
  restrictedReadRoutes,
  type SeededRestricted,
  seedRestricted,
} from "../sync/restricted.ts";
import { attachment, idsOf, request, site, syncAll, workOrder } from "../sync/world.ts";
import { asset, type Pilot, pairPerson, pinManual, pngBytes, statesOf, usePilot } from "./pilot.ts";

const pilot = usePilot("P8");

/** Every route of the admin API (apps/server/src/sync/*.ts) with a made-up id where one is needed. */
const X = "01K00000000000000000000000";
const ADMIN_ENDPOINTS = [
  ["GET", "/api/admin/audit"],
  // Contracts §108.7: the audit trail export, per record and per period.
  ["GET", `/api/admin/audit/work-orders/${X}.csv`],
  ["GET", `/api/admin/audit/work-orders/${X}.pdf`],
  ["GET", "/api/admin/audit/export.csv?from=0&to=1"],
  ["GET", "/api/admin/audit/export.pdf?from=0&to=1"],
  ["GET", "/api/admin/invites"],
  ["POST", "/api/admin/invites"],
  ["DELETE", `/api/admin/invites/${X}`],
  ["GET", "/api/admin/journal"],
  ["GET", "/api/admin/nodes"],
  ["POST", `/api/admin/nodes/${X}/forget`],
  ["POST", `/api/admin/nodes/${X}/revoke`],
  // Contracts §90: a device made a station and back.
  ["POST", `/api/admin/nodes/${X}/station`],
  ["DELETE", `/api/admin/nodes/${X}/station`],
  ["GET", "/api/admin/pair-requests"],
  ["POST", `/api/admin/pair-requests/${X}/approve`],
  ["POST", `/api/admin/pair-requests/${X}/reject`],
  ["GET", "/api/admin/people"],
  ["POST", "/api/admin/people"],
  ["PATCH", `/api/admin/people/${X}`],
  ["POST", `/api/admin/people/${X}/password`],
  ["DELETE", `/api/admin/people/${X}/password`],
  ["POST", `/api/admin/people/${X}/pin`],
  ["DELETE", `/api/admin/people/${X}/pin`],
  ["GET", "/api/admin/plant"],
  ["PATCH", "/api/admin/plant"],
  ["GET", "/api/admin/policy"],
  ["GET", "/api/admin/server"],
  ["PATCH", "/api/admin/server"],
  ["GET", "/api/admin/sessions"],
  ["DELETE", `/api/admin/sessions/${X}`],
  ["POST", "/api/admin/snapshot"],
  ["GET", "/api/admin/snapshots"],
  ["POST", "/api/admin/restore"],
  ["GET", "/api/admin/telegram"],
  ["POST", "/api/admin/telegram"],
  ["DELETE", "/api/admin/telegram"],
  ["GET", "/api/admin/email"],
  ["PUT", "/api/admin/email"],
  ["DELETE", "/api/admin/email"],
  ["POST", "/api/admin/email/test"],
  // Contracts §92: the mail templates' preview.
  ["POST", "/api/admin/mail-templates/preview"],
  // Contracts §91.3: saved reports mailed on a schedule (managers and admins).
  ["GET", "/api/report-schedules"],
  ["POST", "/api/report-schedules"],
  ["PATCH", `/api/report-schedules/${X}`],
  ["DELETE", `/api/report-schedules/${X}`],
  ["POST", `/api/report-schedules/${X}/copy`],
  // Contracts §119.18: automation rules, their run log and «Try on a record» (managers and admins).
  ["GET", "/api/automations"],
  ["POST", "/api/automations"],
  ["POST", "/api/automations/order"],
  ["GET", `/api/automations/${X}`],
  ["PATCH", `/api/automations/${X}`],
  ["DELETE", `/api/automations/${X}`],
  ["GET", `/api/automations/${X}/runs`],
  ["POST", `/api/automations/${X}/try`],
  ["GET", "/api/admin/work-orders"],
  ["POST", "/api/admin/work-orders"],
  ["PUT", "/api/admin/backup/target"],
  ["POST", "/api/admin/backup/keys"],
  // Contracts §50: restricted documents.
  ["POST", "/api/admin/documents"],
  ["PATCH", `/api/admin/documents/${X}`],
  ["POST", `/api/admin/documents/${X}/revisions`],
  ["GET", `/api/admin/documents/${X}/grants`],
  ["POST", `/api/admin/documents/${X}/grants`],
  ["DELETE", `/api/admin/documents/${X}/grants/${X}`],
  // Contracts §99.4: contractor links (a manager at the work order's site; an operator never).
  ["GET", `/api/work-orders/${X}/contractor-links`],
  ["POST", `/api/work-orders/${X}/contractor-links`],
  ["DELETE", `/api/contractor-links/${X}`],
  // Contracts §115.4: API tokens (admins only).
  ["GET", "/api/admin/api-tokens"],
  ["POST", "/api/admin/api-tokens"],
  ["DELETE", `/api/admin/api-tokens/${X}`],
  // Contracts §146.1: LK On devices linked to an asset (admins only).
  ["GET", "/api/admin/lk-devices"],
  ["POST", "/api/admin/lk-devices"],
  ["DELETE", `/api/admin/lk-devices/${X}`],
  // Contracts §160.2: wall boards for a site (admins only).
  ["GET", "/api/admin/boards"],
  ["POST", "/api/admin/boards"],
  ["DELETE", `/api/admin/boards/${X}`],
  // Contracts §116.13: outgoing webhooks (admin).
  ["GET", "/api/admin/webhooks"],
  ["POST", "/api/admin/webhooks"],
  ["PATCH", `/api/admin/webhooks/${X}`],
  ["DELETE", `/api/admin/webhooks/${X}`],
  ["POST", `/api/admin/webhooks/${X}/pause`],
  ["POST", `/api/admin/webhooks/${X}/resume`],
  ["POST", `/api/admin/webhooks/${X}/rotate-secret`],
  ["POST", `/api/admin/webhooks/${X}/test`],
  ["GET", `/api/admin/webhooks/${X}/deliveries`],
  ["GET", `/api/admin/webhooks/${X}/deliveries/${X}`],
  ["POST", `/api/admin/webhooks/${X}/deliveries/${X}/redeliver`],
  ["POST", `/api/admin/webhooks/${X}/redeliver-failed`],
  // Contracts §121.8: the second factor's policy and an administrator's reset of a person's factor.
  ["GET", "/api/admin/second-factor"],
  ["PATCH", "/api/admin/second-factor"],
  ["POST", `/api/admin/people/${X}/second-factor/reset`],
  // Contracts §127.7: what a person made for others (tokens, webhooks, contractor links), read before Remove.
  ["GET", `/api/admin/people/${X}/minted`],
  // Contracts §120.11: single sign-on — the provider, its test, and the people linked to it.
  ["GET", "/api/admin/sso"],
  ["PUT", "/api/admin/sso/provider"],
  ["POST", "/api/admin/sso/provider/test"],
  ["DELETE", "/api/admin/sso/provider"],
  ["DELETE", `/api/admin/sso/identities/${X}`],
] as const;

/** Every dataset of Settings → Export (`apps/server/src/sync/export.ts`, contracts §59.4). */
const EXPORT_DATASETS = [
  "assets",
  "locations",
  "work-orders",
  "requests",
  "downtime",
  "components",
  "installations",
  "meters",
  "meter-readings",
  "parts",
  "movements",
  "labor",
  "costs",
  "failure-codes",
  "procedures",
  "bom",
  // Contracts §122.13: money, so the operator is refused it too.
  "costs-by-gl",
] as const;

interface World {
  operator: EmulatedNode;
  technician: EmulatedNode;
  manager: EmulatedNode;
  /** Ids the operator must never see, and why. */
  hidden: Map<string, string>;
  own: { request: string; work_order: string; photo: string };
  /** The technician's request: hidden from the operator, exported for the manager. */
  otherRequest: string;
  /** The work order assigned to the technician: hidden from the operator. */
  otherWorkOrder: string;
  /** The machine both site-1 requests are on (the open-reports routes, contracts §39). */
  line: string;
  /** Site 2's machine: 404 for the operator on those routes. */
  press: string;
  photoOfOthers: string;
  otherSiteDoc: string;
  ownSiteDoc: string;
  /** A restricted document of the operator's own site, granted to the technician. */
  restricted: SeededRestricted;
}

/** Site 2 with its own manager and manual; on site 1 the others' requests and work orders. */
async function build(p: Pilot): Promise<World> {
  const adminNode = await pairPerson(p, `Admin ${p.tag}`, "admin");
  const site2 = await adminNode.write({
    entity: "site",
    kind: "create",
    payload: site(p.org_id, `Site 2 ${p.tag}`, `S2-${p.tag}`),
  });
  const pushed = await adminNode.syncOnce();
  expect(pushed.push?.rejected ?? []).toEqual([]);
  const manager2 = await pairPerson(p, `Manager 2 ${p.tag}`, "manager", {
    site_id: site2.entity_id,
  });
  const press = await manager2.write({
    entity: "asset",
    kind: "create",
    payload: asset(site2.entity_id, `Press ${p.tag}`, `${p.tag}-S2P`),
  });
  await manager2.syncOnce();
  const site2Manual = await pinManual(
    manager2,
    site2.entity_id,
    press.entity_id,
    `S2 manual ${p.tag}`,
  );

  const manager = await pairPerson(p, `Manager ${p.tag}`, "manager");
  const technician = await pairPerson(p, `Technician ${p.tag}`, "technician");
  const operator = await pairPerson(p, `Operator ${p.tag}`, "operator");
  const line = await manager.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, `Line ${p.tag}`, `${p.tag}-L`),
  });
  await manager.syncOnce();
  const site1Manual = await pinManual(manager, p.site_id, line.entity_id, `S1 manual ${p.tag}`);

  // Work orders: one for the operator, one for the technician.
  const woOwn = await manager.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({
      site_id: p.site_id,
      title: `mine ${p.tag}`,
      assignee_id: operator.person_id,
    }),
  });
  const woOther = await manager.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({
      site_id: p.site_id,
      title: `not mine ${p.tag}`,
      assignee_id: technician.person_id,
    }),
  });
  await manager.syncOnce();

  // Requests: the operator's own with a photo, the technician's with a photo, an anonymous one.
  const ownPhoto = await operator.uploadBlob(new Uint8Array(pngBytes(0x080808)), "image/png");
  const reqOwn = await operator.write({
    entity: "request",
    kind: "create",
    payload: request(operator, p.site_id, `my report ${p.tag}`, { asset_id: line.entity_id }),
  });
  await operator.write({
    entity: "attachment_link",
    kind: "append",
    payload: attachment(operator, ownPhoto, reqOwn.entity_id, "photo", "request"),
  });
  const otherPhoto = await technician.uploadBlob(new Uint8Array(pngBytes(0x090909)), "image/png");
  const reqOther = await technician.write({
    entity: "request",
    kind: "create",
    payload: request(technician, p.site_id, `technician report ${p.tag}`, {
      asset_id: line.entity_id,
    }),
  });
  await technician.write({
    entity: "attachment_link",
    kind: "append",
    payload: attachment(technician, otherPhoto, reqOther.entity_id, "photo", "request"),
  });
  // Contracts §50: a restricted drawing of their own site, opened by the technician's grant.
  const restricted = await seedRestricted(p.stand, p.admin.token, p.site_id, `Wiring ${p.tag}`);
  await grantRestricted(p.stand, p.admin.token, restricted.id, technician.person_id);
  const anon = await p.stand.expect<{ request_id: string }>("POST", "/api/report", {
    body: { title: `anonymous report ${p.tag}`, name: "Night shift" },
  });
  await syncAll([operator, technician, manager]);
  expect(operator.client.attention()).toEqual([]);
  expect(technician.client.attention()).toEqual([]);

  const hidden = new Map<string, string>([
    [woOther.entity_id, "a work order assigned to someone else"],
    [reqOther.entity_id, "another person's request"],
    [anon.request_id, "an anonymous request"],
    [site2Manual.document_id, "a document of another site"],
    [site2Manual.revision_id, "a revision of another site's document"],
    [site2Manual.link_id, "a link of another site's document"],
    [press.entity_id, "an asset of another site"],
    [restricted.id, "a restricted document of their own site"],
    [restricted.revision_id, "a revision of a restricted document"],
  ]);
  return {
    operator,
    technician,
    manager,
    hidden,
    own: { request: reqOwn.entity_id, work_order: woOwn.entity_id, photo: ownPhoto },
    otherRequest: reqOther.entity_id,
    otherWorkOrder: woOther.entity_id,
    line: line.entity_id,
    press: press.entity_id,
    photoOfOthers: otherPhoto,
    otherSiteDoc: site2Manual.sha,
    ownSiteDoc: site1Manual.sha,
    restricted,
  };
}

/** What a state or op mentions: its own id and every `*_id` / `entity_id` it points at. */
function mentions(fields: Record<string, unknown>, id: string): string[] {
  return [
    id,
    ...Object.entries(fields)
      .filter(([k, v]) => (k.endsWith("_id") || k === "entity_id") && typeof v === "string")
      .map(([, v]) => v as string),
  ];
}

function leaks(hidden: Map<string, string>, refs: string[]): string[] {
  return refs.filter((r) => hidden.has(r)).map((r) => `${r} (${hidden.get(r)})`);
}

test.describe("4.3 item 11 — an operator gets nothing that is not theirs on any endpoint", () => {
  test("bootstrap, pull, blobs, export, every admin endpoint and the REST API", async () => {
    test.setTimeout(240_000);
    const p = pilot();
    const w = await build(p);
    const o = w.operator;

    // Bootstrap: their own request and work order; nothing the map hides.
    const boot = await o.bootstrap();
    expect(idsOf(boot.states, "request")).toEqual([w.own.request]);
    expect(idsOf(boot.states, "work_order")).toEqual([w.own.work_order]);
    const bootLeaks = boot.states.flatMap((s: EntityState) =>
      leaks(w.hidden, mentions(s.fields, s.entity_id)),
    );
    expect(bootLeaks, "bootstrap").toEqual([]);
    // positive control: the general manual of their own site is theirs to read
    expect(
      boot.states.some(
        (s) => s.entity === "document_revision" && s.fields.blob_sha === w.ownSiteDoc,
      ),
    ).toBe(true);

    // Pull from the start of the log with a real cursor, and with a forged one.
    const pulled = await o.pull(0, boot.cursor);
    const pullLeaks = [
      ...pulled.ops.flatMap((op: AcceptedOp) =>
        leaks(w.hidden, mentions(op.payload, op.entity_id)),
      ),
      ...pulled.resend.flatMap((s) => leaks(w.hidden, mentions(s.fields, s.entity_id))),
    ];
    expect(pullLeaks, "pull").toEqual([]);
    expect(
      pulled.ops.some((op) => op.entity_id === w.own.request),
      "the pull does carry their own request",
    ).toBe(true);
    const forged = await o.pullRaw(0, 0);
    if (forged.status === 200) {
      const body = forged.body as { ops: AcceptedOp[]; resend: EntityState[] };
      expect(
        [
          ...body.ops.flatMap((op) => leaks(w.hidden, mentions(op.payload, op.entity_id))),
          ...body.resend.flatMap((s) => leaks(w.hidden, mentions(s.fields, s.entity_id))),
        ],
        "pull with a forged cursor",
      ).toEqual([]);
    } else {
      expect(forged.status).toBe(409);
    }

    // Blobs: another site's manual and another person's photo are 404, header or ?token= alike.
    for (const [sha, what] of [
      [w.otherSiteDoc, "another site's document revision"],
      [w.photoOfOthers, "another person's request photo"],
      [w.restricted.sha, "a restricted document's file"],
    ] as const) {
      expect((await o.getBlob(sha)).status, `GET ${what}`).toBe(404);
      expect((await o.headBlob(sha)).status, `HEAD ${what}`).toBe(404);
      const viaQuery = await p.stand.call("GET", `/blobs/${sha}?token=${o.token}`);
      expect(viaQuery.status, `GET ?token= ${what}`).toBe(404);
    }
    expect((await w.manager.getBlob(w.photoOfOthers)).status, "the manager reads the photo").toBe(
      200,
    );
    expect((await o.getBlob(w.own.photo)).status, "their own photo").toBe(200);
    expect((await o.getBlob(w.ownSiteDoc)).status, "their site's manual").toBe(200);

    // Restricted routes (contracts §50): 403 for the operator, header or `?token=` alike; the
    // technician's grant opens the file, `/blobs` serves it to nobody (not even the uploader).
    for (const path of restrictedReadRoutes(w.restricted)) {
      const r = await p.stand.call("GET", path, { token: o.token });
      expect(r.status, `GET ${path} as operator`).toBe(403);
    }
    const byQuery = await p.stand.call(
      "GET",
      `${restrictedFilePath(w.restricted)}?token=${o.token}`,
    );
    expect(byQuery.status, "the restricted file by ?token= as operator").toBe(403);
    const granted = await p.stand.call("GET", restrictedFilePath(w.restricted), {
      token: w.technician.token,
    });
    expect(granted.status, "the granted technician opens the restricted file").toBe(200);
    expect(
      (await p.stand.call("GET", `/blobs/${w.restricted.sha}`, { token: p.admin.token })).status,
    ).toBe(404);

    // Export (contracts §30): manager and up; the operator is refused every dataset.
    for (const dataset of EXPORT_DATASETS) {
      for (const format of ["csv", "json"]) {
        const r = await p.stand.call<{ error: string }>("GET", `/api/export/${dataset}.${format}`, {
          token: o.token,
        });
        expect(r.status, `export ${dataset}.${format} as operator`).toBe(403);
      }
    }
    const everything = await p.stand.call("GET", "/api/export/everything.json", { token: o.token });
    expect(everything.status, "everything.json as operator").toBe(403);
    const managerExport = await p.stand.call<{ rows: Array<{ id: string }> }>(
      "GET",
      "/api/export/requests.json",
      { token: w.manager.token },
    );
    expect(managerExport.status, "a manager exports the requests").toBe(200);
    expect(managerExport.body?.rows.map((r) => r.id)).toEqual(
      expect.arrayContaining([w.own.request, w.otherRequest]),
    );

    // Every admin endpoint refuses the operator's session.
    for (const [method, path] of ADMIN_ENDPOINTS) {
      const r = await p.stand.call(method, path, { token: o.token, body: {} });
      expect(r.status, `${method} ${path} as operator`).toBe(403);
    }

    // Contracts §39 (decision 4): the two routes an operator may call carry no request content.
    // Both site-1 requests (theirs and the technician's) are on the line: the count says two, and
    // nothing else — no id, title or reporter; the ack names only the number of the newest.
    const counted = await p.stand.call<Record<string, unknown>>(
      "GET",
      `/api/assets/${w.line}/open-reports`,
      { token: o.token },
    );
    expect(counted.status, "open-reports as operator").toBe(200);
    expect(Object.keys(counted.body ?? {}).sort()).toEqual(["count", "newest_at"]);
    expect(counted.body?.count).toBe(2);
    expect(typeof counted.body?.newest_at).toBe("number");
    const countedText = JSON.stringify(counted.body);
    expect(
      leaks(
        w.hidden,
        [...w.hidden.keys()].filter((id) => countedText.includes(id)),
      ),
    ).toEqual([]);
    expect(countedText).not.toContain("technician report");
    expect(countedText).not.toContain(w.technician.person_id);
    const acked = await p.stand.call<Record<string, unknown>>(
      "POST",
      `/api/assets/${w.line}/open-reports/ack`,
      { token: o.token, body: { note: `seen by ${p.tag}` } },
    );
    expect(acked.status, "open-reports ack as operator").toBe(200);
    expect(Object.keys(acked.body ?? {})).toEqual(["request_number"]);
    expect(acked.body?.request_number).toMatch(/^REQ-\d+$/);
    // another site's machine: 404 on both routes, as if it did not exist
    for (const [method, path] of [
      ["GET", `/api/assets/${w.press}/open-reports`],
      ["POST", `/api/assets/${w.press}/open-reports/ack`],
    ] as const) {
      const r = await p.stand.call(method, path, { token: o.token, body: {} });
      expect(r.status, `${method} ${path} as operator`).toBe(404);
    }
    // The comment the server wrote sits on the technician's request: the manager reads it, the
    // operator's pull never carries it (the comment follows its parent's visibility).
    await w.manager.syncOnce();
    const seen = (await statesOf(w.manager)).filter(
      (s) =>
        s.entity === "comment" &&
        s.fields.entity_id === w.otherRequest &&
        String(s.fields.body).includes("sees it too"),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.fields.body).toBe(`Operator ${p.tag} sees it too: seen by ${p.tag}`);
    const afterAck = await o.pull(0, boot.cursor);
    expect(
      afterAck.ops.filter((op: AcceptedOp) => op.entity === "comment"),
      "the operator's pull after the ack",
    ).toEqual([]);
    expect(
      afterAck.ops.flatMap((op: AcceptedOp) => leaks(w.hidden, mentions(op.payload, op.entity_id))),
    ).toEqual([]);

    // Contracts §117: the history of a record. Another person's request, a work order assigned to
    // someone else and another site's machine are 404 — the answer for an id that is not there —
    // and the manager, who reads them, gets 200 (the positive control).
    type History = { lines?: Array<{ entity: string; entity_id: string }> };
    const history = (entity: string, id: string, token = o.token) =>
      p.stand.call<History & { error?: string }>("GET", `/api/history/${entity}/${id}`, { token });
    const nothing = await history("request", "01K00000000000000000000001");
    expect(nothing.status, "history of a request that does not exist").toBe(404);
    for (const [entity, id, what, managerReads] of [
      ["request", w.otherRequest, "another person's request", true],
      ["work_order", w.otherWorkOrder, "a work order assigned to someone else", true],
      // Site 2's machine is the other site's manager's, not this one's.
      ["asset", w.press, "another site's machine", false],
    ] as const) {
      const r = await history(entity, id);
      expect(r.status, `history of ${what}`).toBe(404);
      expect(r.body, `history of ${what}`).toEqual(nothing.body);
      const manager = await history(entity, id, w.manager.token);
      expect(manager.status, `the manager: ${what}`).toBe(managerReads ? 200 : 404);
    }
    // Their own request: 200, and not one line mentions a record the operator does not read.
    const own = await history("request", w.own.request);
    expect(own.status, "history of their own request").toBe(200);
    const ownLines = own.body?.lines ?? [];
    expect(ownLines.some((l) => l.entity === "request" && l.entity_id === w.own.request)).toBe(
      true,
    );
    expect(
      ownLines.flatMap((l) => leaks(w.hidden, [l.entity_id])),
      "the lines of their own request",
    ).toEqual([]);
    // Contracts §115 (115.12 (6)): the REST API is one more endpoint. The admin makes a read token
    // for the operator; every /api/v1 list, all its pages, holds nothing the map hides, every hidden
    // id is 404 on every resource, their own records are there (the control), and the token is
    // 401 on the admin routes.
    const made = await p.stand.expect<{ id: string; token: string }>(
      "POST",
      "/api/admin/api-tokens",
      {
        token: p.admin.token,
        body: { name: `P8 ${p.tag}`, person_id: o.person_id, scope: "read" },
      },
    );
    const bearer = made.token;
    const document = await p.stand.call<{ paths: Record<string, unknown> }>(
      "GET",
      "/api/v1/openapi.json",
    );
    expect(document.status).toBe(200);
    // the lists are the document's own: a path with no parameter, but `me` and the document itself
    const lists = Object.keys(document.body?.paths ?? {})
      .filter((path) => /^\/[a-z-]+$/.test(path) && path !== "/me" && path !== "/openapi.json")
      .map((path) => path.slice(1));
    expect(lists.length, "the resources of the API").toBeGreaterThanOrEqual(16);
    expect(lists).toEqual(expect.arrayContaining(["requests", "work-orders", "assets"]));
    const me = await p.stand.call<{ data: { person: { id: string }; role: string } }>(
      "GET",
      "/api/v1/me",
      { token: bearer },
    );
    expect(me.status, "/api/v1/me with the operator's token").toBe(200);
    expect(me.body?.data.person.id).toBe(o.person_id);
    expect(me.body?.data.role).toBe("operator");
    const listed = new Map<string, string[]>();
    for (const path of lists) {
      const ids: string[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 200; page++) {
        const query: string = `limit=500&include_deleted=true${cursor ? `&cursor=${cursor}` : ""}`;
        const r = await p.stand.call<{
          data: Array<Record<string, unknown>>;
          next_cursor: string | null;
        }>("GET", `/api/v1/${path}?${query}`, { token: bearer });
        expect(r.status, `GET /api/v1/${path}`).toBe(200);
        for (const row of r.body?.data ?? []) {
          ids.push(String(row.id));
          expect(leaks(w.hidden, mentions(row, String(row.id))), `/api/v1/${path}`).toEqual([]);
        }
        cursor = r.body?.next_cursor ?? null;
        if (cursor === null) break;
      }
      listed.set(path, ids);
    }
    // positive controls: their own request and work order are listed, and a get of each is 200
    expect(listed.get("requests")).toEqual([w.own.request]);
    expect(listed.get("work-orders")).toEqual([w.own.work_order]);
    for (const [path, id] of [
      ["requests", w.own.request],
      ["work-orders", w.own.work_order],
    ] as const) {
      const r = await p.stand.call("GET", `/api/v1/${path}/${id}`, { token: bearer });
      expect(r.status, `GET /api/v1/${path}/${id} (their own)`).toBe(200);
    }
    // the other's request and work order, and everything else the map hides, are 404 on every
    // resource: as if they did not exist
    for (const id of [w.otherRequest, w.otherWorkOrder]) {
      for (const path of ["requests", "work-orders"]) {
        const r = await p.stand.call<{ error: string }>("GET", `/api/v1/${path}/${id}`, {
          token: bearer,
        });
        expect(r.status, `GET /api/v1/${path}/${id}`).toBe(404);
        expect(r.body?.error).toBe("not_found");
      }
    }
    for (const id of w.hidden.keys()) {
      for (const path of lists) {
        const r = await p.stand.call("GET", `/api/v1/${path}/${id}`, { token: bearer });
        expect(r.status, `GET /api/v1/${path}/${id} (${w.hidden.get(id)})`).toBe(404);
      }
    }
    // Contracts §123.12 (1): the same token through MCP (`POST /api/mcp`) reads exactly what REST lets
    // it: no write tool is offered, every `list_records` page of every resource holds nothing the map
    // hides, a hidden record is a tool error that says no more than REST's 404, and their own request
    // is there (the control).
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    interface McpAnswer {
      result?: {
        tools?: Array<{ name: string }>;
        isError?: boolean;
        structuredContent?: {
          data?: Array<Record<string, unknown>> | Record<string, unknown>;
          next_cursor?: string | null;
          error?: string;
        };
      };
      error?: { code: number; message: string };
    }
    let rpcId = 0;
    const mcp = (method: string, params: Record<string, unknown>, name?: string) =>
      p.stand.call<McpAnswer>("POST", "/api/mcp", {
        token: bearer,
        headers: {
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": method,
          ...(name ? { "Mcp-Name": name } : {}),
        },
        body: { jsonrpc: "2.0", id: ++rpcId, method, params: { ...params, _meta: meta } },
      });
    const offered = await mcp("tools/list", {});
    expect(offered.status, JSON.stringify(offered.body)).toBe(200);
    const toolNames = (offered.body?.result?.tools ?? []).map((t) => t.name);
    expect(toolNames).toHaveLength(9);
    expect(toolNames.filter((n) => /^(create|update|change|record)_/.test(n))).toEqual([]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await mcp("tools/call", { name, arguments: args }, name);
      expect(r.status, `${name} ${JSON.stringify(args)}`).toBe(200);
      expect(r.body?.error, JSON.stringify(r.body)).toBeUndefined();
      return r.body?.result as NonNullable<McpAnswer["result"]>;
    };
    for (const path of lists) {
      let cursor: string | undefined;
      for (let page = 0; page < 200; page++) {
        const got = await call("list_records", {
          resource: path,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        expect(got.isError, `list_records ${path}: ${JSON.stringify(got.structuredContent)}`).toBe(
          false,
        );
        const data = (got.structuredContent?.data ?? []) as Array<Record<string, unknown>>;
        for (const row of data) {
          expect(leaks(w.hidden, mentions(row, String(row.id))), `MCP ${path}`).toEqual([]);
        }
        cursor = got.structuredContent?.next_cursor ?? undefined;
        if (cursor === undefined) break;
      }
    }
    for (const [resource, id] of [
      ["requests", w.otherRequest],
      ["work-orders", w.otherWorkOrder],
    ] as const) {
      const hiddenOne = await call("get_record", { resource, id });
      expect(hiddenOne.isError, `get_record ${resource} ${id}`).toBe(true);
      const viaRest = await p.stand.call<Record<string, unknown>>(
        "GET",
        `/api/v1/${resource}/${id}`,
        { token: bearer },
      );
      expect(viaRest.status).toBe(404);
      // no more than REST's 404 says: the same body, nothing added
      expect(hiddenOne.structuredContent).toEqual(viaRest.body);
      expect(hiddenOne.structuredContent?.error).toBe("not_found");
    }
    const ownList = await call("list_requests", {});
    expect(ownList.isError).toBe(false);
    expect(
      ((ownList.structuredContent?.data ?? []) as Array<Record<string, unknown>>).map((r) => r.id),
    ).toEqual([w.own.request]);
    const ownOne = await call("get_record", { resource: "requests", id: w.own.request });
    expect(ownOne.isError).toBe(false);
    // a read token reads only; and it is no session: the admin routes are 401
    const write = await p.stand.call<{ error: string }>("POST", "/api/v1/requests", {
      token: bearer,
      body: { site_id: p.site_id, title: `via the API ${p.tag}` },
    });
    expect(write.status).toBe(403);
    expect(write.body?.error).toBe("read_only_token");
    const adminList = await p.stand.call("GET", "/api/admin/api-tokens", { token: bearer });
    expect(adminList.status, "GET /api/admin/api-tokens with the API token").toBe(401);
    const revoked = await p.stand.call("DELETE", `/api/admin/api-tokens/${made.id}`, {
      token: p.admin.token,
    });
    expect(revoked.status).toBe(204);
    expect((await p.stand.call("GET", "/api/v1/me", { token: bearer })).status).toBe(401);
  });
});
