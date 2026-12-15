// Contracts §165.2, §165.4 through the runtime: how far an operator's remark travels. A remark
// reaches the technicians, the operators and the administrators of its site, a manager and a viewer
// too unless it is «floor only» — then the server sends it, its comments and its voice note to no
// manager's or viewer's device by pull or by bootstrap, serves its blob to none of them, and answers
// their History and export without it, while an administrator's export carries it. The paths that
// scan the authority's state without the read check (the board, the digest, the request.new wait,
// the open-report count and ack) leave remarks out.

import { quickFixIds, quickFixWrites, sha256Hex } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { waitInfo } from "./automation-match.ts";
import { buildBoardData } from "./board-devices.ts";
import { digestCounts } from "./digest.ts";
import {
  allLines,
  type HistoryWorld,
  history,
  historyServers,
  historyWorld,
  syncAll,
  write,
} from "./history-testkit.ts";
import { siteClock } from "./notify-rules.ts";
import { openReportsOf } from "./open-reports.ts";
import type { TestClient } from "./testkit.ts";

afterEach(() => {
  for (const s of historyServers.splice(0)) s.destroy();
});

/** A WebM header followed by filler: the bytes of a voice note. */
function note(length: number): Uint8Array<ArrayBuffer> {
  const head = [
    0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01, 0x42, 0xf2, 0x81,
    0x04, 0x42, 0xf3, 0x81, 0x08, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d, 0x42, 0x87, 0x81, 0x04,
    0x42, 0x85, 0x81, 0x02, 0x18, 0x53, 0x80, 0x67,
  ];
  const out = new Uint8Array(Math.max(length, head.length));
  out.set(head);
  out[head.length] = 11;
  return out;
}

/** Uploads `data` as one chunk and completes it as a recording. */
async function upload(client: TestClient, data: Uint8Array<ArrayBuffer>): Promise<string> {
  const sha = await sha256Hex(data);
  const chunk = await client.fetch(`/blobs/${sha}/chunks/0`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: data,
  });
  expect(chunk.status).toBe(200);
  const done = await client.fetch(`/blobs/${sha}/complete`, {
    method: "POST",
    body: JSON.stringify({ size: data.byteLength, mime: "audio/webm;codecs=opus" }),
  });
  expect(done.status).toBe(200);
  return sha;
}

interface Remarks {
  asset: string;
  /** A plain request, for the counts that must stay requests'. */
  request: string;
  /** Olive's remark, open to every role of the site. */
  open: string;
  /** Olive's «floor only» remark, with Oscar's comment and Olive's voice note. */
  floor: string;
  comment: string;
  link: string;
  sha: string;
}

async function remarks(w: HistoryWorld): Promise<Remarks> {
  const { site, mia, olive, oscar } = w;
  const asset = await write(w, mia, "asset", "create", { site_id: site, name: "Press 4" });
  const request = await write(w, olive, "request", "create", {
    site_id: site,
    asset_id: asset,
    title: "Belt noise",
    status: "new",
    reporter_id: olive.person_id,
  });
  const base = (floor: boolean, title: string) => ({
    site_id: site,
    asset_id: asset,
    kind: "remark",
    floor_only: floor,
    title,
    status: "new",
    reporter_id: olive.person_id,
    reporter_name: "Olive",
  });
  const open = await write(w, olive, "request", "create", base(false, "Belt squeaks"));
  const floor = await write(w, olive, "request", "create", base(true, "Guard is loose"));
  const comment = await write(w, oscar, "comment", "append", {
    entity: "request",
    entity_id: floor,
    body: "Same here",
  });
  const sha = await upload(olive, note(3000));
  const link = await write(w, olive, "attachment_link", "append", {
    blob_sha: sha,
    entity: "request",
    entity_id: floor,
    kind: "audio",
    by: olive.person_id,
    at: w.s.clock.now(),
  });
  for (const c of w.everyone) await c.sync();
  return { asset, request, open, floor, comment, link, sha };
}

const idsIn = (client: TestClient, entity: string): string[] =>
  [...client.node.replica.scan(entity)].map((r) => r.entity_id);

