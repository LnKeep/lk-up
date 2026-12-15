// Contracts §161.3: a voice note's type comes from its bytes. `POST /blobs/:sha/complete` with a
// declared `audio/*` stores the sniffed container (MP4, WebM, Ogg) and refuses anything else with
// `400 not_audio`, chunks dropped; other declared types are left alone (§130 "Not here"); the org's
// file limit still wins; the note is read by whoever reads the record and written by whoever may add a
// photo to it (§161.1).

import { existsSync } from "node:fs";
import { MAX_FILE_BYTES_CAP } from "@lkup/schema";
import { sha256Hex, ulid } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { getBlobRow } from "./blobs.ts";
import {
  createTestServer,
  FIRST_INVITE,
  ftyp,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
  woPayload,
} from "./testkit.ts";

const MB = 1024 * 1024;
const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});
async function server(): Promise<TestServer> {
  const s = await createTestServer();
  servers.push(s);
  return s;
}

/** Chrome's `audio/webm` header (EBML with DocType webm, then a Segment) followed by `length` filler bytes. */
function webm(length: number, salt = 1): Uint8Array {
  const head = [
    0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01, 0x42, 0xf2, 0x81,
    0x04, 0x42, 0xf3, 0x81, 0x08, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d, 0x42, 0x87, 0x81, 0x04,
    0x42, 0x85, 0x81, 0x02, 0x18, 0x53, 0x80, 0x67,
  ];
  const out = new Uint8Array(Math.max(length, head.length));
  for (let i = head.length; i < out.length; i += 4096) out[i] = (i / 4096 + salt) % 251;
  out.set(head);
  out[head.length] = salt % 256;
  return out;
}

/** A fragmented-MP4-looking recording: an `ftyp` box and filler. */
function mp4(length: number, salt = 1): Uint8Array {
  const out = new Uint8Array(Math.max(length, 64));
  out.set(ftyp("mp42", "isom", "iso5"));
  out[40] = salt % 256;
  return out;
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

async function put(client: TestClient, data: Uint8Array, chunk = 512): Promise<string> {
  const sha = await sha256Hex(data);
  let index = 0;
  for (let offset = 0; offset < data.byteLength; offset += chunk) {
    const res = await client.fetch(`/blobs/${sha}/chunks/${index}`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: data.slice(offset, offset + chunk),
    });
    expect(res.status).toBe(200);
    index += 1;
  }
  return sha;
}

async function complete(client: TestClient, sha: string, size: number, mime: string) {
  return client.fetch(`/blobs/${sha}/complete`, {
    method: "POST",
    body: JSON.stringify({ size, mime }),
  });
}

describe("POST /blobs/:sha/complete for a voice note (contracts §161.3)", () => {
  it("stores the sniffed container, not the declared one", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const cases: Array<[string, Uint8Array, string]> = [
      ["audio/webm;codecs=opus", webm(2000, 1), "audio/webm"],
      ["audio/mp4", mp4(2000, 2), "audio/mp4"],
      ["audio/mpeg", mp4(2000, 3), "audio/mp4"], // declared MP3, the bytes are MP4
      ["AUDIO/MP4; codecs=mp4a.40.2", webm(2000, 4), "audio/webm"], // declared MP4, the bytes are WebM
    ];
    for (const [declared, data, stored] of cases) {
      const sha = await put(admin, data);
      const res = await complete(admin, sha, data.byteLength, declared);
      expect(res.status, declared).toBe(200);
      expect(await res.json(), declared).toEqual({
        sha256: sha,
        size: data.byteLength,
        mime: stored,
      });
      expect(getBlobRow(s.runtime.db, sha)?.mime, declared).toBe(stored);
      const served = await admin.fetch(`/blobs/${sha}`);
      expect(served.headers.get("content-type"), declared).toBe(stored);
      expect(served.headers.get("x-content-type-options")).toBe("nosniff");
      expect(served.headers.get("content-disposition")).toBeNull();
    }
  });

  it("refuses bytes that are not a recording: nothing stored, the chunks gone", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const refused: Array<[string, Uint8Array]> = [
      ["audio/mp4", text("<!doctype html><script>alert(document.cookie)</script>".repeat(20))],
      [
        "audio/mp4",
        text(
          "<?xml version='1.0'?><html xmlns='http://www.w3.org/1999/xhtml'><script>1</script></html>",
        ),
      ],
      ["audio/webm", Uint8Array.from([0x4d, 0x5a, 0x90, 0x00, ...new Array(200).fill(1)])], // a Windows program
      ["audio/mp4", Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, ...new Array(200).fill(2)])], // an ELF program
      ["audio/mpeg", text(`ID3${"x".repeat(300)}`)], // MP3 is not a container the recorders write
      ["audio/mp4", ftyp("heic", "mif1", "heic")], // an image in the same box format
      [
        "audio/ogg",
        Uint8Array.from([
          0x89,
          0x50,
          0x4e,
          0x47,
          0x0d,
          0x0a,
          0x1a,
          0x0a,
          ...new Array(100).fill(3),
        ]),
      ],
      ["audio/mp4", text("tiny")],
    ];
    for (const [declared, data] of refused) {
      const sha = await put(admin, data, 128);
      const res = await complete(admin, sha, data.byteLength, declared);
      expect(res.status, declared).toBe(400);
      expect(await res.json(), declared).toEqual({ error: "not_audio" });
      expect(existsSync(s.runtime.blobs.tmpDir(sha)), "chunks dropped").toBe(false);
      expect(s.runtime.blobs.has(sha), "not filed").toBe(false);
      expect(getBlobRow(s.runtime.db, sha), "no row").toBeUndefined();
      expect((await admin.fetch(`/blobs/${sha}`)).status).toBe(404);
    }
  });

  it("leaves every other declared type alone, whatever the bytes", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    for (const [declared, data] of [
      ["text/plain", webm(300, 5)],
      ["application/octet-stream", webm(300, 6)],
      ["video/webm", webm(300, 7)],
      ["application/pdf", text("%PDF-1.4 not audio")],
    ] as Array<[string, Uint8Array]>) {
      const sha = await put(admin, data);
      const res = await complete(admin, sha, data.byteLength, declared);
      expect(res.status, declared).toBe(200);
      expect(getBlobRow(s.runtime.db, sha)?.mime, declared).toBe(declared);
    }
  });

  it("completes a note again as it was (same bytes), and refuses the same bytes under a wrong label", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const data = webm(1000, 8);
    const sha = await put(admin, data);
    expect((await complete(admin, sha, data.byteLength, "audio/webm")).status).toBe(200);
    // a second upload of the same bytes (the phone's retry) is the same answer
    const again = await complete(admin, sha, data.byteLength, "audio/webm;codecs=opus");
    expect(again.status).toBe(200);
    expect(((await again.json()) as { mime: string }).mime).toBe("audio/webm");
    // an audio label over a filed non-audio blob is refused and the filed blob is not touched
    const html = text("<html><script>1</script></html>");
    const htmlSha = await put(admin, html);
    expect((await complete(admin, htmlSha, html.byteLength, "text/html")).status).toBe(200);
    const relabel = await complete(admin, htmlSha, html.byteLength, "audio/mp4");
    expect(relabel.status).toBe(400);
    expect(s.runtime.blobs.has(htmlSha)).toBe(true);
    expect(getBlobRow(s.runtime.db, htmlSha)?.mime).toBe("text/html");
  });

  it("still answers 413 with the organization's limit for a note over it", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const org = [...s.runtime.authority.store.scan("org")][0];
    if (!org) throw new Error("no org");
    s.clock.advance(1000);
    await s.runtime.instanceOps([
      {
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: { max_file_mb: 1 }, updated_at: s.runtime.now() },
      },
    ]);
    const big = webm(2 * MB, 9);
    const bigSha = await put(admin, big, 1 * MB);
    const refused = await complete(admin, bigSha, big.byteLength, "audio/webm");
    expect(refused.status).toBe(413);
    expect(await refused.json()).toEqual({ error: "too_large", max_mb: 1 });
    const small = webm(MB / 2, 10);
    const smallSha = await put(admin, small, 1 * MB);
    expect((await complete(admin, smallSha, small.byteLength, "audio/webm")).status).toBe(200);
    expect(MAX_FILE_BYTES_CAP).toBeGreaterThan(2 * MB);
  });
});

