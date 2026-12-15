// Contracts §66: the work order PDF (`GET /api/work-orders/:id/pdf`), the batch zip
// (`POST /api/work-orders/pdf.zip`), the `/report` poster (`GET /api/report/poster.pdf`) and the
// logo any signed-in person reads. The PDF must parse (pdf-lib), carry the number and the title,
// flow a long checklist onto more pages with the page footer, pick Letter or A4 by the site's
// locale, embed the logo and a drawn signature, and print without a logo; the zip lists its files
// and `skipped.txt`; operators get 403, a work order of a site the person is not on is skipped.

import { createHash } from "node:crypto";
import { ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { strFromU8, unzipSync, unzlibSync } from "fflate";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef } from "pdf-lib";
import { afterEach, describe, expect, it } from "vitest";
import { insertBlobRow } from "./blobs.ts";
import { fitText, winAnsi } from "./pdf-layout.ts";
import { safeFileName } from "./pdf-routes.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import type { InstanceWrite } from "./runtime.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

/** 2026-09-27 10:00 in Los Angeles (PDT, UTC-7). */
const T0 = Date.UTC(2026, 8, 27, 17, 0, 0);
/** A 1 × 1 PNG: enough for pdf-lib to embed. */
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

/** A 4 × 3 RGB PNG. */
const PNG_RGB = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAJUlEQVR4nAXBgQAAAAzDsIKdZCQDG0SxngAeFocQLzYuwrzZufknShHRnqk5ugAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);
/** A 400 × 300 RGB JPEG: a thumbnail of it is 60 × 45 mm. */
const JPEG = Uint8Array.from(
  atob(
    "/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAK" +
      "ACAAQAAAABAAABkKADAAQAAAABAAABLAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDU" +
      "HYzZjwCyBOmACZjs+EJ+/8AAEQgBLAGQAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EAL" +
      "UQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2" +
      "Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ub" +
      "rCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkK" +
      "C//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJi" +
      "coKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKz" +
      "tLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAGxsbGxsbLxsbL0IvLy9CWUJCQkJZcF" +
      "lZWVlZcIhwcHBwcHCIiIiIiIiIiKOjo6Ojo76+vr6+1dXV1dXV1dXV1f/bAEMBISMjNjI2XTIyXd+XfJff39/f39/f39/f" +
      "39/f39/f39/f39/f39/f39/f39/f39/f39/f39/f39/f39/f39/f3//dAAQAGf/aAAwDAQACEQMRAD8A56iiiu4kKKKKAC" +
      "iiigAoopaAEopaKAEpaKKBhRRRQAUUUUAFFFLQAlFLRQMSloooAKKKKQBRRRQAUUUUDCiiloASilooASloooAKKKKBhRRR" +
      "QAUUUUAFFFLQAlFLRQMSloooAKKKKACiiikB/9DnqKWiu4gSloooAKKKKBhRRRQAUUUUAFFLRQAlLRRQMKKKKQBRRRQAUU" +
      "UUAFFFFAwopaKAEpaKKACiiigAooooGFFFFABRRS0AJRS0UAJS0UUDCiiigAooopAFFFFABRRS0AJRS0UDEpaKKAP/0efo" +
      "ooruICilooASilooAKKKKACiiikMKKKKACiiigAopaKAEopaKBhRRRQAUUUUAFFFFABRRS0DEopaKAEpaKKACiiigAooop" +
      "DCiiigAoopaAEopaKAEpaKKBhRRRQAUUUUAFFFFABRRS0DP//SwKKKK7TMKKKKBhRRRQAUUtFACUUtFABRRRQMKKKKACii" +
      "igAoopaAEopaKAEpaKKBhRRRQAUUUUgCiiigAoopaBiUUtFACUtFFABRRRQAUUUUDCiiigAoopaAEopaKAEpaKKBhRRRQA" +
      "UUUUgP/9PAopaK7TMKKKKACiiigAooooGFFFLQAlFLRQAlLRRQAUUUUDCiiikAUUUUAFFFLQAlFLRQMSloooAKKKKACiii" +
      "gAooooGFFFLQAlFLRQAlLRRQAUUUUDCiiikAUUUUAFFFLQAlFLRQMSloooA//9TBooortMwopaKAEpaKKACiiigAooopAF" +
      "FFFAwooooAKKWigBKWiigAooooGFFFFABRRRQAUUUtACUUtFAxKWiigAooooAKKKKQBRRRQMKKKWgBKKWigBKWiigAoooo" +
      "GFFFFABRRS0AJRS0UAf/1cKiiiuwyCiiigAooooGFFLRQAlFLRQAUUUUAFFFFAwooooAKKKWgBKKWigBKWiigYUUUUAFFF" +
      "FABRRRSAKKKWgBKKWigYlLRRQAUUUUAFFFFABRRS0DEopaKAEpaKKACiiigAooooGFFFFAH//WwqKWiuwyCiiigAooooAK" +
      "KKKACiiloGJRS0UAJS0UUAFFFFABRRRQMKKKKQBRRS0AJRS0UAJS0UUDCiiigAooooAKKKWgBKKWigYlLRRQAUUUUAFFFF" +
      "ABRRRQMKKKWkAlFLRQAlLRRQAUUUUDP//Xw6KKWuwxEopaKBiUtFFABRRRQAUUUUAFFFFIYUUUtACUUtFACUtFFABRRRQA" +
      "UUUUDCiiloASilooASloooAKKKKBhRRRQAUUUUAFFFLSASilooGJS0UUAFFFFABRRRQAUUUUDCiiloASilooA//QxKKKK7" +
      "DEKKKKQBRRRQAUUtFAxKWiigAooooAKKKKACiiigYUUtFACUUtFABRRRQAUUUUDCiiigAoopaQCUUtFACUtFFAwooooAKK" +
      "KKACiiigAoopaAEopaKBiUtFFABRRRQAUUUUAFFFFAz/0cSilorrMAooooGFFFFABRRRQAUUtFACUUtFAwooooAKKKKACi" +
      "iigAoopaQxKKWigBKWiigAooooAKKKKBhRRRQAUUUtACUUtFACUtFFAwooooAKKKKACiiigAoopaQxKKWigAooooAKKKKA" +
      "P//SxaKWiuswEopaKACiiigYUUUUAFFFFABRRS0gEopaKBiUtFFABRRRQAUUUUAFFFFABRRS0DEopaKAEpaKKACiiigAoo" +
      "ooGFFFFABRRS0AJRS0UgEpaKKBhRRRQAUUUUAFFFFABRRS0DEopaKAP//TxqKKK6zAKKKWkAlFLRQAlLRRQAUUUUDCiiig" +
      "AooooAKKKWgBKKWigYlLRRQAUUUUAFFFFABRRRQMKKKWgBKKWikAlLRRQAUUUUDCiiigAooooAKKKWgBKKWigYlLRRQAUU" +
      "UUAFFFFABRRRQB/9THooorqOcKKKKBhRRRQAUUUUAFFLRQAlFLRQAUUUUDCiiigAooooAKKKWgBKKWikMSloooAKKKKACi" +
      "iigAooooGFFFLQAlFLRQAlLRRQAUUUUDCiiigAooooAKKWigBKKWikMKKKKACiiigD//1ceilorqOcSilooAKKKKACiiig" +
      "YUUUUAFFFLQAlFLRSASloooGFFFFABRRRQAUUUUAFFFLQMSilooASloooAKKKKACiiigAooooGFFFLQAlFLRSAKKKKACii" +
      "igYUUUUAFFFLQAlFLRQAlLRRQM//1siiiiuo5goopaBiUUtFIBKWiigAooooAKKKKBhRRRQAUUUtACUUtFACUtFFAwoooo" +
      "AKKKKACiiigAoopaBiUUtFIBKWiigAooooAKKKKBhRRS0AJRS0UAJS0UUAFFFFAwooooAKKKKACiiloA//18miiiuk5goo" +
      "ooAKKKKBhRRS0AJRS0UAJS0UUAFFFFAwooooAKKKKACiiloASilopAJS0UUDCiiigAooooAKKKWgBKKWigYlLRRQAUUUUA" +
      "FFFFABRRRQMKKKWgBKKWigBKWiikAUUUUDCiiigD//0MmilorpOYSilooAKKKKACiiigAooooGFFFLQAlFLRSASloooAKK" +
      "KKBhRRRQAUUUtACUUtFACUtFFAwooooAKKKKACiiigAoopaBiUUtFACUtFFIAooooAKKKKACiiigYUUtFACUUtFABRRRQB" +
      "//0cqiiiuk5QooooGFFFLSASloooAKKKKACiiigAooooGFFFLQAlLRRQAUUUUAFFFFAwooooAKKKWgBKKWigBKWiigYUUU" +
      "UgCiiigAooooAKKKKBhRRS0AJS0UUAFFFFABRRRQMKKKKACiiloA/9k=",
  ),
  (c) => c.charCodeAt(0),
);