describe("how far a remark travels (contracts §165.2)", () => {
  it("by pull: technicians, operators and administrators hold the floor-only remark, its comment and its voice link; managers and viewers do not", async () => {
    const w = await historyWorld();
    const r = await remarks(w);
    const holders = [w.tom, w.olive, w.oscar, w.admin];
    for (const c of holders) {
      expect(idsIn(c, "request"), c.person_id).toContain(r.floor);
      expect(idsIn(c, "comment"), c.person_id).toContain(r.comment);
      expect(idsIn(c, "attachment_link"), c.person_id).toContain(r.link);
    }
    for (const c of [w.mia, w.vic]) {
      expect(idsIn(c, "request"), c.person_id).not.toContain(r.floor);
      expect(idsIn(c, "comment"), c.person_id).not.toContain(r.comment);
      expect(idsIn(c, "attachment_link"), c.person_id).not.toContain(r.link);
    }
    // the remark that is not floor-only reaches everyone of the site; a plain request is still the
    // operators' own, so Oscar holds the remark and not Olive's request
    for (const c of [w.tom, w.olive, w.oscar, w.admin, w.mia, w.vic]) {
      expect(idsIn(c, "request"), c.person_id).toContain(r.open);
    }
    expect(idsIn(w.oscar, "request")).not.toContain(r.request);
    expect(idsIn(w.mia, "request")).toContain(r.request);
    // another site's technician holds none of it
    expect(idsIn(w.eve, "request")).toEqual([]);
  });

  it("by bootstrap and by the raw pull: the floor-only remark is nowhere in a manager's or a viewer's answer", async () => {
    const w = await historyWorld();
    const r = await remarks(w);
    for (const c of [w.mia, w.vic]) {
      const boot = await (await c.fetch("/sync/bootstrap")).text();
      expect(boot, `${c.person_id} bootstrap`).not.toContain(r.floor);
      expect(boot, `${c.person_id} bootstrap`).not.toContain(r.comment);
      expect(boot, `${c.person_id} bootstrap`).not.toContain(r.sha);
      expect(boot, `${c.person_id} bootstrap`).toContain(r.open);
      const pull = await (await c.fetch("/sync/pull?since=0&cursor=0")).text();
      expect(pull, `${c.person_id} pull`).not.toContain(r.floor);
      expect(pull, `${c.person_id} pull`).not.toContain(r.sha);
    }
    for (const c of [w.tom, w.oscar, w.admin]) {
      const boot = await (await c.fetch("/sync/bootstrap")).text();
      expect(boot, `${c.person_id} bootstrap`).toContain(r.floor);
      expect(boot, `${c.person_id} bootstrap`).toContain(r.comment);
    }
  });

  it("the voice note of a floor-only remark: played by the roles that read it, a 404 for the rest", async () => {
    const w = await historyWorld();
    const r = await remarks(w);
    for (const c of [w.tom, w.olive, w.oscar, w.admin]) {
      expect((await c.fetch(`/blobs/${r.sha}`)).status, c.person_id).toBe(200);
    }
    for (const c of [w.mia, w.vic, w.eve]) {
      expect((await c.fetch(`/blobs/${r.sha}`)).status, c.person_id).toBe(404);
    }
  });

  it("History: a technician reads the floor-only remark's record, a manager is told nothing exists", async () => {
    const w = await historyWorld();
    const r = await remarks(w);
    expect((await history(w, w.tom, "request", r.floor)).status).toBe(200);
    expect((await history(w, w.admin, "request", r.floor)).status).toBe(200);
    expect((await history(w, w.mia, "request", r.floor)).status).toBe(404);
    expect((await history(w, w.mia, "request", r.open)).status).toBe(200);
  });

  it("export: a manager's requests leave the floor-only remark out and list the other as a request; an administrator's carry both", async () => {
    const w = await historyWorld();
    const r = await remarks(w);
    const ids = async (c: TestClient): Promise<string[]> => {
      const res = await c.fetch("/api/export/requests.json");
      expect(res.status).toBe(200);
      return ((await res.json()) as { rows: Array<{ id: string }> }).rows.map((row) => row.id);
    };
    const manager = await ids(w.mia);
    expect(manager).toContain(r.open);
    expect(manager).toContain(r.request);
    expect(manager).not.toContain(r.floor);
    const admin = await ids(w.admin);
    expect(admin).toContain(r.floor);
    expect(admin).toContain(r.open);
  });
});