describe("a voice note on a record (contracts §161.1)", () => {
  it("is read by whoever reads the record, added by whoever may add a photo, and by no one else", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const main = mainSiteId(s);
    const org = (await (await admin.fetch("/api/admin/plant")).json()) as { org: { id: string } };
    s.clock.advance(1000);
    const now = s.clock.now();
    const siteB = ulid(now);
    const seeded = await s.runtime.instanceOps([
      {
        entity: "site",
        entity_id: siteB,
        kind: "create",
        payload: {
          org_id: org.org.id,
          name: "Warehouse",
          timezone: "America/Chicago",
          locale: "en-US",
          currency: "USD",
          created_at: now,
          updated_at: now,
        },
      },
    ]);
    expect(seeded.rejected).toEqual([]);
    const tech = await pairClient(s, (await inviteFor(admin, "Tom", "technician", main)).code);
    const viewer = await pairClient(s, (await inviteFor(admin, "Vic", "viewer", main)).code);
    const stranger = await pairClient(s, (await inviteFor(admin, "Otto", "operator", siteB)).code);

    await admin.sync();
    const wo = await admin.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: woPayload(main, s.clock.now()),
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);

    // the technician records, uploads and links
    await tech.sync();
    const note = webm(3000, 11);
    const sha = await put(tech, note);
    expect((await complete(tech, sha, note.byteLength, "audio/webm;codecs=opus")).status).toBe(200);
    const link = (client: TestClient, kind = "audio") =>
      client.node.localWrite({
        entity: "attachment_link",
        kind: "append",
        payload: {
          blob_sha: sha,
          entity: "work_order",
          entity_id: wo.entity_id,
          kind,
          by: client.person_id,
          at: s.clock.now(),
        },
      });
    // nothing names the blob yet: only the uploader reads it
    expect((await viewer.fetch(`/blobs/${sha}`)).status).toBe(404);
    await link(tech);
    expect((await tech.sync()).push?.rejected).toEqual([]);

    // a viewer of the site plays it; a person of another site does not
    const heard = await viewer.fetch(`/blobs/${sha}`);
    expect(heard.status).toBe(200);
    expect(heard.headers.get("content-type")).toBe("audio/webm");
    expect(heard.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await heard.arrayBuffer())).toEqual(note);
    expect((await stranger.fetch(`/blobs/${sha}`)).status).toBe(404);
    expect((await s.app.request(`/blobs/${sha}?token=${stranger.token}`)).status).toBe(404);
    await viewer.sync();
    expect(
      [...viewer.node.replica.scan("attachment_link")].some((r) => r.fields.kind === "audio"),
    ).toBe(true);
    await stranger.sync();
    expect([...stranger.node.replica.scan("attachment_link")]).toEqual([]);

    // a viewer adds none, as with a photo
    await viewer.sync();
    await link(viewer);
    const pushed = await viewer.sync();
    expect(pushed.push?.rejected.length).toBe(1);
    // a kind the schema does not know is refused whoever asks
    await link(tech, "video");
    expect((await tech.sync()).push?.rejected.length).toBe(1);
  });
});
