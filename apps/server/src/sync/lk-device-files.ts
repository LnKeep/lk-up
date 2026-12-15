// Contracts §152: the files a LineKeeper On device sends — the PLC program (an L5X) and the HMI
// export — and how `POST /api/lk/v1/files` reads them. This file is the request and the bytes:
// the multipart body read with a cap, the L5X check and the stored type, all decided from the
// bytes (§130; the part's own `Content-Type` is never read, Bun's `formData()` does not keep it).
// What a file does (the document, its link and revisions) is `LkDevices.file` in `lk-devices.ts`.

import { createHash } from "node:crypto";
import { LK_FILE_BODY_OVERHEAD, LK_L5X_HEAD_BYTES, type LkFileSlot } from "@lkup/lk-contract";
import type { Context } from "hono";
import { readBodyCapped } from "./blobs.ts";

/** The type of every file the bridge stores but a zip: never markup served inline (contracts §152.3). */
export const LK_FILE_GENERIC_TYPE = "application/octet-stream";
/** The type of an `hmi` file whose bytes start `PK\x03\x04` (contracts §152.3). */
export const LK_FILE_ZIP_TYPE = "application/zip";

/** What `POST /api/lk/v1/files` reads at most: the org's largest file plus the multipart fields. */
export function lkFileBodyCap(maxFileBytes: number): number {
  return maxFileBytes + LK_FILE_BODY_OVERHEAD;
}

/** sha256 (hex) of the bytes. */
export function bytesSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const isXmlSpace = (byte: number | undefined): boolean =>
  byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;

/**
 * Whether the bytes are an L5X (contracts §152.1): an optional UTF-8 BOM and white space, then
 * `<?xml`, and `<RSLogix5000Content` within the first 4 KiB. Read as latin1, so bytes that are not
 * UTF-8 cannot make the check throw.
 */
export function isL5x(bytes: Uint8Array): boolean {
  const head = bytes.subarray(0, LK_L5X_HEAD_BYTES);
  let at = head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0;
  while (at < head.length && isXmlSpace(head[at])) at++;
  const text = Buffer.from(head.buffer, head.byteOffset + at, head.length - at).toString("latin1");
  return text.startsWith("<?xml") && text.includes("<RSLogix5000Content");
}

/**
 * The type a file is stored under (contracts §152.3): a `program` always `application/octet-stream`
 * (an XML file served as `application/xml` from the app's origin can run script through the XHTML
 * namespace); an `hmi` file `application/zip` when its bytes start `PK\x03\x04`, else the same.
 */
export function lkFileType(slot: LkFileSlot, bytes: Uint8Array): string {
  const zip =
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04;
  return slot === "hmi" && zip ? LK_FILE_ZIP_TYPE : LK_FILE_GENERIC_TYPE;
}

export type FileRequest =
  | { ok: true; meta: Record<string, unknown>; bytes: Uint8Array }
  | { ok: false; res: Response };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The two parts of a file request (contracts §152.1): `meta` (a JSON object) and `file` (the bytes).
 * The body is read with a hard cap of the org's largest file plus 64 KiB, declared or not; a file
 * larger than the org's largest file is `413 too_large { max_bytes }` as well. Anything unreadable
 * is `400 bad_request`. `meta` is only parsed here; its fields are the route's to check.
 */
export async function readFileRequest(c: Context, maxFileBytes: number): Promise<FileRequest> {
  const tooLarge = (): FileRequest => ({
    ok: false,
    res: c.json({ error: "too_large", max_bytes: maxFileBytes }, 413),
  });
  const bad = (message: string): FileRequest => ({
    ok: false,
    res: c.json({ error: "bad_request", message }, 400),
  });
  const type = c.req.header("content-type") ?? "";
  if (!type.toLowerCase().startsWith("multipart/form-data")) {
    return bad("body is not multipart/form-data");
  }
  const cap = lkFileBodyCap(maxFileBytes);
  const declared = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > cap) return tooLarge();
  const raw = await readBodyCapped(c.req.raw.body, cap);
  if (raw === null) return tooLarge();
  let form: FormData;
  try {
    form = await new Response(raw as BodyInit, { headers: { "content-type": type } }).formData();
  } catch {
    return bad("body is not multipart/form-data");
  }
  const metas = form.getAll("meta");
  const files = form.getAll("file");
  const metaPart = metas[0];
  const filePart = files[0];
  if (metas.length !== 1 || metaPart === undefined) return bad("meta: exactly one part needed");
  if (files.length !== 1 || filePart === undefined || typeof filePart === "string") {
    return bad("file: exactly one file part needed (with a file name)");
  }
  if (filePart.size > maxFileBytes) return tooLarge();
  let meta: unknown;
  try {
    meta = JSON.parse(typeof metaPart === "string" ? metaPart : await metaPart.text());
  } catch {
    return bad("meta: not JSON");
  }
  if (!isRecord(meta)) return bad("meta: not a JSON object");
  return { ok: true, meta, bytes: new Uint8Array(await filePart.arrayBuffer()) };
}
