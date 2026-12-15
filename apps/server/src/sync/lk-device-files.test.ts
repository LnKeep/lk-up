// Contracts §152: the files of a LineKeeper On device — the PLC program (an L5X, checked by its
// bytes) and the HMI export — become documents of the asset through `POST /api/lk/v1/files`. The
// tests: the request and its refusals (152.1), the document, its link and its revisions (152.2),
// the stored type (152.3), the hello's `files` (152.4), and who reads the result.

import { createHash } from "node:crypto";
import {
  LK_CONTRACT,
  LK_FILE_BODY_OVERHEAD,
  LK_FILE_SLOTS,
  type LkFileAnswer,
  lkMetaOf,
} from "@lkup/lk-contract";
import { SYSTEM_ACTOR_ID, ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isFileUploadPath } from "./blobs.ts";
import {
  bytesSha256,
  isL5x,
  LK_FILE_GENERIC_TYPE,
  LK_FILE_ZIP_TYPE,
  lkFileBodyCap,
  lkFileType,
} from "./lk-device-files.ts";
import {
  fileDocumentId,
  fileLinkId,
  LK_FILE_DOCUMENT_DESCRIPTION,
  LK_FILE_DOCUMENTS,
  type LkDeviceSummary,
} from "./lk-devices.ts";
import { derivedUlid } from "./pm.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

/** The server clock starts at the real time: a phone in a test signs its ops with the real one (HLC drift). */
const T0 = Date.now();
const MB = 1024 * 1024;
/** The id a device keeps: a UUID v4 on LK On. A test value, not a real device. */
const DEVICE = "6f1c2d3e-5a4b-4c3d-8e9f-0a1b2c3d4e5f";
const OTHER_DEVICE = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

const servers: TestServer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

type Json = Record<string, unknown>;

interface World {
  s: TestServer;
  site: string;
  asset: string;
  admin: TestClient;
  techC: TestClient;
  operatorC: TestClient;
}

async function seedAsset(s: TestServer, siteId: string, name: string): Promise<string> {
  const now = s.runtime.now();
  const id = ulid(now);
  const res = await s.runtime.instanceOps([
    {
      entity: "asset",
      entity_id: id,
      kind: "create",
      payload: { site_id: siteId, name, created_at: now, updated_at: now },
    },
  ]);
  expect(res.rejected).toEqual([]);
  return id;
}

async function world(): Promise<World> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const site = mainSiteId(s);
  const t = await inviteFor(admin, "Tom Tech", "technician", site);
  const o = await inviteFor(admin, "Olga Operator", "operator", site);
  const techC = await pairClient(s, t.code, "phone", "tom");
  const operatorC = await pairClient(s, o.code, "phone", "olga");
  const asset = await seedAsset(s, site, "Press 4");
  s.clock.advance(1000);
  return { s, site, asset, admin, techC, operatorC };
}

interface Made {
  device: LkDeviceSummary;
  secret: string;
}