/**
 * `JPEG` grown to `size` bytes (up to three more) with comment segments right after its start
 * marker — still a valid JPEG; `seed` makes each one a different file.
 */
function bigJpeg(size: number, seed: number): Uint8Array {
  const out = new Uint8Array(size + 8);
  out.set(JPEG.subarray(0, 2));
  let at = 2;
  let room = size - JPEG.byteLength;
  while (room > 0) {
    const length = Math.min(65535, Math.max(room - 2, 2));
    out[at] = 0xff;
    out[at + 1] = 0xfe;
    out[at + 2] = length >> 8;
    out[at + 3] = length & 0xff;
    out.fill(seed & 0xff, at + 4, at + 2 + length);
    at += 2 + length;
    room -= 2 + length;
  }
  out.set(JPEG.subarray(2), at);
  return out.subarray(0, at + JPEG.byteLength - 2);
}

const MB = 1024 * 1024;

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

async function seed(s: TestServer, writes: InstanceWrite[]): Promise<void> {
  const res = await s.runtime.instanceOps(writes);
  expect(res.rejected).toEqual([]);
  s.clock.advance(1000);
}

function create(entity: string, payload: Record<string, unknown>, at: number): InstanceWrite {
  return {
    entity,
    entity_id: ulid(at),
    kind: "create",
    payload: { created_at: at, updated_at: at, ...payload },
  };
}

function append(entity: string, payload: Record<string, unknown>, at: number): InstanceWrite {
  return {
    entity,
    entity_id: ulid(at),
    kind: "append",
    payload: { by: SYSTEM_ACTOR_ID, at, ...payload },
  };
}

/** Files `bytes` as a blob of the system actor, as the report endpoint does with its photos. */
async function storeBlob(s: TestServer, bytes: Uint8Array, mime: string): Promise<string> {
  const sha = createHash("sha256").update(bytes).digest("hex");
  s.runtime.blobs.writeChunk(sha, 0, bytes);
  const filed = await s.runtime.blobs.complete(sha, bytes.byteLength);
  expect(filed.ok).toBe(true);
  insertBlobRow(s.runtime.db, {
    sha256: sha,
    size: bytes.byteLength,
    mime,
    created_at: s.clock.now(),
    created_by: SYSTEM_ACTOR_ID,
  });
  return sha;
}

function streamText(stream: PDFRawStream): string {
  const filter = stream.dict.get(PDFName.of("Filter"));
  const data = filter === PDFName.of("FlateDecode") ? unzlibSync(stream.contents) : stream.contents;
  return new TextDecoder("latin1").decode(data);
}

/** The glyph → text map of a font's `ToUnicode` CMap (pdf-lib writes `bfchar` pairs). */
function toUnicode(cmap: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of cmap.matchAll(/<([0-9A-Fa-f]{4})> <([0-9A-Fa-f]+)>/g)) {
    const hex = m[2] ?? "";
    const units: number[] = [];
    for (let i = 0; i < hex.length; i += 4) units.push(Number.parseInt(hex.slice(i, i + 4), 16));
    out.set((m[1] ?? "").toUpperCase(), String.fromCharCode(...units));
  }
  return out;
}

interface DrawnPage {
  /** Every line of text, in drawing order. */
  text: string[];
  /** Every image drawn: its lower left corner and size, in points. */
  images: Array<{ x: number; y: number; width: number; height: number }>;
}

/**
 * What each page draws: the text of `Tj` (WinAnsi bytes for Helvetica, glyph ids through the
 * font's `ToUnicode` for an embedded font) and where the images go.
 */
async function pagesOf(bytes: Uint8Array): Promise<DrawnPage[]> {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((page) => {
    const maps = new Map<string, Map<string, string> | null>();
    const fonts = page.node.Resources()?.lookupMaybe(PDFName.of("Font"), PDFDict);
    for (const [name, ref] of fonts?.entries() ?? []) {
      const font = doc.context.lookup(ref, PDFDict);
      const cmap = font.lookup(PDFName.of("ToUnicode"));
      maps.set(name.asString(), cmap instanceof PDFRawStream ? toUnicode(streamText(cmap)) : null);
    }
    const contents = page.node.Contents();
    const streams = (contents instanceof PDFArray ? contents.asArray() : [contents])
      .map((ref) => (ref instanceof PDFRef ? doc.context.lookup(ref) : ref))
      .filter((x): x is PDFRawStream => x instanceof PDFRawStream);
    const drawn: DrawnPage = { text: [], images: [] };
    let font: Map<string, string> | null = null;
    for (const content of streams.map(streamText)) {
      for (const m of content.matchAll(/(\/\S+) [\d.]+ Tf|<([0-9A-Fa-f]*)> Tj/g)) {
        if (m[1] !== undefined) {
          font = maps.get(m[1]) ?? null;
          continue;
        }
        const hex = m[2] ?? "";
        let line = "";
        const step = font ? 4 : 2;
        for (let i = 0; i < hex.length; i += step) {
          const code = hex.slice(i, i + step).toUpperCase();
          line += font
            ? (font.get(code) ?? "\uFFFD")
            : String.fromCharCode(Number.parseInt(code, 16));
        }
        drawn.text.push(line);
      }
      // pdf-lib draws an image as `q`, translate, rotate, scale, skew (each a `cm`), `Do`, `Q`
      let matrices: number[][] = [];
      for (const line of content.split("\n")) {
        if (line === "q") matrices = [];
        else if (line.endsWith(" cm")) matrices.push(line.split(" ").slice(0, 6).map(Number));
        else if (line.endsWith(" Do")) {
          const [move, scale] = [matrices[0] ?? [], matrices[2] ?? []];
          drawn.images.push({
            x: move[4] ?? 0,
            y: move[5] ?? 0,
            width: scale[0] ?? 0,
            height: scale[3] ?? 0,
          });
        }
      }
    }
    return drawn;
  });
}