describe("a mechanic's «Seen» travels with its remark (contracts §166.2)", () => {
  const seen = (w: HistoryWorld, remark: string) =>
    write(w, w.tom, "comment", "append", {
      entity: "request",
      entity_id: remark,
      body: "Seen",
      kind: "seen",
      by_name: "Tom",
      by: w.tom.person_id,
      at: w.s.clock.now(),
    });

  it("on an open remark everyone of the site holds it, the writer included, with its name snapshot", async () => {
    const w = await historyWorld();
    const r = await remarks(w);
    const id = await seen(w, r.open);
    for (const c of w.everyone) await c.sync();
    for (const c of [w.tom, w.olive, w.oscar, w.admin, w.mia, w.vic]) {
      expect(idsIn(c, "comment"), c.person_id).toContain(id);
    }
    const row = w.olive.node.replica.get("comment", id);
    expect(row?.fields).toMatchObject({ kind: "seen", by_name: "Tom", body: "Seen" });
    // another site's technician holds none of it
    expect(idsIn(w.eve, "comment")).toEqual([]);
  });

  it("on a floor-only remark it is a comment read through its parent: no manager or viewer holds it by pull or bootstrap, and its History is the remark's", async () => {
    const w = await historyWorld();
    const r = await remarks(w);
    const id = await seen(w, r.floor);
    for (const c of w.everyone) await c.sync();
    for (const c of [w.tom, w.olive, w.oscar, w.admin]) {
      expect(idsIn(c, "comment"), c.person_id).toContain(id);
    }
    for (const c of [w.mia, w.vic]) {
      expect(idsIn(c, "comment"), c.person_id).not.toContain(id);
      const boot = await (await c.fetch("/sync/bootstrap")).text();
      expect(boot, `${c.person_id} bootstrap`).not.toContain(id);
      const pull = await (await c.fetch("/sync/pull?since=0&cursor=0")).text();
      expect(pull, `${c.person_id} pull`).not.toContain(id);
    }
    // History is the parent's: Tom's page of the remark lists the «Seen» (kind and snapshot with it),
    // a manager is told nothing exists.
    const lines = await allLines(w, w.tom, "request", r.floor, 50);
    const mark = lines.find((l) => l.entity === "comment" && l.entity_id === id);
    expect(mark?.fields.find((f) => f.field === "kind")?.after).toBe("seen");
    expect((await history(w, w.mia, "request", r.floor)).status).toBe(404);
  });

  it("a manager's «Seen» on a floor-only remark is refused, an operator's on any remark too", async () => {
    const w = await historyWorld();
    const r = await remarks(w);
    const body = (c: TestClient, remark: string) => ({
      entity: "request",
      entity_id: remark,
      body: "Seen",
      kind: "seen",
      by: c.person_id,
      at: w.s.clock.now(),
    });
    await expect(write(w, w.mia, "comment", "append", body(w.mia, r.floor))).rejects.toThrow();
    await expect(write(w, w.oscar, "comment", "append", body(w.oscar, r.open))).rejects.toThrow();
    // a manager marks the remark everyone reads
    await expect(write(w, w.mia, "comment", "append", body(w.mia, r.open))).resolves.toBeTruthy();
  });
});