async function link(w: World, assetId = w.asset): Promise<Made> {
  const res = await w.admin.fetch("/api/admin/lk-devices", {
    method: "POST",
    body: JSON.stringify({ asset_id: assetId, name: "Press 4 panel" }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as Made;
}

async function hello(w: World, m: Made) {
  const res = await w.s.app.request("/api/lk/v1/hello", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${m.secret}` },
    body: JSON.stringify({
      contract: LK_CONTRACT,
      device_id: DEVICE,
      device_name: "Press 4 panel",
      software: "1.37.0",
      sent_at: w.s.clock.now(),
    }),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

async function bound(w: World): Promise<Made> {
  const m = await link(w);
  expect((await hello(w, m)).status).toBe(200);
  return m;
}

// ----- files ------------------------------------------------------------------------------------

const text = (s: string): Uint8Array => new TextEncoder().encode(s);

/** A program as Studio 5000 exports it. `extra` is put inside the content element. */
const l5x = (name = "RCF100", extra = ""): Uint8Array =>
  text(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
      `<RSLogix5000Content SchemaRevision="1.0" SoftwareRevision="33.01" TargetName="${name}" TargetType="Controller">\n` +
      `<Controller Use="Target" Name="${name}"/>${extra}\n</RSLogix5000Content>\n`,
  );

/** A zip: the local file header signature and some bytes. */
const zipBytes = (fill = 1): Uint8Array =>
  Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, fill, fill, fill, fill]);

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

interface Sent {
  status: number;
  body: Json;
  res: Response;
}

interface Upload {
  slot?: "program" | "hmi";
  fileName?: string;
  /** The type the client labels the part with: it is never read. */
  partType?: string;
  /** Replaces fields of `meta` (an `undefined` value removes the field). */
  meta?: Json;
  /** Headers added to the request. */
  headers?: Record<string, string>;
}

/** `POST /api/lk/v1/files`: the part `meta` and the part `file`, the meta describing the bytes honestly unless `over` says otherwise. */
async function upload(
  w: World,
  secret: string | null,
  bytes: Uint8Array,
  o: Upload = {},
): Promise<Sent> {
  const slot = o.slot ?? "program";
  const meta: Json = {
    contract: LK_CONTRACT,
    device_id: DEVICE,
    sent_at: w.s.clock.now(),
    slot,
    file_name: o.fileName ?? (slot === "program" ? "program.L5X" : "hmi.zip"),
    sha256: sha(bytes),
    size: bytes.byteLength,
    taken_at: Date.UTC(2026, 9, 20, 14, 5),
    ...o.meta,
  };
  for (const [key, value] of Object.entries(meta)) if (value === undefined) delete meta[key];
  const form = new FormData();
  form.append("meta", JSON.stringify(meta));
  form.append(
    "file",
    new Blob([bytes as BlobPart], { type: o.partType ?? "application/octet-stream" }),
    String(meta.file_name ?? "file"),
  );
  return post(w, secret, form, o.headers);
}

async function post(
  w: World,
  secret: string | null,
  body: BodyInit,
  headers: Record<string, string> = {},
): Promise<Sent> {
  const res = await w.s.app.request("/api/lk/v1/files", {
    method: "POST",
    headers: { ...(secret ? { Authorization: `Bearer ${secret}` } : {}), ...headers },
    body,
  });
  const raw = await res.text();
  return { status: res.status, body: raw ? (JSON.parse(raw) as Json) : {}, res };
}

const answerOf = (r: Sent): LkFileAnswer => r.body as unknown as LkFileAnswer;

// ----- what is stored ---------------------------------------------------------------------------

const store = (w: World) => w.s.runtime.authority.store;

function revisionsOf(w: World, documentId: string): Array<Json & { id: string }> {
  const out: Array<Json & { id: string }> = [];
  for (const state of store(w).scan("document_revision")) {
    if (state.cls === "row" && state.fields.document_id === documentId) {
      out.push({ ...(state.fields as Json), id: state.entity_id });
    }
  }
  return out.sort((a, b) => Number(a.at) - Number(b.at) || (a.id < b.id ? -1 : 1));
}

function documentsOf(w: World): string[] {
  const out: string[] = [];
  for (const state of store(w).scan("document")) {
    if (state.cls === "editable") out.push(state.entity_id);
  }
  return out;
}

const blobRows = (w: World, sha256?: string) =>
  w.s.runtime.db.all<{ sha256: string; size: number; mime: string; created_by: string }>(
    sha256 === undefined
      ? "SELECT sha256, size, mime, created_by FROM blobs"
      : "SELECT sha256, size, mime, created_by FROM blobs WHERE sha256 = $sha",
    sha256 === undefined ? {} : { sha: sha256 },
  );

const assetCreatedAt = (w: World): number =>
  Number((store(w).get("asset", w.asset) as { fields: Json }).fields.created_at);

const documentId = (w: World, slot: "program" | "hmi" = "program"): string =>
  fileDocumentId(w.asset, assetCreatedAt(w), slot);

async function setOrgSettings(w: World, settings: Record<string, unknown>) {
  const org = [...store(w).scan("org")][0];
  if (!org) throw new Error("no org");
  w.s.clock.advance(1000);
  return w.s.runtime.instanceOps([
    {
      entity: "org",
      entity_id: org.entity_id,
      kind: "update",
      payload: { settings, updated_at: w.s.runtime.now() },
    },
  ]);
}

// ----- the pure parts ---------------------------------------------------------------------------

describe("the bytes (contracts §152.1, §152.3)", () => {
  it("an L5X is an optional BOM, white space, <?xml, and <RSLogix5000Content within the first 4 KiB", () => {
    expect(isL5x(l5x())).toBe(true);
    expect(isL5x(Uint8Array.from([0xef, 0xbb, 0xbf, ...l5x()]))).toBe(true);
    expect(isL5x(Uint8Array.from([0x20, 0x0d, 0x0a, 0x09, ...l5x()]))).toBe(true);
    expect(isL5x(Uint8Array.from([0xef, 0xbb, 0xbf, 0x0a, ...l5x()]))).toBe(true);
    // the marker in the first 4 KiB, a long comment before it
    const padded = text(
      `<?xml version="1.0"?><!-- ${"x".repeat(3000)} --><RSLogix5000Content SchemaRevision="1.0"/>`,
    );
    expect(isL5x(padded)).toBe(true);
    // the marker past 4 KiB
    const late = text(
      `<?xml version="1.0"?><!-- ${"x".repeat(4100)} --><RSLogix5000Content SchemaRevision="1.0"/>`,
    );
    expect(isL5x(late)).toBe(false);
    // other bytes
    expect(isL5x(text("<?xml version='1.0'?><project/>"))).toBe(false);
    expect(isL5x(text("<RSLogix5000Content/>"))).toBe(false);
    expect(isL5x(text("plain text"))).toBe(false);
    expect(isL5x(text("x<?xml version='1.0'?><RSLogix5000Content/>"))).toBe(false);
    expect(isL5x(new Uint8Array(0))).toBe(false);
    expect(isL5x(zipBytes())).toBe(false);
    // bytes that are not UTF-8 cannot make it throw
    expect(isL5x(Uint8Array.from([0xff, 0xfe, 0x00, 0x80]))).toBe(false);
  });

  it("a program is stored as application/octet-stream whatever it is; an hmi file as a zip only by PK\\x03\\x04", () => {
    expect(lkFileType("program", l5x())).toBe(LK_FILE_GENERIC_TYPE);
    expect(lkFileType("program", zipBytes())).toBe(LK_FILE_GENERIC_TYPE);
    expect(lkFileType("hmi", zipBytes())).toBe(LK_FILE_ZIP_TYPE);
    expect(lkFileType("hmi", text("<project/>"))).toBe(LK_FILE_GENERIC_TYPE);
    expect(lkFileType("hmi", Uint8Array.from([0x50, 0x4b, 0x05, 0x06]))).toBe(LK_FILE_GENERIC_TYPE);
    expect(lkFileType("hmi", Uint8Array.from([0x50, 0x4b, 0x03]))).toBe(LK_FILE_GENERIC_TYPE);
    expect(lkFileType("hmi", new Uint8Array(0))).toBe(LK_FILE_GENERIC_TYPE);
    expect(bytesSha256(text("abc"))).toBe(sha(text("abc")));
  });

  it("the request is read up to the org's largest file plus 64 KiB; the files route may carry a whole file", () => {
    expect(lkFileBodyCap(25 * MB)).toBe(25 * MB + 64 * 1024);
    expect(LK_FILE_BODY_OVERHEAD).toBe(64 * 1024);
    expect(isFileUploadPath("POST", "/api/lk/v1/files")).toBe(true);
    expect(isFileUploadPath("GET", "/api/lk/v1/files")).toBe(false);
    expect(isFileUploadPath("POST", "/api/lk/v1/events")).toBe(false);
  });

  it("the ids come from the asset and its creation time", () => {
    const id = fileDocumentId("A1", 1000, "program");
    expect(id).toBe(derivedUlid(1000, "lk-doc|A1|program"));
    expect(fileDocumentId("A1", 1000, "hmi")).not.toBe(id);
    expect(fileDocumentId("A2", 1000, "program")).not.toBe(id);
    expect(fileLinkId("A1", 1000, "program")).toBe(derivedUlid(1000, "lk-doc-link|A1|program"));
    expect(fileLinkId("A1", 1000, "program")).not.toBe(id);
  });
});

// ----- the hello --------------------------------------------------------------------------------

describe("the hello answer lists the files (contracts §152.4)", () => {
  it("files is program and hmi", async () => {
    const w = await world();
    const m = await link(w);
    const h = await hello(w, m);
    expect(h.status).toBe(200);
    expect((h.body as { files: string[] }).files).toEqual(["program", "hmi"]);
    expect([...LK_FILE_SLOTS]).toEqual(["program", "hmi"]);
  });
});

// ----- the first file ---------------------------------------------------------------------------

describe("the first file of a slot (contracts §152.2)", () => {
  it("an L5X by its bytes becomes a general document of the asset, linked, with its first revision, stored as application/octet-stream", async () => {
    const w = await world();
    const m = await bound(w);
    // the site keeps its own clock: 14:05 UTC on 20 October is 09:05 in Chicago
    const site = store(w).get("site", w.site);
    expect(site?.cls).toBe("editable");
    w.s.clock.advance(1000);
    expect(
      (
        await w.s.runtime.instanceOps([
          {
            entity: "site",
            entity_id: w.site,
            kind: "update",
            payload: { timezone: "America/Chicago", updated_at: w.s.runtime.now() },
          },
        ])
      ).rejected,
    ).toEqual([]);

    const bytes = l5x();
    // the part's own type and the name's extension decide nothing
    const r = await upload(w, m.secret, bytes, {
      fileName: "Line 4\tPLC.xml",
      partType: "image/png",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const docId = documentId(w);
    const revisions = revisionsOf(w, docId);
    expect(revisions).toHaveLength(1);
    const rev = revisions[0] as Json & { id: string };
    expect(r.body).toEqual({ status: "accepted", document_id: docId, revision_id: rev.id });

    const doc = store(w).get("document", docId);
    expect(doc?.cls === "editable" ? doc.fields : null).toMatchObject({
      site_id: w.site,
      title: LK_FILE_DOCUMENTS.program.title,
      description: LK_FILE_DOCUMENT_DESCRIPTION,
      kind: "other",
      access_class: "general",
      current_revision_id: rev.id,
    });
    expect(LK_FILE_DOCUMENTS.program.title).toBe("PLC program (LineKeeper)");
    expect(LK_FILE_DOCUMENTS.hmi.title).toBe("HMI project (LineKeeper)");

    const linkId = fileLinkId(w.asset, assetCreatedAt(w), "program");
    const docLink = store(w).get("document_link", linkId);
    expect(docLink?.cls === "editable" ? docLink.fields : null).toMatchObject({
      site_id: w.site,
      document_id: docId,
      entity: "asset",
      entity_id: w.asset,
      pinned: false,
    });
    expect(docLink?.cls === "editable" ? docLink.fields.deleted_at : "?").toBeFalsy();

    expect(rev).toMatchObject({
      document_id: docId,
      blob_sha: sha(bytes),
      file_name: "Line 4 PLC.xml",
      mime: "application/octet-stream",
      size: bytes.byteLength,
      label: "2026-10-20 09:05",
      note: "From LineKeeper device Press 4 panel",
      by: SYSTEM_ACTOR_ID,
    });

    // the blob: the system actor's, one row, the type of the bytes
    expect(blobRows(w)).toEqual([
      {
        sha256: sha(bytes),
        size: bytes.byteLength,
        mime: "application/octet-stream",
        created_by: SYSTEM_ACTOR_ID,
      },
    ]);
    expect(w.s.runtime.blobs.has(sha(bytes))).toBe(true);

    // every op of the batch: the system actor's, with _lk
    const ops = w.s.runtime.authority.log.filter((e) =>
      [docId, linkId, rev.id].includes(e.op.entity_id),
    );
    expect(ops.map((e) => `${e.op.entity}:${e.op.kind}`)).toEqual([
      "document:create",
      "document_link:create",
      "document_revision:append",
      "document:update",
    ]);
    for (const e of ops) {
      expect(e.op.actor_id).toBe(SYSTEM_ACTOR_ID);
      expect(lkMetaOf(e.op.payload)).toEqual({ link: m.device.id });
    }

    // files are not events: no receipt
    expect(
      w.s.runtime.db.get("SELECT COUNT(*) AS n FROM lk_device_event WHERE link_id = $id", {
        id: m.device.id,
      }),
    ).toEqual({ n: 0 });
  });

  it("the hmi file is its own document: a zip by its bytes is application/zip, anything else octet-stream", async () => {
    const w = await world();
    const m = await bound(w);
    const zip = zipBytes(3);
    const one = await upload(w, m.secret, zip, { slot: "hmi", fileName: "hmi_p1.zip" });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    const hmiId = documentId(w, "hmi");
    expect(answerOf(one)).toMatchObject({ status: "accepted", document_id: hmiId });
    expect(store(w).get("document", hmiId)).toMatchObject({
      fields: { title: "HMI project (LineKeeper)", kind: "other", access_class: "general" },
    });
    expect(revisionsOf(w, hmiId)[0]).toMatchObject({
      file_name: "hmi_p1.zip",
      mime: "application/zip",
      blob_sha: sha(zip),
    });

    // an HMI export that is markup: no zip header, no L5X check, stored as octet-stream
    const xml = text("<project><screen name='main'/></project>");
    const two = await upload(w, m.secret, xml, {
      slot: "hmi",
      fileName: "hmi.xml",
      partType: "text/xml",
    });
    expect(two.status, JSON.stringify(two.body)).toBe(200);
    expect(answerOf(two).document_id).toBe(hmiId);
    expect(revisionsOf(w, hmiId).map((r) => r.mime)).toEqual([
      "application/zip",
      "application/octet-stream",
    ]);
    // the program's document is not made by the hmi
    expect(documentsOf(w)).toEqual([hmiId]);
    expect(store(w).get("document", documentId(w, "program"))).toBeUndefined();
  });

  it("an L5X with an XHTML script element is stored and served as application/octet-stream, never inline markup", async () => {
    const w = await world();
    const m = await bound(w);
    const bytes = l5x(
      "XSS",
      `<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(document.domain)</script></html>`,
    );
    const r = await upload(w, m.secret, bytes, {
      fileName: "program.xhtml",
      partType: "application/xhtml+xml",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(blobRows(w, sha(bytes))[0]?.mime).toBe("application/octet-stream");
    await w.techC.sync();
    const served = await w.techC.fetch(`/blobs/${sha(bytes)}`);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("application/octet-stream");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.headers.get("content-disposition")).toBeNull();
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(bytes);
  });

  it("a technician and an operator of the site pull the document and fetch the blob; a person of another site cannot", async () => {
    const w = await world();
    // a second site and a technician who works there only
    w.s.clock.advance(1000);
    const org = [...store(w).scan("org")][0];
    const now = w.s.clock.now();
    const siteB = ulid(now);
    expect(
      (
        await w.s.runtime.instanceOps([
          {
            entity: "site",
            entity_id: siteB,
            kind: "create",
            payload: {
              org_id: org?.entity_id,
              name: "Warehouse",
              timezone: "America/Chicago",
              locale: "en-US",
              currency: "USD",
              created_at: now,
              updated_at: now,
            },
          },
        ])
      ).rejected,
    ).toEqual([]);
    const away = await inviteFor(w.admin, "Ann Away", "technician", siteB);
    const awayC = await pairClient(w.s, away.code, "phone", "ann");

    const m = await bound(w);
    const bytes = l5x();
    expect((await upload(w, m.secret, bytes)).status).toBe(200);
    const docId = documentId(w);
    const rev = revisionsOf(w, docId)[0] as Json & { id: string };

    for (const reader of [w.techC, w.operatorC]) {
      await reader.sync();
      expect(reader.node.get("document", docId)?.fields, reader.role).toMatchObject({
        title: "PLC program (LineKeeper)",
        current_revision_id: rev.id,
      });
      expect(reader.node.get("document_revision", rev.id)?.fields, reader.role).toMatchObject({
        blob_sha: sha(bytes),
        mime: "application/octet-stream",
      });
      const file = await reader.fetch(`/blobs/${sha(bytes)}`);
      expect(file.status, reader.role).toBe(200);
      expect(new Uint8Array(await file.arrayBuffer()), reader.role).toEqual(bytes);
    }

    await awayC.sync();
    expect(awayC.node.get("document", docId)).toBeUndefined();
    expect(awayC.node.get("document_revision", rev.id)).toBeUndefined();
    expect((await awayC.fetch(`/blobs/${sha(bytes)}`)).status).toBe(404);
  });
});

// ----- revisions --------------------------------------------------------------------------------

describe("a new revision only when the file changes (contracts §152.2)", () => {
  it("the same sha256 is unchanged and writes nothing; another is a second revision of the same document", async () => {
    const w = await world();
    const m = await bound(w);
    const first = l5x("PL1");
    const a = await upload(w, m.secret, first);
    expect(a.status).toBe(200);
    const docId = documentId(w);
    const firstRev = (revisionsOf(w, docId)[0] as Json & { id: string }).id;
    const logged = w.s.runtime.authority.log.length;

    // the same file again, later, under another name: nothing is written, the bytes not stored again
    w.s.clock.advance(5000);
    const again = await upload(w, m.secret, first, { fileName: "program_copy.L5X" });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ status: "unchanged", document_id: docId, revision_id: firstRev });
    expect(w.s.runtime.authority.log.length).toBe(logged);
    expect(revisionsOf(w, docId)).toHaveLength(1);
    expect(blobRows(w)).toHaveLength(1);

    // a changed program
    w.s.clock.advance(5000);
    const second = l5x("PL1", "<!-- changed -->");
    const b = await upload(w, m.secret, second, {
      meta: { taken_at: Date.UTC(2026, 9, 21, 8, 30) },
    });
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    const revisions = revisionsOf(w, docId);
    expect(revisions).toHaveLength(2);
    const newest = revisions[1] as Json & { id: string };
    expect(b.body).toEqual({ status: "accepted", document_id: docId, revision_id: newest.id });
    expect(newest).toMatchObject({ blob_sha: sha(second), mime: "application/octet-stream" });
    expect(String(newest.label)).toMatch(/^2026-10-21 \d\d:\d\d$/);
    expect(documentsOf(w)).toEqual([docId]);
    expect(store(w).get("document", docId)).toMatchObject({
      fields: { current_revision_id: newest.id },
    });
    expect(blobRows(w)).toHaveLength(2);
    // a revision op is the system actor's, with _lk, and carries no link or create
    const ops = w.s.runtime.authority.log.slice(logged);
    expect(ops.map((e) => `${e.op.entity}:${e.op.kind}`)).toEqual([
      "document_revision:append",
      "document:update",
    ]);
    for (const e of ops) {
      expect(e.op.actor_id).toBe(SYSTEM_ACTOR_ID);
      expect(lkMetaOf(e.op.payload)).toEqual({ link: m.device.id });
    }

    // the first file again: it is not the current one, so it is a third revision
    w.s.clock.advance(5000);
    const back = await upload(w, m.secret, first);
    expect(answerOf(back).status).toBe("accepted");
    expect(revisionsOf(w, docId)).toHaveLength(3);
    expect(blobRows(w)).toHaveLength(2);
  });

  it("an admin may make the document restricted; the next sha256 is appended there", async () => {
    const w = await world();
    const m = await bound(w);
    expect((await upload(w, m.secret, l5x("R1"))).status).toBe(200);
    const docId = documentId(w);
    w.s.clock.advance(1000);
    const moved = await w.admin.fetch(`/api/admin/documents/${docId}`, {
      method: "PATCH",
      body: JSON.stringify({ access_class: "restricted" }),
    });
    expect(moved.status).toBe(204);
    expect(store(w).get("document", docId)).toMatchObject({
      fields: { access_class: "restricted" },
    });

    w.s.clock.advance(1000);
    const next = l5x("R1", "<!-- v2 -->");
    const r = await upload(w, m.secret, next);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(answerOf(r).status).toBe("accepted");
    expect(answerOf(r).document_id).toBe(docId);
    expect(revisionsOf(w, docId)).toHaveLength(2);
    // the bridge changed nothing else about the document
    expect(store(w).get("document", docId)).toMatchObject({
      fields: { access_class: "restricted", current_revision_id: answerOf(r).revision_id },
    });
    expect(documentsOf(w)).toEqual([docId]);
  });

  it("a document removed in LK Up is not made again: ignored, document_gone, nothing stored", async () => {
    const w = await world();
    const m = await bound(w);
    expect((await upload(w, m.secret, l5x("G1"))).status).toBe(200);
    const docId = documentId(w);
    w.s.clock.advance(1000);
    const removed = await w.s.runtime.instanceOps([
      {
        entity: "document",
        entity_id: docId,
        kind: "delete",
        payload: { deleted_at: w.s.clock.now() },
      },
    ]);
    expect(removed.rejected).toEqual([]);
    const logged = w.s.runtime.authority.log.length;
    const blobs = blobRows(w).length;

    w.s.clock.advance(1000);
    const gone = await upload(w, m.secret, l5x("G1", "<!-- v2 -->"));
    expect(gone.status, JSON.stringify(gone.body)).toBe(200);
    expect(gone.body).toEqual({ status: "ignored", reason: "document_gone", document_id: docId });
    expect(w.s.runtime.authority.log.length).toBe(logged);
    expect(blobRows(w)).toHaveLength(blobs);
    expect(revisionsOf(w, docId)).toHaveLength(1);
    // the other slot is unaffected
    const hmi = await upload(w, m.secret, zipBytes(9), { slot: "hmi" });
    expect(answerOf(hmi).status).toBe("accepted");
  });

  it("two uploads of one link at once make one revision", async () => {
    const w = await world();
    const m = await bound(w);
    const bytes = l5x("C1");
    const [a, b] = await Promise.all([upload(w, m.secret, bytes), upload(w, m.secret, bytes)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([answerOf(a).status, answerOf(b).status].sort()).toEqual(["accepted", "unchanged"]);
    expect(revisionsOf(w, documentId(w))).toHaveLength(1);
    expect(blobRows(w)).toHaveLength(1);
    expect(documentsOf(w)).toHaveLength(1);
    // two different files at once: in order, both kept
    const [c, d] = await Promise.all([
      upload(w, m.secret, l5x("C1", "<!-- 1 -->")),
      upload(w, m.secret, l5x("C1", "<!-- 2 -->")),
    ]);
    expect([answerOf(c).status, answerOf(d).status]).toEqual(["accepted", "accepted"]);
    expect(revisionsOf(w, documentId(w))).toHaveLength(3);
  });
});

// ----- refusals ---------------------------------------------------------------------------------

describe("what is refused (contracts §152.1)", () => {
  it("a program that is not an L5X is 400 not_l5x and nothing is stored", async () => {
    const w = await world();
    const m = await bound(w);
    const logged = w.s.runtime.authority.log.length;
    for (const bytes of [
      text("just text"),
      text("<?xml version='1.0'?><project/>"),
      Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]),
      zipBytes(),
    ]) {
      const r = await upload(w, m.secret, bytes);
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      expect(r.body).toEqual({ error: "not_l5x" });
    }
    expect(w.s.runtime.authority.log.length).toBe(logged);
    expect(blobRows(w)).toEqual([]);
    expect(documentsOf(w)).toEqual([]);
  });

  it("a size or a sha256 that is not the bytes' is 400 file_mismatch", async () => {
    const w = await world();
    const m = await bound(w);
    const bytes = l5x();
    for (const meta of [
      { size: bytes.byteLength + 1 },
      { size: bytes.byteLength - 1 },
      { sha256: sha(text("other")) },
      { sha256: "0".repeat(64), size: 1 },
    ]) {
      const r = await upload(w, m.secret, bytes, { meta });
      expect(r.status, JSON.stringify(meta)).toBe(400);
      expect(r.body).toEqual({ error: "file_mismatch" });
    }
    expect(blobRows(w)).toEqual([]);
    expect(documentsOf(w)).toEqual([]);
  });

  it("a file over the org's largest file is 413 too_large with max_bytes, stores nothing, and passes once the limit is raised", async () => {
    const w = await world();
    const m = await bound(w);
    expect((await setOrgSettings(w, { max_file_mb: 1 })).rejected).toEqual([]);
    expect(w.s.runtime.maxFileBytes()).toBe(MB);
    const big = zipBytes(1);
    const over = new Uint8Array(MB + 1);
    over.set(big);
    const r = await upload(w, m.secret, over, { slot: "hmi" });
    expect(r.status).toBe(413);
    expect(r.body).toEqual({ error: "too_large", max_bytes: MB });
    expect(blobRows(w)).toEqual([]);
    expect(documentsOf(w)).toEqual([]);

    // a body declared past the cap is refused before it is read
    const declared = await post(w, m.secret, new FormData(), {
      "content-length": String(MB + LK_FILE_BODY_OVERHEAD + 1),
    });
    expect(declared.status).toBe(413);
    expect(declared.body).toEqual({ error: "too_large", max_bytes: MB });

    // exactly the limit is kept
    const exact = new Uint8Array(MB);
    exact.set(big);
    const ok = await upload(w, m.secret, exact, { slot: "hmi" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(answerOf(ok).status).toBe("accepted");

    // a larger limit lets the larger file in
    expect((await setOrgSettings(w, { max_file_mb: 2 })).rejected).toEqual([]);
    const again = await upload(w, m.secret, over, { slot: "hmi" });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(answerOf(again).status).toBe("accepted");
    expect(revisionsOf(w, documentId(w, "hmi"))).toHaveLength(2);
  });

  it("the first request must be a hello: hello_first, device_mismatch and clock_skew store nothing", async () => {
    const w = await world();
    const m = await link(w);
    const bytes = l5x();
    const first = await upload(w, m.secret, bytes);
    expect(first.status).toBe(409);
    expect(first.body).toEqual({ error: "hello_first" });

    expect((await hello(w, m)).status).toBe(200);
    const other = await upload(w, m.secret, bytes, { meta: { device_id: OTHER_DEVICE } });
    expect(other.status).toBe(409);
    expect(other.body).toEqual({ error: "device_mismatch" });

    const skewed = await upload(w, m.secret, bytes, {
      meta: { sent_at: w.s.clock.now() - 301_000 },
    });
    expect(skewed.status).toBe(409);
    expect(skewed.body).toEqual({
      error: "clock_skew",
      server_time: w.s.clock.now(),
      skew_ms: 301_000,
    });
    // five minutes exactly is still fine
    const edge = await upload(w, m.secret, bytes, { meta: { sent_at: w.s.clock.now() - 300_000 } });
    expect(edge.status).toBe(200);
    expect(blobRows(w)).toHaveLength(1);
  });

  it("nothing is stored before the device is known: a bad file under hello_first is hello_first, not file_mismatch", async () => {
    const w = await world();
    const m = await link(w);
    const r = await upload(w, m.secret, text("nope"), { meta: { size: 1 } });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: "hello_first" });
    expect(blobRows(w)).toEqual([]);
  });

  it("a missing, unknown or revoked key is 401; a link whose asset is gone is 410", async () => {
    const w = await world();
    const m = await bound(w);
    const bytes = l5x();
    expect((await upload(w, null, bytes)).status).toBe(401);
    expect((await upload(w, `lkdev_${"A".repeat(43)}`, bytes)).status).toBe(401);
    expect((await upload(w, "not a key", bytes)).status).toBe(401);

    // the asset goes
    w.s.clock.advance(1000);
    expect(
      (
        await w.s.runtime.instanceOps([
          {
            entity: "asset",
            entity_id: w.asset,
            kind: "delete",
            payload: { deleted_at: w.s.clock.now() },
          },
        ])
      ).rejected,
    ).toEqual([]);
    const gone = await upload(w, m.secret, bytes);
    expect(gone.status).toBe(410);
    expect(gone.body).toEqual({ error: "asset_gone" });

    const w2 = await world();
    const m2 = await bound(w2);
    const revoked = await w2.admin.fetch(`/api/admin/lk-devices/${m2.device.id}`, {
      method: "DELETE",
    });
    expect(revoked.status).toBe(204);
    const r = await upload(w2, m2.secret, bytes);
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ error: "unauthorized" });
    expect(blobRows(w2)).toEqual([]);
    expect(documentsOf(w2)).toEqual([]);
  });

  it("a request that is not the two parts is 400 bad_request; another contract is contract_unsupported", async () => {
    const w = await world();
    const m = await bound(w);
    const bytes = l5x();
    const file = () => new Blob([bytes as BlobPart]);
    const refused = async (sent: Sent, message?: RegExp) => {
      expect(sent.status, JSON.stringify(sent.body)).toBe(400);
      expect(sent.body.error).toBe("bad_request");
      if (message) expect(String(sent.body.message)).toMatch(message);
    };

    // JSON instead of multipart
    await refused(
      await post(w, m.secret, JSON.stringify({}), { "content-type": "application/json" }),
      /multipart/,
    );
    // no multipart boundary the body honours
    await refused(
      await post(w, m.secret, "garbage", { "content-type": "multipart/form-data; boundary=zzz" }),
    );
    // a missing meta, a missing file, a file part without a file name, two metas
    const noMeta = new FormData();
    noMeta.append("file", file(), "program.L5X");
    await refused(await post(w, m.secret, noMeta), /meta/);
    const noFile = new FormData();
    noFile.append("meta", "{}");
    await refused(await post(w, m.secret, noFile), /file/);
    const textFile = new FormData();
    textFile.append("meta", "{}");
    textFile.append("file", "just text");
    await refused(await post(w, m.secret, textFile), /file/);
    const twoMetas = new FormData();
    twoMetas.append("meta", "{}");
    twoMetas.append("meta", "{}");
    twoMetas.append("file", file(), "program.L5X");
    await refused(await post(w, m.secret, twoMetas), /meta/);
    // a meta that is not a JSON object
    for (const body of ["not json", "[]", "null", "12"]) {
      const form = new FormData();
      form.append("meta", body);
      form.append("file", file(), "program.L5X");
      await refused(await post(w, m.secret, form), /meta/);
    }
    // a meta part that carries a file name is read as the same text
    const metaFile = new FormData();
    metaFile.append(
      "meta",
      new Blob([JSON.stringify({ contract: LK_CONTRACT })], { type: "application/json" }),
      "meta.json",
    );
    metaFile.append("file", file(), "program.L5X");
    await refused(await post(w, m.secret, metaFile), /device_id/);

    // the fields of meta
    for (const meta of [
      { slot: "drive" },
      { slot: undefined },
      { slot: "PROGRAM" },
      { file_name: "" },
      { file_name: "a/b.L5X" },
      { file_name: "a\\b.L5X" },
      { file_name: "x".repeat(201) },
      { file_name: " \t\n" },
      { sha256: sha(bytes).toUpperCase() },
      { sha256: "abc" },
      { size: 0 },
      { size: 1.5 },
      { size: "12" },
      { taken_at: -1 },
      { taken_at: undefined },
      { sent_at: undefined },
      { device_id: "short" },
      { device_id: undefined },
    ]) {
      await refused(await upload(w, m.secret, bytes, { meta }));
    }

    const wrong = await upload(w, m.secret, bytes, { meta: { contract: "lk-contract/2" } });
    expect(wrong.status).toBe(400);
    expect(wrong.body).toEqual({ error: "contract_unsupported" });
    expect((await upload(w, m.secret, bytes, { meta: { contract: undefined } })).status).toBe(400);

    expect(blobRows(w)).toEqual([]);
    expect(documentsOf(w)).toEqual([]);
    // the same request, made right
    expect((await upload(w, m.secret, bytes)).status).toBe(200);
    // a name of 200 characters is the longest, extras in meta are ignored
    const long = await upload(w, m.secret, l5x("N2"), {
      fileName: `${"n".repeat(196)}.L5X`,
      meta: { extra: "ignored" },
    });
    expect(long.status, JSON.stringify(long.body)).toBe(200);
  });
});