/** Every line of text drawn in the PDF, page after page. */
async function textOf(bytes: Uint8Array): Promise<string[]> {
  return (await pagesOf(bytes)).flatMap((p) => p.text);
}

/** The fonts the PDF names (`BaseFont`) and how many font files it embeds (`FontFile2`). */
async function fontsOf(bytes: Uint8Array): Promise<{ names: string[]; files: number }> {
  const doc = await PDFDocument.load(bytes);
  const names: string[] = [];
  let files = 0;
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    const dict = object instanceof PDFDict ? object : null;
    if (!dict) continue;
    if (dict.get(PDFName.of("Type")) === PDFName.of("Font")) {
      const base = dict.get(PDFName.of("BaseFont"));
      if (base instanceof PDFName && dict.get(PDFName.of("Subtype")) !== PDFName.of("CIDFontType2"))
        names.push(base.decodeText());
    }
    if (dict.has(PDFName.of("FontFile2"))) files += 1;
  }
  return { names: names.sort(), files };
}

/** How many images the PDF holds (a PNG's alpha mask, a grey image of its own, not counted). */
async function imageCount(bytes: Uint8Array): Promise<number> {
  const doc = await PDFDocument.load(bytes);
  let n = 0;
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (
      object instanceof PDFRawStream &&
      object.dict.get(PDFName.of("Subtype")) === PDFName.of("Image") &&
      object.dict.get(PDFName.of("ColorSpace")) !== PDFName.of("DeviceGray")
    ) {
      n += 1;
    }
  }
  return n;
}

async function body(res: Response): Promise<Uint8Array> {
  return new Uint8Array(await res.arrayBuffer());
}

interface Plant {
  s: TestServer;
  admin: TestClient;
  manager: TestClient;
  technician: TestClient;
  operator: TestClient;
  site: string;
  other: string;
  org: string;
  location: string;
  wo: string;
  openWo: string;
  elsewhere: string;
}

async function plant(opts: { logo?: boolean } = {}): Promise<Plant> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const mgr = await inviteFor(admin, "Mia Manager", "manager");
  const manager = await pairClient(s, mgr.code, "browser", "manager browser");
  const tech = await inviteFor(admin, "Tom Technician", "technician");
  const technician = await pairClient(s, tech.code, "phone", "tech phone");
  const op = await inviteFor(admin, "Olga Operator", "operator");
  const operator = await pairClient(s, op.code, "phone", "operator phone");
  const site = mainSiteId(s);
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  const t = s.clock.now();
  const other = create(
    "site",
    { org_id: org, name: "Hamburg", timezone: "Europe/Berlin", locale: "de-DE", currency: "EUR" },
    t,
  );
  const hall = create("location", { site_id: site, name: "Hall A", code: "HA" }, t);
  // Contracts §69.4: a team on the assignee line.
  const team = create(
    "team",
    { site_id: site, name: "Mechanics", member_ids: [tech.person_id] },
    t,
  );
  await seed(s, [other, hall, team]);
  const machine = create(
    "asset",
    {
      site_id: site,
      name: "Filler 1",
      code: "A-0001",
      kind: "machine",
      location_id: hall.entity_id,
    },
    s.clock.now(),
  );
  const elsewhereAsset = create(
    "asset",
    { site_id: other.entity_id, name: "Press", code: "B-1" },
    s.clock.now(),
  );
  const part = create(
    "part",
    { site_id: site, name: "Seal kit", code: "P-0001", unit: "pcs", unit_cost: 0.035 },
    s.clock.now(),
  );
  await seed(s, [machine, elsewhereAsset, part]);

  if (opts.logo) {
    const logo = await storeBlob(s, PNG, "image/png");
    await seed(s, [
      {
        entity: "org",
        entity_id: org,
        kind: "update",
        payload: { settings: { logo_sha: logo }, updated_at: s.clock.now() },
      },
    ]);
  }

  const items = [
    { id: "s1", label: "Guards", kind: "section" },
    { id: "i1", label: "Guard in place", kind: "pass_fail" },
    { id: "i2", label: "Pressure", kind: "number", unit: "bar", min: 2, max: 8 },
    { id: "i3", label: "Remarks", kind: "text" },
    { id: "i4", label: "Photo of the seal", kind: "photo" },
    { id: "i5", label: "Signed off", kind: "signature" },
  ];
  const wo = create(
    "work_order",
    {
      site_id: site,
      asset_id: machine.entity_id,
      title: "Monthly guard check",
      description: "Check the guards and the seal.",
      type: "inspection",
      status: "open",
      priority: "high",
      assignee_id: tech.person_id,
      team_id: team.entity_id,
      checklist_snapshot: { version: 2, items },
    },
    s.clock.now(),
  );
  const openWo = create(
    "work_order",
    {
      site_id: site,
      title: "Blank form",
      status: "open",
      priority: "low",
      team_id: team.entity_id,
      checklist_snapshot: { version: 1, items },
    },
    s.clock.now(),
  );
  const elsewhere = create(
    "work_order",
    { site_id: other.entity_id, asset_id: elsewhereAsset.entity_id, title: "Hamburg job" },
    s.clock.now(),
  );
  await seed(s, [wo, openWo, elsewhere]);
  const signature = await storeBlob(s, PNG, "image/png");
  const at = s.clock.now();
  const storeroom = [...s.runtime.authority.store.scan("storeroom")].find(
    (r) => r.fields.site_id === site,
  )?.entity_id;
  await seed(s, [
    append("checklist_result", { work_order_id: wo.entity_id, item_id: "i1", pass: true }, at),
    append("checklist_result", { work_order_id: wo.entity_id, item_id: "i2", value: 9.5 }, at + 1),
    append(
      "checklist_result",
      { work_order_id: wo.entity_id, item_id: "i5", blob_sha: signature, text: "T. Technician" },
      at + 2,
    ),
    append(
      "labor_entry",
      {
        site_id: site,
        work_order_id: wo.entity_id,
        person_id: tech.person_id,
        minutes: 90,
        rate_at: 40,
        worked_on: T0,
      },
      at + 3,
    ),
    append(
      "additional_cost",
      { site_id: site, work_order_id: wo.entity_id, amount: 2200, label: "Crane hire" },
      at + 4,
    ),
    ...(storeroom
      ? [
          append(
            "inventory_movement",
            {
              site_id: site,
              part_id: part.entity_id,
              storeroom_id: storeroom,
              delta: -4,
              reason: "consumption",
              work_order_id: wo.entity_id,
              unit_cost_at: 0.035,
            },
            at + 5,
          ),
        ]
      : []),
  ]);
  return {
    s,
    admin,
    manager,
    technician,
    operator,
    site,
    other: other.entity_id,
    org,
    location: hall.entity_id,
    wo: wo.entity_id,
    openWo: openWo.entity_id,
    elsewhere: elsewhere.entity_id,
  };
}