describe("a mechanic's quick fix travels with its remark (contracts §166.3, §166.5)", () => {
  /** Tom records «Fixed» on `remark` through his own device, as the sheet does; every device syncs. */
  async function fix(w: HistoryWorld, asset: string, remark: string, floorOnly: boolean) {
    const secret = floorOnly ? "Guard is loose" : "Belt squeaks";
    w.s.clock.advance(1000);
    const writes = quickFixWrites({
      ids: await quickFixIds("seed-reach", w.s.clock.now()),
      siteId: w.site,
      assetId: asset,
      personId: w.tom.person_id,
      byName: "Tom",
      now: w.s.clock.now(),
      workedOn: w.s.clock.now() - (w.s.clock.now() % 86_400_000),
      rateAt: null,
      minutes: 15,
      text: "belt tightened",
      takeSha: null,
      remark: floorOnly
        ? { id: remark, floorOnly: true }
        : { id: remark, floorOnly: false, title: secret, description: null },
      words: {
        quickFix: "Quick fix",
        quickFixOn: "Quick fix on Press 4",
        voiceNote: "Voice note",
        fixed: "Fixed",
      },
      stops: [],
    });
    // One push of consecutive ops, as the app's `writeMany` queues them.
    for (const write of writes) await w.tom.node.localWrite(write);
    const out = await w.tom.sync();
    expect(out.push?.rejected).toEqual([]);
    await syncAll(w);
    return { workOrder: writes[0]?.entity_id as string, secret };
  }
  const kinds = (c: TestClient): string[] =>
    [...c.node.replica.scan("notification")].map((n) =>
      n.cls === "editable" ? String(n.fields.kind) : "",
    );

  it("a floor-only remark fixed: the manager holds the quick fix and its labour but nothing of the remark; the writer is told", async () => {
    const w = await historyWorld();
    const r = await remarks(w);
    const { workOrder, secret } = await fix(w, r.asset, r.floor, true);
    // managers and viewers read the work order and its minutes, never the remark, its answer or its words
    for (const c of [w.mia, w.vic]) {
      const state = c.node.replica.get("work_order", workOrder);
      expect(state?.cls === "editable" && state.fields, c.person_id).toMatchObject({
        title: "Quick fix on Press 4",
        quick_fix: true,
        status: "done",
        source_request_id: r.floor,
      });
      expect(idsIn(c, "labor_entry"), c.person_id).toHaveLength(1);
      expect(idsIn(c, "request"), c.person_id).not.toContain(r.floor);
      expect(
        [...c.node.replica.scan("comment")].some(
          (row) => row.cls === "row" && row.fields.kind === "fixed",
        ),
        c.person_id,
      ).toBe(false);
      const boot = await (await c.fetch("/sync/bootstrap")).text();
      expect(boot, `${c.person_id} bootstrap`).not.toContain(secret);
      expect(boot, `${c.person_id} bootstrap`).toContain("belt tightened");
      expect(kinds(c), c.person_id).not.toContain("remark_fixed");
    }
    // the writer reads the line and is told; the work order is not on their device (§68.2)
    expect(
      [...w.olive.node.replica.scan("comment")].some(
        (row) => row.cls === "row" && row.fields.kind === "fixed" && row.fields.by_name === "Tom",
      ),
    ).toBe(true);
    expect(w.olive.node.replica.get("work_order", workOrder)).toBeUndefined();
    expect(kinds(w.olive)).toContain("remark_fixed");
    expect(kinds(w.olive)).not.toContain("wo_done");
    // another operator who reads the floor-only remark holds the answer too
    expect(
      [...w.oscar.node.replica.scan("comment")].some(
        (row) => row.cls === "row" && row.fields.kind === "fixed",
      ),
    ).toBe(true);
    expect(kinds(w.oscar)).not.toContain("remark_fixed");
  });

  it("a remark everyone reads fixed: the manager holds the remark with its answer and the work order with the remark's title", async () => {
    const w = await historyWorld();
    const r = await remarks(w);
    const { workOrder } = await fix(w, r.asset, r.open, false);
    const state = w.mia.node.replica.get("work_order", workOrder);
    expect(state?.cls === "editable" && state.fields).toMatchObject({
      title: "Quick fix: Belt squeaks",
      quick_fix: true,
    });
    const remark = w.mia.node.replica.get("request", r.open);
    expect(remark?.cls === "editable" && remark.fields).toMatchObject({
      status: "accepted",
      work_order_id: workOrder,
    });
    expect(kinds(w.olive)).toContain("remark_fixed");
  });
});

