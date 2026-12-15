// The rig of the pilot scenarios (contracts §34): the pilot server, its first admin (paired by
// setup.ts and used only through the admin API), people made per scenario, browser profiles
// signed in with their invites, and payload builders for what the scenarios seed through sync
// nodes of their own people (assets, documents). Scenarios run two at a time on one server, so
// everything a scenario makes carries its own tag and nothing reads "the first" of anything.

import { existsSync, readFileSync } from "node:fs";
import type { Payload } from "@lkup/sync";
import {
  type Browser,
  type BrowserContextOptions,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { isPreview } from "../helpers.ts";
import { type BrowserPerson, openBrowserAs } from "../sync/browser.ts";
import { EmulatedNode } from "../sync/node.ts";
import { type Method, type SavedNode, Stand } from "../sync/stand.ts";
import type { SessionRole } from "../sync/types.ts";
import { now } from "../sync/world.ts";
import { PILOT_ADMIN_FILE, PILOT_URL } from "./env.ts";

export interface Pilot {
  stand: Stand;
  /** The seeded first admin: the admin API only, never a sync write (two workers share it). */
  admin: SavedNode;
  instance_id: string;
  org_id: string;
  /** The oldest live site: where the first-run seed (and the demo plant) put everything. */
  site_id: string;
  /** Unique per scenario run: names, codes and titles carry it. */
  tag: string;
}

interface PlantResponse {
  org: { id: string; name: string };
  sites: Array<{ id: string; name: string }>;
}

/** Opens the pilot server for a scenario, or skips it (preview mode, setup did not pair). */
export async function openPilot(
  tag: string,
  url: string = PILOT_URL,
  adminFile: string = PILOT_ADMIN_FILE,
): Promise<Pilot> {
  test.skip(isPreview, "the pilot scenarios need the real server (E2E_TARGET=preview has none)");
  test.skip(!existsSync(adminFile), "the pilot admin was not paired (pilot-setup failed)");
  const admin = JSON.parse(readFileSync(adminFile, "utf8")) as SavedNode;
  const stand = await Stand.open(url);
  const plant = await stand.expect<PlantResponse>("GET", "/api/admin/plant", {
    token: admin.token,
  });
  const site = plant.sites[0];
  if (!site) throw new Error("the pilot server has no live site");
  return {
    stand,
    admin,
    instance_id: admin.instance_id,
    org_id: plant.org.id,
    site_id: site.id,
    tag: `${tag}-${Date.now().toString(36).toUpperCase()}`,
  };
}

/** The per-file rig: `beforeAll` opens the pilot, `afterAll` closes its request context. */
export function usePilot(tag: string, url?: string, adminFile?: string): () => Pilot {
  let pilot: Pilot | undefined;
  test.beforeAll(async () => {
    pilot = await openPilot(tag, url, adminFile);
  });
  test.afterAll(async () => {
    await pilot?.stand.close();
  });
  return () => {
    if (!pilot) throw new Error("pilot not opened (beforeAll skipped or failed)");
    return pilot;
  };
}

/** An admin API call as the seeded admin; a non-2xx status throws. */
export function adminCall<T>(p: Pilot, method: Method, path: string, body?: unknown): Promise<T> {
  return p.stand.expect<T>(method, path, { token: p.admin.token, body });
}

export interface PersonOptions {
  site_id?: string;
  email?: string;
}

/** `POST /api/admin/people`: a person with a membership (the oldest site unless told). */
export async function createPerson(
  p: Pilot,
  name: string,
  role: SessionRole,
  opts: PersonOptions = {},
): Promise<string> {
  const body: Record<string, unknown> = { name, role, site_id: opts.site_id ?? p.site_id };
  if (opts.email) body.email = opts.email;
  const r = await adminCall<{ person_id: string }>(p, "POST", "/api/admin/people", body);
  return r.person_id;
}

/** A one-time invite for the person. */
export async function inviteFor(p: Pilot, personId: string): Promise<string> {
  const r = await adminCall<{ code: string }>(p, "POST", "/api/admin/invites", {
    person_id: personId,
  });
  return r.code;
}

/** A sync node (an emulated phone) for the person, paired with a fresh invite and bootstrapped. */
export async function nodeFor(p: Pilot, personId: string, label: string): Promise<EmulatedNode> {
  const node = await EmulatedNode.pair(p.stand, await inviteFor(p, personId), {
    kind: "phone",
    label,
  });
  expect(node.person_id).toBe(personId);
  await node.syncOnce();
  return node;
}

/** A person and an emulated phone of theirs. */
export async function pairPerson(
  p: Pilot,
  name: string,
  role: SessionRole,
  opts: PersonOptions = {},
): Promise<EmulatedNode> {
  return nodeFor(p, await createPerson(p, name, role, opts), name);
}

/** A fresh browser profile on the pilot server, signed in as the person through `/sign-in`. */
export async function browserFor(
  browser: Browser,
  p: Pilot,
  personId: string,
  context?: BrowserContextOptions,
): Promise<BrowserPerson> {
  return openBrowserAs(browser, await inviteFor(p, personId), { baseURL: p.stand.url, context });
}

/** A phone's screen (the operator's and the mechanic's scenarios). */
export const PHONE: BrowserContextOptions = { viewport: { width: 390, height: 844 } };

/** The page's session token (the app keeps it in localStorage). */
export function sessionToken(page: Page): Promise<string | null> {
  return page.evaluate(() => localStorage.getItem("lkup.session_token"));
}

/** The replica view of the whole server for an admin, manager or anyone: a fresh bootstrap. */
export async function statesOf(node: EmulatedNode) {
  return (await node.bootstrap()).states;
}

// ----- payload builders (the row id is op.entity_id, never in the payload) -----

/** `asset` create payload. */
export function asset(siteId: string, name: string, code: string, extra: Payload = {}): Payload {
  const t = now();
  return { created_at: t, updated_at: t, site_id: siteId, name, code, ...extra };
}

export interface SeededManual {
  document_id: string;
  revision_id: string;
  link_id: string;
  sha: string;
  bytes: Buffer;
  file_name: string;
}

/**
 * A manual pinned to an asset, written by `by` (technician and up) the way the documents page does
 * it (contracts §27): the bytes first, then the document, its revision, the pointer to it and a
 * pinned link, pushed in one round. Returns once the server has confirmed all four.
 */
export async function pinManual(
  by: EmulatedNode,
  siteId: string,
  assetId: string,
  title: string,
): Promise<SeededManual> {
  const file_name = `${title.replace(/\W+/g, "-").toLowerCase()}.pdf`;
  const bytes = Buffer.from(
    `%PDF-1.4\n% ${title} ${Date.now()}\n${"LineKeeper Up pilot manual. ".repeat(120)}\n%%EOF\n`,
  );
  const sha = await by.uploadBlob(new Uint8Array(bytes), "application/pdf");
  const t = now();
  const doc = await by.write({
    entity: "document",
    kind: "create",
    payload: { created_at: t, updated_at: t, site_id: siteId, title, kind: "manual" },
  });
  const rev = await by.write({
    entity: "document_revision",
    kind: "append",
    payload: {
      document_id: doc.entity_id,
      blob_sha: sha,
      file_name,
      mime: "application/pdf",
      size: bytes.length,
      label: "Rev A",
    },
  });
  await by.write({
    entity: "document",
    entity_id: doc.entity_id,
    kind: "update",
    payload: { current_revision_id: rev.entity_id, updated_at: now() },
  });
  const link = await by.write({
    entity: "document_link",
    kind: "create",
    payload: {
      created_at: now(),
      updated_at: now(),
      site_id: siteId,
      document_id: doc.entity_id,
      entity: "asset",
      entity_id: assetId,
      pinned: true,
    },
  });
  const out = await by.syncOnce();
  expect(out.push?.rejected ?? [], "the manual's ops were refused").toEqual([]);
  expect(by.client.pendingOps()).toEqual([]);
  return {
    document_id: doc.entity_id,
    revision_id: rev.entity_id,
    link_id: link.entity_id,
    sha,
    bytes,
    file_name,
  };
}

/** A tiny valid PNG (1 × 1, one colour per call) for the photo inputs. */
export function pngBytes(seed: number): Buffer {
  // Pre-built 1×1 RGB PNG with the pixel bytes patched per seed; the CRCs are recomputed.
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  // zlib stream of one scanline: filter 0 + RGB, stored (no compression) block.
  const raw = Buffer.from([0, seed & 0xff, (seed >> 8) & 0xff, (seed >> 16) & 0xff]);
  const stored = Buffer.concat([
    Buffer.from([0x78, 0x01, 0x01, raw.length, 0x00, ~raw.length & 0xff, 0xff]),
    raw,
    adler32(raw),
  ]);
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", stored),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}

function adler32(buf: Buffer): Buffer {
  let a = 1;
  let b = 0;
  for (const byte of buf) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  const out = Buffer.alloc(4);
  out.writeUInt32BE(((b << 16) | a) >>> 0);
  return out;
}

/** Ids from the app's address bar: `/<prefix>/<ULID>`. */
export function idFromUrl(page: Page, prefix: string): string {
  const m = new RegExp(`/${prefix}/([0-9A-HJKMNP-TV-Z]{26})$`).exec(new URL(page.url()).pathname);
  if (!m?.[1]) throw new Error(`no /${prefix}/<id> in ${page.url()}`);
  return m[1];
}