function numberOf(s: TestServer, id: string): string {
  return String(s.runtime.authority.store.get("work_order", id)?.fields.number ?? "");
}

describe("the work order PDF (contracts §66.2)", () => {
  it("parses, names the work order, answers the checklist, prints the costs; Letter in the US", async () => {
    const p = await plant({ logo: true });
    const res = await p.technician.fetch(`/api/work-orders/${p.wo}/pdf?lang=en`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const number = numberOf(p.s, p.wo);
    expect(number).toMatch(/^WO-\d+$/);
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="${number}.pdf"`);
    const bytes = await body(res);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getTitle()).toBe(`${number} Monthly guard check`);
    const [width, height] = [doc.getPage(0).getWidth(), doc.getPage(0).getHeight()];
    expect([width, height]).toEqual([612, 792]);
    const text = await textOf(bytes);
    expect(text).toContain(number);
    expect(text).toContain("Monthly guard check");
    expect(text).toContain("A-0001 Filler 1");
    expect(text).toContain("Hall A");
    // contracts §69.4: the team on the assignee line
    expect(text).toContain("Tom Technician · Team: Mechanics");
    expect(text).toContain("Guards");
    expect(text).toContain("1. Guard in place");
    expect(text).toContain("Pass");
    expect(text).toContain("9.5 bar");
    expect(text).toContain("Limits 2 bar to 8 bar");
    expect(text).toContain("Out of limits");
    expect(text).toContain("T. Technician");
    expect(text.some((l) => l.startsWith("Signed by "))).toBe(true);
    // money: costs to the cent, a unit price to four places (contracts §67)
    expect(text).toContain("$60.00");
    expect(text).toContain("$2,200.00");
    expect(text).toContain("$0.035");
    expect(text).toContain("$0.14");
    expect(text.some((l) => l.startsWith("Printed ") && l.endsWith(" by Tom Technician"))).toBe(
      true,
    );
    const pages = (await PDFDocument.load(bytes)).getPageCount();
    expect(text).toContain(`${number} · page 1 of ${pages}`);
    // the logo and the signature are embedded
    expect(await imageCount(bytes)).toBe(2);
    // audited as an export
    const audit = p.s.runtime.listAudit(10).filter((e) => e.what === "export");
    expect(audit.map((a) => a.detail)).toContainEqual({
      dataset: "work_order_pdf",
      format: "pdf",
      rows: 1,
      work_order_id: p.wo,
    });
  });

  it("the status history says why a work order was held: the plant's own reason by its label, a built-in one in words, an old row as Other reason (contracts §112.5)", async () => {
    const p = await plant();
    const { s, wo, site } = p;
    const def = create(
      "hold_reason_def",
      { site_id: site, label: "Waiting for the crane" },
      s.clock.now(),
    );
    await seed(s, [def]);
    /** A status change and its transition, one push (the writes of `woStatusWrites`). */
    const move = async (
      from: string,
      to: string,
      reason: string | null,
      extra: { def?: string; clear?: boolean } = {},
    ) => {
      const at = s.clock.now();
      const update: Record<string, unknown> = { status: to, updated_at: at };
      if (to === "on_hold") {
        update.hold_reason = reason;
        if (extra.def) update.hold_reason_def_id = extra.def;
      } else if (from === "on_hold") {
        update.hold_reason = null;
        if (extra.clear) update.hold_reason_def_id = null;
      }
      await seed(s, [
        { entity: "work_order", entity_id: wo, kind: "update", payload: update },
        append(
          "wo_status_transition",
          {
            work_order_id: wo,
            from_status: from,
            to_status: to,
            reason,
            ...(extra.def ? { reason_def_id: extra.def } : {}),
          },
          at + 1,
        ),
      ]);
    };
    await move("open", "in_progress", null);
    await move("in_progress", "on_hold", "other", { def: def.entity_id });
    await move("on_hold", "in_progress", null, { clear: true });
    await move("in_progress", "on_hold", "waiting_parts");
    await move("on_hold", "in_progress", null);
    // a hold of build 23: «other», no def on the row
    await move("in_progress", "on_hold", "other");
    // the reason is removed afterwards: paper keeps its label
    await seed(s, [
      {
        entity: "hold_reason_def",
        entity_id: def.entity_id,
        kind: "delete",
        payload: { deleted_at: s.clock.now() },
      },
    ]);
    const read = async (lang: "en" | "es") => {
      const res = await p.technician.fetch(`/api/work-orders/${wo}/pdf?lang=${lang}`);
      expect(res.status).toBe(200);
      return textOf(await body(res));
    };
    const en = await read("en");
    expect(en).toContain("Open to In progress");
    expect(en).toContain("In progress to On hold \u00b7 Waiting for the crane");
    expect(en).toContain("In progress to On hold \u00b7 Waiting for parts");
    expect(en).toContain("In progress to On hold \u00b7 Other reason");
    // leaving a hold names no reason
    expect(en).toContain("On hold to In progress");
    expect(en.filter((l) => l.startsWith("On hold to In progress"))).toEqual([
      "On hold to In progress",
      "On hold to In progress",
    ]);
    const es = await read("es");
    expect(es).toContain("En curso a En espera \u00b7 Waiting for the crane");
    expect(es).toContain("En curso a En espera \u00b7 En espera de repuestos");
    expect(es).toContain("En curso a En espera \u00b7 Otro motivo");
  });

  it("prints in Spanish, an open work order as a blank form, and without a logo", async () => {
    const p = await plant();
    const res = await p.manager.fetch(`/api/work-orders/${p.openWo}/pdf?lang=es`);
    expect(res.status).toBe(200);
    const bytes = await body(res);
    const text = await textOf(bytes);
    expect(text).toContain("Orden de trabajo");
    expect(text).toContain("Abierta");
    // contracts §69.4: no assignee, the team alone
    expect(text).toContain("Equipo: Mechanics");
    expect(text).toContain("Pasa");
    expect(text).toContain("No pasa");
    expect(text).toContain("Foto: tómela en la aplicación");
    expect(text).toContain("Notas");
    expect(text).toContain("Realizado por:");
    expect(text).toContain("Firma:");
    expect(text).toContain("Nombre:");
    // no logo set, no signature answered: no image at all
    expect(await imageCount(bytes)).toBe(0);
  });

  it("flows a long checklist onto more pages with the page footer; A4 for a German site", async () => {
    const p = await plant();
    await seed(p.s, [
      {
        entity: "site",
        entity_id: p.site,
        kind: "update",
        payload: { locale: "de-DE", updated_at: p.s.clock.now() },
      },
    ]);
    const items = Array.from({ length: 50 }, (_, i) => ({
      id: `k${i}`,
      label: `Check point number ${i + 1} with a longer label that wraps on the sheet`,
      kind: "text",
    }));
    const t = p.s.clock.now();
    const long = create(
      "work_order",
      {
        site_id: p.site,
        title: "Long round",
        status: "open",
        priority: "medium",
        checklist_snapshot: { version: 1, items },
      },
      t,
    );
    await seed(p.s, [long]);
    const res = await p.admin.fetch(`/api/work-orders/${long.entity_id}/pdf`);
    expect(res.status).toBe(200);
    const bytes = await body(res);
    const doc = await PDFDocument.load(bytes);
    const pages = doc.getPageCount();
    expect(pages).toBeGreaterThanOrEqual(3);
    expect(doc.getPage(0).getWidth()).toBeCloseTo(595.28, 1);
    expect(doc.getPage(0).getHeight()).toBeCloseTo(841.89, 1);
    const number = numberOf(p.s, long.entity_id);
    const text = await textOf(bytes);
    expect(text).toContain(`${number} · page 2 of ${pages}`);
    expect(text).toContain(`${number} · page ${pages} of ${pages}`);
    expect(text).toContain("50. Check point number 50 with a longer label that wraps on the");
  });

  it("refuses an operator (403), no session (401), and a work order the person does not read (404)", async () => {
    const p = await plant();
    expect((await p.operator.fetch(`/api/work-orders/${p.wo}/pdf`)).status).toBe(403);
    const anonymous = await p.s.app.request(`/api/work-orders/${p.wo}/pdf`, {
      headers: { "X-Lkup-Client": "9.9.9" },
    });
    expect(anonymous.status).toBe(401);
    // the technician is on the main site only: the Hamburg work order is not theirs to read
    expect((await p.technician.fetch(`/api/work-orders/${p.elsewhere}/pdf`)).status).toBe(404);
    expect((await p.technician.fetch(`/api/work-orders/${ulid()}/pdf`)).status).toBe(404);
    expect((await p.technician.fetch("/api/work-orders/not-an-id/pdf")).status).toBe(404);
  });
});

describe("the batch zip (contracts §66.3)", () => {
  it("one PDF per work order named by its number; the ones not read in skipped.txt", async () => {
    const p = await plant();
    const missing = ulid();
    const res = await p.technician.fetch("/api/work-orders/pdf.zip?lang=en", {
      method: "POST",
      body: JSON.stringify({ ids: [p.wo, p.openWo, p.elsewhere, missing, p.wo] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="lkup-work-orders-\d{4}-\d{2}-\d{2}\.zip"$/,
    );
    const files = unzipSync(await body(res));
    const names = Object.keys(files).sort();
    expect(names).toEqual(
      [`${numberOf(p.s, p.wo)}.pdf`, `${numberOf(p.s, p.openWo)}.pdf`, "skipped.txt"].sort(),
    );
    const sheet = files[`${numberOf(p.s, p.wo)}.pdf`] ?? new Uint8Array();
    expect((await PDFDocument.load(sheet)).getTitle()).toBe(
      `${numberOf(p.s, p.wo)} Monthly guard check`,
    );
    const skipped = strFromU8(files["skipped.txt"] ?? new Uint8Array());
    expect(skipped).toContain("they do not exist or you cannot read them");
    expect(skipped).toContain(p.elsewhere);
    expect(skipped).toContain(missing);
    expect(skipped).not.toContain(p.wo);
  });

  it("refuses an operator, an empty or a too long list", async () => {
    const p = await plant();
    const post = (client: TestClient, ids: unknown) =>
      client.fetch("/api/work-orders/pdf.zip", { method: "POST", body: JSON.stringify({ ids }) });
    expect((await post(p.operator, [p.wo])).status).toBe(403);
    expect((await post(p.technician, [])).status).toBe(400);
    expect((await post(p.technician, "nope")).status).toBe(400);
    const many = Array.from({ length: 101 }, () => ulid());
    const tooMany = await post(p.technician, many);
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toEqual({ error: "too_many", max: 100 });
  });
});

describe("the poster (contracts §66.4)", () => {
  it("a manager prints it for a site and a location; others are refused", async () => {
    const p = await plant({ logo: true });
    const ok = await p.manager.fetch(
      `/api/report/poster.pdf?site=${p.site}&location=${p.location}`,
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("application/pdf");
    const bytes = await body(ok);
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    expect(doc.getPage(0).getWidth()).toBe(612);
    const text = await textOf(bytes);
    expect(text).toContain("Report a problem");
    expect(text).toContain("Reportar un problema");
    expect(text.some((l) => l.includes("Hall A"))).toBe(true);
    expect(text).toContain("1. Scan the code with your phone camera.");
    expect(text.join(" ")).toContain("1. Escanee el código con la cámara del teléfono.");
    const link = text.find((l) => l.startsWith("Or open "));
    expect(link).toContain(`/report?s=${p.site}&l=${p.location}`);
    expect(await imageCount(bytes)).toBe(1);

    expect((await p.technician.fetch(`/api/report/poster.pdf?site=${p.site}`)).status).toBe(403);
    expect((await p.operator.fetch(`/api/report/poster.pdf?site=${p.site}`)).status).toBe(403);
    // the manager is not on the Hamburg site; a location that is not one of the site's is refused
    expect((await p.manager.fetch(`/api/report/poster.pdf?site=${p.other}`)).status).toBe(403);
    expect(
      (await p.manager.fetch(`/api/report/poster.pdf?site=${p.site}&location=${ulid()}`)).status,
    ).toBe(400);
    // the public page off: no poster for it
    await seed(p.s, [
      {
        entity: "org",
        entity_id: p.org,
        kind: "update",
        payload: { settings: { anonymous_reports: false }, updated_at: p.s.clock.now() },
      },
    ]);
    const off = await p.manager.fetch(`/api/report/poster.pdf?site=${p.site}`);
    expect(off.status).toBe(409);
    expect(await off.json()).toEqual({ error: "reports_disabled" });
  });
});

describe("the logo (contracts §66.1)", () => {
  it("any signed-in person reads the logo blob; no one reads another unlinked blob", async () => {
    const p = await plant({ logo: true });
    const settings = p.s.runtime.authority.store.get("org", p.org)?.fields.settings as {
      logo_sha: string;
    };
    const logo = settings.logo_sha;
    for (const client of [p.operator, p.technician, p.manager]) {
      const res = await client.fetch(`/blobs/${logo}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
    }
    const stray = await storeBlob(p.s, new TextEncoder().encode("not linked"), "text/plain");
    expect((await p.operator.fetch(`/blobs/${stray}`)).status).toBe(404);
  });
});