describe("a work order made from a remark travels with it (contracts §166.7)", () => {
  /** Tom accepts `remark` into a new work order, the writes of the form (the Accept path), one push. */
  async function make(
    w: HistoryWorld,
    asset: string,
    remark: string,
    fields: { title: string; description?: string },
  ) {
    w.s.clock.advance(1000);
    const created = await w.tom.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: {
        site_id: w.site,
        asset_id: asset,
        type: "corrective",
        status: "open",
        priority: "medium",
        source_request_id: remark,
        ...fields,
      },
    });
    await w.tom.node.localWrite({
      entity: "request",
      entity_id: remark,
      kind: "update",
      payload: {
        status: "accepted",
        work_order_id: created.entity_id,
        triaged_by: w.tom.person_id,
        triaged_at: w.s.clock.now(),
      },
    });
    const out = await w.tom.sync();
    expect(out.push?.rejected).toEqual([]);
    await syncAll(w);
    return created.entity_id;
  }
  const kinds = (c: TestClient): string[] =>
    [...c.node.replica.scan("notification")].map((n) =>
      n.cls === "editable" ? String(n.fields.kind) : "",
    );

  it("a remark everyone reads: accepted whole, the writer told request_accepted (not remark_fixed), the manager holds both", async () => {
    const w = await historyWorld();
    const r = await remarks(w);
    const workOrder = await make(w, r.asset, r.open, {
      title: "Belt squeaks",
      description: "Belt squeaks at start",
    });
    const remark = w.olive.node.replica.get("request", r.open);
    expect(remark?.cls === "editable" && remark.fields).toMatchObject({
      status: "accepted",
      work_order_id: workOrder,
      triaged_by: w.tom.person_id,
    });
    expect(kinds(w.olive)).toContain("request_accepted");
    expect(kinds(w.olive)).not.toContain("remark_fixed");
    // the work order is not the writer's to read (§68.2); the manager reads it with the remark
    expect(w.olive.node.replica.get("work_order", workOrder)).toBeUndefined();
    const forManager = w.mia.node.replica.get("work_order", workOrder);
    expect(forManager?.cls === "editable" && forManager.fields).toMatchObject({
      title: "Belt squeaks",
      source_request_id: r.open,
      status: "open",
    });
    expect(w.mia.node.replica.get("request", r.open)?.cls).toBe("editable");
    // the tapping mechanic is never told
    expect(kinds(w.tom)).not.toContain("request_accepted");
  });

  it("a floor-only remark: the writer is told, the manager holds the work order and nothing of the remark", async () => {
    const w = await historyWorld();
    const r = await remarks(w);
    const workOrder = await make(w, r.asset, r.floor, { title: "From a floor remark" });
    expect(kinds(w.olive)).toContain("request_accepted");
    expect(kinds(w.oscar)).not.toContain("request_accepted");
    for (const c of [w.mia, w.vic]) {
      const state = c.node.replica.get("work_order", workOrder);
      expect(state?.cls === "editable" && state.fields, c.person_id).toMatchObject({
        title: "From a floor remark",
        source_request_id: r.floor,
      });
      expect(idsIn(c, "request"), c.person_id).not.toContain(r.floor);
      const boot = await (await c.fetch("/sync/bootstrap")).text();
      expect(boot, `${c.person_id} bootstrap`).not.toContain("Guard is loose");
    }
  });
});

describe("the paths that skip the read check leave remarks out (contracts §165.4)", () => {
  it("the board lists the plain request and no remark", async () => {
    const w = await historyWorld();
    const r = await remarks(w);
    const data = buildBoardData(w.s.runtime, w.site, "test", w.s.clock.now());
    expect(data.requests.total).toBe(1);
    expect(data.requests.items.map((i) => i.title)).toEqual(["Belt noise"]);
    expect(JSON.stringify(data)).not.toContain("Guard is loose");
    expect(JSON.stringify(data)).not.toContain("Belt squeaks");
    expect(r.request).toBeTruthy();
  });

  it("the digest counts new requests, not remarks", async () => {
    const w = await historyWorld();
    await remarks(w);
    const store = w.s.runtime.authority.store;
    const now = w.s.clock.now();
    const clock = siteClock(now, "UTC");
    const counts = digestCounts(w.site, now, clock.date, "UTC", {
      scan: (e) => store.scan(e),
      get: (e, id) => store.get(e, id),
    });
    expect(counts.new_requests).toBe(1);
  });

  it("no rule waits on a remark: the request.new wait has nothing for it, and does for a request", async () => {
    const w = await historyWorld();
    const r = await remarks(w);
    const store = w.s.runtime.authority.store;
    expect(waitInfo("request.new", store.get("request", r.open))).toBeNull();
    expect(waitInfo("request.new", store.get("request", r.floor))).toBeNull();
    expect(waitInfo("request.new", store.get("request", r.request))).not.toBeNull();
  });

  it("the open-report count and «I see it too» are about requests: remarks are no open report", async () => {
    const w = await historyWorld();
    const r = await remarks(w);
    // Olive's request is the machine's only open report
    expect(openReportsOf(w.s.runtime, r.asset).count).toBe(1);
    const count = await w.oscar.fetch(`/api/assets/${r.asset}/open-reports`);
    expect(count.status).toBe(200);
    expect(((await count.json()) as { count: number }).count).toBe(1);
    // reject the request: nothing is open any more, though two remarks are on the machine
    await write(
      w,
      w.mia,
      "request",
      "update",
      { status: "rejected", reject_reason: "ok" },
      r.request,
    );
    expect(openReportsOf(w.s.runtime, r.asset).count).toBe(0);
    const ack = await w.oscar.fetch(`/api/assets/${r.asset}/open-reports/ack`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(ack.status).toBe(404);
    expect(((await ack.json()) as { error: string }).error).toBe("no_open_report");
  });
});