/**
 * A work order of the main site whose checklist is `before` text items left blank, then one photo
 * item per entry of `photos`, answered with that sha (null: not answered).
 */
async function photoOrder(
  p: Plant,
  photos: ReadonlyArray<string | null>,
  opts: { before?: number; title?: string } = {},
): Promise<string> {
  const items = [
    ...Array.from({ length: opts.before ?? 0 }, (_, i) => ({
      id: `t${i}`,
      label: `Line ${i + 1}`,
      kind: "text",
    })),
    ...photos.map((_, i) => ({ id: `p${i}`, label: `Photo ${i + 1}`, kind: "photo" })),
  ];
  const wo = create(
    "work_order",
    {
      site_id: p.site,
      title: opts.title ?? "Photo round",
      status: "open",
      priority: "medium",
      checklist_snapshot: { version: 1, items },
    },
    p.s.clock.now(),
  );
  await seed(p.s, [wo]);
  const at = p.s.clock.now();
  const answers = photos.flatMap((sha, i) =>
    sha === null
      ? []
      : [
          append(
            "checklist_result",
            { work_order_id: wo.entity_id, item_id: `p${i}`, blob_sha: sha },
            at + i,
          ),
        ],
  );
  if (answers.length > 0) await seed(p.s, answers);
  return wo.entity_id;
}

async function sheetOf(client: TestClient, id: string, lang = "en"): Promise<Uint8Array> {
  const res = await client.fetch(`/api/work-orders/${id}/pdf?lang=${lang}`);
  expect(res.status).toBe(200);
  return body(res);
}

/** The answer printed after the item's label (the label is drawn first, then its answer). */
function answerAfter(text: readonly string[], label: string): string | undefined {
  const at = text.indexOf(label);
  return at < 0 ? undefined : text[at + 1];
}

describe("photo answers in the sheet (contracts §66.8)", () => {
  it("a JPEG and a PNG embed as thumbnails of at most 60 × 45 mm; a missing blob, HEIC and a broken file print «Photo attached»", async () => {
    const p = await plant();
    const jpeg = await storeBlob(p.s, JPEG, "image/jpeg");
    const png = await storeBlob(p.s, PNG_RGB, "image/png");
    const heic = await storeBlob(
      p.s,
      new TextEncoder().encode("ftypheic not really"),
      "image/heic",
    );
    const broken = await storeBlob(p.s, new TextEncoder().encode("not a jpeg"), "image/jpeg");
    const missing = "ab".repeat(32);
    const id = await photoOrder(p, [jpeg, png, missing, heic, broken, null]);
    const bytes = await sheetOf(p.technician, id);
    expect(await imageCount(bytes)).toBe(2);
    const pages = await pagesOf(bytes);
    const text = pages.flatMap((pg) => pg.text);
    expect(answerAfter(text, "3. Photo 3")).toBe("Photo attached");
    expect(answerAfter(text, "4. Photo 4")).toBe("Photo attached");
    expect(answerAfter(text, "5. Photo 5")).toBe("Photo attached");
    expect(answerAfter(text, "6. Photo 6")).toBe("Photo: take it in the app");
    const images = pages.flatMap((pg) => pg.images);
    // the 400 × 300 photo at the 60 × 45 mm cap (170.08 × 127.56 pt), the 4 × 3 PNG never enlarged
    expect(images).toHaveLength(2);
    expect(images[0]?.width).toBeCloseTo((60 * 72) / 25.4, 1);
    expect(images[0]?.height).toBeCloseTo((45 * 72) / 25.4, 1);
    expect([images[1]?.width, images[1]?.height]).toEqual([4, 3]);
    // in the answer column, under the top of the item's row
    expect(images[0]?.x).toBeGreaterThan(300);
  });

  it("a photo over 4 MB prints the words; the sheet embeds at most 12 MB of photos", async () => {
    const p = await plant();
    const tooLarge = await storeBlob(p.s, bigJpeg(4 * MB + 1, 1), "image/jpeg");
    const shas: string[] = [];
    for (let i = 0; i < 4; i++) {
      shas.push(await storeBlob(p.s, bigJpeg(3.5 * MB, 10 + i), "image/jpeg"));
    }
    const id = await photoOrder(p, [tooLarge, ...shas]);
    const bytes = await sheetOf(p.technician, id);
    // 3 × 3.5 MB fit in 12 MB, the fourth would not
    expect(await imageCount(bytes)).toBe(3);
    const text = await textOf(bytes);
    expect(answerAfter(text, "1. Photo 1")).toBe("Photo attached");
    expect(answerAfter(text, "2. Photo 2")).not.toBe("Photo attached");
    expect(answerAfter(text, "4. Photo 4")).not.toBe("Photo attached");
    expect(answerAfter(text, "5. Photo 5")).toBe("Photo attached");
  });

  it("a zip embeds at most 64 MB of photos, spent across its sheets in order", async () => {
    const p = await plant();
    const shas: string[] = [];
    for (let i = 0; i < 3; i++) {
      shas.push(await storeBlob(p.s, bigJpeg(3.5 * MB, 20 + i), "image/jpeg"));
    }
    const ids: string[] = [];
    // the first sheet is drawn twice (Helvetica, then DejaVu Sans): its photos count once
    for (let i = 0; i < 7; i++) {
      ids.push(await photoOrder(p, shas, { title: i === 0 ? "Обхід 1" : `Round ${i + 1}` }));
    }
    const res = await p.technician.fetch("/api/work-orders/pdf.zip?lang=en", {
      method: "POST",
      body: JSON.stringify({ ids }),
    });
    expect(res.status).toBe(200);
    const files = unzipSync(await body(res));
    const counts: number[] = [];
    for (const id of ids) {
      counts.push(await imageCount(files[`${numberOf(p.s, id)}.pdf`] ?? new Uint8Array()));
    }
    // six sheets × 10.5 MB = 63 MB; the seventh finds 1 MB left
    expect(counts).toEqual([3, 3, 3, 3, 3, 3, 0]);
    const last = files[`${numberOf(p.s, ids[6] ?? "")}.pdf`] ?? new Uint8Array();
    expect(answerAfter(await textOf(last), "1. Photo 1")).toBe("Photo attached");
    // alone, the same sheet has its own 12 MB
    expect(await imageCount(await sheetOf(p.technician, ids[6] ?? ""))).toBe(3);
  });

  it("never embeds a file of a restricted document", async () => {
    const p = await plant();
    const secret = bigJpeg(JPEG.byteLength + 100, 7);
    const form = new FormData();
    for (const [k, v] of Object.entries({
      site_id: p.site,
      title: "Cabinet wiring",
      kind: "drawing",
      access_class: "restricted",
    })) {
      form.set(k, v);
    }
    form.set("file", new File([secret as BlobPart], "wiring.jpg", { type: "image/jpeg" }));
    const created = await p.s.app.request("/api/admin/documents", {
      method: "POST",
      headers: { Authorization: `Bearer ${p.admin.token}` },
      body: form,
    });
    expect(created.status).toBe(201);
    const { sha } = (await created.json()) as { sha: string };
    expect(p.s.runtime.blobs.has(sha)).toBe(true);
    const open = await storeBlob(p.s, JPEG, "image/jpeg");
    const id = await photoOrder(p, [sha, open]);
    for (const client of [p.technician, p.admin]) {
      const bytes = await sheetOf(client, id);
      expect(await imageCount(bytes)).toBe(1);
      expect(answerAfter(await textOf(bytes), "1. Photo 1")).toBe("Photo attached");
    }
  });

  it("a thumbnail that does not fit at the end of a page moves to the next one with its item", async () => {
    const p = await plant();
    const jpeg = await storeBlob(p.s, JPEG, "image/jpeg");
    let moved = 0;
    for (let before = 10; before <= 22; before++) {
      const id = await photoOrder(p, [jpeg], { before });
      const pages = await pagesOf(await sheetOf(p.technician, id));
      const label = `${before + 1}. Photo 1`;
      const labelPage = pages.findIndex((pg) => pg.text.includes(label));
      const imagePage = pages.findIndex((pg) => pg.images.length > 0);
      const previousPage = pages.findIndex((pg) => pg.text.includes(`${before}. Line ${before}`));
      expect(imagePage, `${before} items before`).toBe(labelPage);
      const image = pages[imagePage]?.images[0];
      // above the footer band (margin 40 + footer 26)
      expect(image?.y ?? 0).toBeGreaterThanOrEqual(66);
      if (imagePage > previousPage) moved += 1;
    }
    expect(moved).toBeGreaterThan(0);
  });
});

describe("text outside WinAnsi (contracts §66.9)", () => {
  async function cyrillicOrder(p: Plant, title = "Łukasz: Ελληνικά"): Promise<string> {
    const olena = await inviteFor(p.admin, "Олена Ковальчук", "technician");
    const t = p.s.clock.now();
    const pump = create("asset", { site_id: p.site, name: "Насос №2", code: "Н-2" }, t);
    await seed(p.s, [pump]);
    const wo = create(
      "work_order",
      {
        site_id: p.site,
        asset_id: pump.entity_id,
        title,
        description: "Перевірити ущільнення.",
        status: "open",
        priority: "high",
        assignee_id: olena.person_id,
      },
      p.s.clock.now(),
    );
    await seed(p.s, [wo]);
    return wo.entity_id;
  }

  it("English and Spanish sheets stay in Helvetica with no font file", async () => {
    const p = await plant({ logo: true });
    for (const [id, lang] of [
      [p.wo, "en"],
      [p.openWo, "es"],
    ] as const) {
      const fonts = await fontsOf(await sheetOf(p.technician, id, lang));
      expect(fonts).toEqual({ names: ["Helvetica", "Helvetica-Bold"], files: 0 });
    }
  });

  it("a sheet with Cyrillic, Polish and Greek is drawn in DejaVu Sans, embedded as a subset", async () => {
    const p = await plant();
    const id = await cyrillicOrder(p);
    const bytes = await sheetOf(p.technician, id);
    const fonts = await fontsOf(bytes);
    expect(fonts.files).toBe(2);
    expect(fonts.names).toHaveLength(2);
    expect(fonts.names.every((n) => n.includes("DejaVuSans"))).toBe(true);
    // a subset: tens of KB, not the 1.4 MB of the two files
    expect(bytes.byteLength).toBeLessThan(200_000);
    const text = await textOf(bytes);
    expect(text).toContain("Łukasz: Ελληνικά");
    expect(text).toContain("Олена Ковальчук");
    expect(text).toContain("Н-2 Насос №2");
    expect(text).toContain("Перевірити ущільнення.");
    // the words of the sheet are drawn in the same font
    expect(text).toContain("Work order");
    expect(text.join(" ")).not.toContain("?");
  });

  it("a character DejaVu lacks still prints «?» without failing", async () => {
    const p = await plant();
    const id = await cyrillicOrder(p, "Pump 泵 🙂 ok");
    const bytes = await sheetOf(p.technician, id);
    const text = await textOf(bytes);
    expect(text).toContain("Pump ? ? ok");
    expect(text).toContain("Олена Ковальчук");
  });

  it("the zip mixes Helvetica and DejaVu sheets; the poster prints a Cyrillic site name", async () => {
    const p = await plant();
    const id = await cyrillicOrder(p);
    const res = await p.technician.fetch("/api/work-orders/pdf.zip?lang=en", {
      method: "POST",
      body: JSON.stringify({ ids: [p.wo, id] }),
    });
    expect(res.status).toBe(200);
    const files = unzipSync(await body(res));
    const latin = await fontsOf(files[`${numberOf(p.s, p.wo)}.pdf`] ?? new Uint8Array());
    const unicode = await fontsOf(files[`${numberOf(p.s, id)}.pdf`] ?? new Uint8Array());
    expect(latin.files).toBe(0);
    expect(unicode.files).toBe(2);

    const poster = async () => {
      const r = await p.manager.fetch(`/api/report/poster.pdf?site=${p.site}`);
      expect(r.status).toBe(200);
      return body(r);
    };
    expect((await fontsOf(await poster())).files).toBe(0);
    await seed(p.s, [
      {
        entity: "site",
        entity_id: p.site,
        kind: "update",
        payload: { name: "Київ, цех 2", updated_at: p.s.clock.now() },
      },
    ]);
    const bytes = await poster();
    expect((await fontsOf(bytes)).files).toBe(2);
    const text = await textOf(bytes);
    expect(text).toContain("Київ, цех 2");
    expect(text).toContain("Report a problem");
    expect(text).toContain("Reportar un problema");
  });
});

describe("the GL code on the sheets (contracts §122.13)", () => {
  it("the cost section opens with the GL code of the work order's category; none when it has none; Spanish in Spanish", async () => {
    const p = await plant();
    const { s } = p;
    const none = await textOf(
      await body(await p.technician.fetch(`/api/work-orders/${p.wo}/pdf?lang=en`)),
    );
    expect(none).not.toContain("GL code");
    const gl = create(
      "gl_code",
      { site_id: null, code: "6100", name: "Maintenance and repairs" },
      s.clock.now(),
    );
    await seed(s, [gl]);
    const category = create(
      "category",
      { name: "Mechanical", applies_to: "work_order", gl_code_id: gl.entity_id },
      s.clock.now(),
    );
    await seed(s, [category]);
    await seed(s, [
      {
        entity: "work_order",
        entity_id: p.wo,
        kind: "update",
        payload: { category_id: category.entity_id, updated_at: s.clock.now() },
      },
    ]);
    const en = await textOf(
      await body(await p.technician.fetch(`/api/work-orders/${p.wo}/pdf?lang=en`)),
    );
    expect(en).toContain("GL code");
    expect(en).toContain("6100 · Maintenance and repairs");
    // the first fact of the section: right after its heading, before the tables
    const heading = en.indexOf("Time and cost");
    expect(heading).toBeGreaterThanOrEqual(0);
    expect(en.indexOf("GL code")).toBe(heading + 1);
    const es = await textOf(
      await body(await p.technician.fetch(`/api/work-orders/${p.wo}/pdf?lang=es`)),
    );
    expect(es).toContain("Código contable");
    expect(es).toContain("6100 · Maintenance and repairs");
    // a work order with no costs has no cost section, so no line either
    const openWo = await textOf(
      await body(await p.technician.fetch(`/api/work-orders/${p.openWo}/pdf?lang=en`)),
    );
    expect(openWo).not.toContain("GL code");
  });

  it("the purchase order PDF, the vendor's copy, prints no GL code", async () => {
    const p = await plant();
    const { s, site } = p;
    const room = [...s.runtime.authority.store.scan("storeroom")].find(
      (r) => r.fields.site_id === site,
    );
    const gl = create(
      "gl_code",
      { site_id: null, code: "6200", name: "Spare parts" },
      s.clock.now(),
    );
    const vendor = create("vendor", { site_id: site, name: "Valley Supply" }, s.clock.now() + 1);
    const belt = create(
      "part",
      { site_id: site, name: "Belt", code: "B-1", unit: "pc" },
      s.clock.now() + 2,
    );
    await seed(s, [gl, vendor, belt]);
    const po = create(
      "purchase_order",
      { site_id: site, vendor_id: vendor.entity_id, status: "draft" },
      s.clock.now(),
    );
    const line = create(
      "purchase_order_line",
      {
        site_id: site,
        purchase_order_id: po.entity_id,
        part_id: belt.entity_id,
        storeroom_id: room?.entity_id,
        qty: 4,
        unit_price: 12.5,
        gl_code_id: gl.entity_id,
      },
      s.clock.now() + 1,
    );
    await seed(s, [po, line]);
    const res = await p.technician.fetch(`/api/purchase-orders/${po.entity_id}/pdf?lang=en`);
    expect(res.status).toBe(200);
    const text = await textOf(await body(res));
    expect(text.some((l) => l.includes("Belt"))).toBe(true);
    expect(text.join("\n")).not.toMatch(/GL code|6200|Spare parts/);
  });
});

describe("pdf helpers", () => {
  it("winAnsi keeps WinAnsi, spells arrows and signs, drops accents it cannot draw", () => {
    const set = new Set<number>();
    for (let c = 0x20; c < 0x7f; c++) set.add(c);
    for (const ch of "áéíóúñÑ¿¡°·—€") set.add(ch.codePointAt(0) ?? 0);
    expect(winAnsi("Válvula ¿abierta? 5 °C · 3 €", set)).toBe("Válvula ¿abierta? 5 °C · 3 €");
    expect(winAnsi("A → B ≤ 3 bar", set)).toBe("A -> B <= 3 bar");
    expect(winAnsi("Łódź Őrs ș", set)).toBe("?ódz Ors s");
    expect(winAnsi("Pump 🙂 ok", set)).toBe("Pump ? ok");
    expect(winAnsi("tab\there\nline", set)).toBe("tab here line");
    // only a lost character asks for the Unicode font (contracts §66.9)
    expect(fitText("A → B\u202F5", set)).toEqual({ text: "A -> B 5", lossy: false });
    expect(fitText("e\u0301", set)).toEqual({ text: "é", lossy: false });
    expect(fitText("Łukasz", set).lossy).toBe(true);
    expect(fitText("Őrs", set)).toEqual({ text: "Ors", lossy: true });
    expect(fitText("Олена", set)).toEqual({ text: "?????", lossy: true });
  });

  it("file names lose the characters file systems refuse", () => {
    expect(safeFileName("WO-12")).toBe("WO-12");
    expect(safeFileName("WO/12:a")).toBe("WO-12-a");
    expect(safeFileName("  ")).toBe("work-order");
  });
});

describe("what the sheet includes (contracts §135.6)", () => {
  it("cost, history, custom fields and the sign-off can be left out; comments come when asked", async () => {
    const p = await plant();
    const at = p.s.clock.now();
    await seed(p.s, [
      append(
        "comment",
        { entity: "work_order", entity_id: p.wo, body: "Seal replaced, pressure back to 6 bar." },
        at,
      ),
    ]);
    const sheet = async (id: string, query: string) => {
      const res = await p.technician.fetch(`/api/work-orders/${id}/pdf?lang=en${query}`);
      expect(res.status, query).toBe(200);
      return textOf(await body(res));
    };
    const whole = await sheet(p.wo, "");
    expect(whole).toContain("$2,200.00");
    expect(whole).not.toContain("Seal replaced, pressure back to 6 bar.");
    const lean = await sheet(p.wo, "&cost=0&history=0&custom=0");
    expect(lean).not.toContain("$2,200.00");
    expect(lean).toContain("Monthly guard check");
    const withComments = await sheet(p.wo, "&comments=1");
    expect(withComments).toContain("Comments");
    expect(withComments).toContain("Seal replaced, pressure back to 6 bar.");
    expect(withComments).toContain("Tom Technician");
    // the open work order's paper form: the sign-off lines, unless switched off
    expect(await sheet(p.openWo, "")).toContain("Done by:");
    expect(await sheet(p.openWo, "&signoff=0")).not.toContain("Done by:");
  });

  it("photos: none prints the words and embeds nothing; small and large scale the thumbnail", async () => {
    const p = await plant();
    const photo = await storeBlob(p.s, JPEG, "image/jpeg");
    await seed(p.s, [
      append(
        "checklist_result",
        { work_order_id: p.wo, item_id: "i4", blob_sha: photo },
        p.s.clock.now(),
      ),
    ]);
    const drawn = async (query: string) => {
      const res = await p.technician.fetch(`/api/work-orders/${p.wo}/pdf?lang=en${query}`);
      expect(res.status, query).toBe(200);
      return pagesOf(await body(res));
    };
    const regular = (await drawn("")).flatMap((pg) => pg.images);
    const small = (await drawn("&photos=small")).flatMap((pg) => pg.images);
    const large = (await drawn("&photos=large")).flatMap((pg) => pg.images);
    // the signature's drawing and the photo: the photo is the one that changes size
    const widest = (images: { width: number }[]) => Math.max(...images.map((i) => i.width));
    expect(widest(small)).toBeLessThan(widest(regular));
    expect(widest(large)).toBeGreaterThan(widest(regular));
    const none = await drawn("&photos=none");
    expect(none.flatMap((pg) => pg.images).length).toBe(regular.length - 1);
    expect(none.flatMap((pg) => pg.text)).toContain("Photo attached");
  });

  it("the zip takes the same query", async () => {
    const p = await plant();
    const res = await p.technician.fetch("/api/work-orders/pdf.zip?lang=en&cost=0", {
      method: "POST",
      body: JSON.stringify({ ids: [p.wo] }),
    });
    expect(res.status).toBe(200);
    const files = unzipSync(await body(res));
    const [name] = Object.keys(files);
    expect(name).toMatch(/^WO-\d+\.pdf$/);
    expect(await textOf(files[name as string] as Uint8Array)).not.toContain("$2,200.00");
  });
});
