import {
  type AttachableEntity,
  type AttachmentKind,
  FILE_MB_BYTES,
  maxFileBytes,
} from "@lkup/schema";
import type { LocalWrite, Op } from "@lkup/sync";
import { useCallback, useEffect, useState } from "react";
import {
  useOptionalSync,
  useSync,
  type WriteManyOptions,
  type WriteOptions,
} from "../sync/context.tsx";
import { useLive } from "../sync/replica.ts";
import { docCache } from "./doc-cache.ts";
import { blobViewUrl, sha256Hex } from "./probe.ts";
import { apiUrl } from "./server.ts";
import { authHeaders, getSessionToken } from "./session.ts";

/**
 * Files attached to records: photos of assets and requests, documents (plan 5.2 "operations
 * first, then blobs", contracts §23). The one place screens go through, so the upload strategy
 * can change without touching them.
 *
 * `attach` hashes the file, writes the `attachment_link` append **first** and queues the bytes in
 * the client database in the same transaction (`pending_blob`, sealed with the person's queue key)
 * — online or not — and returns `pending: true`. The sync loop uploads the bytes after the push
 * that carries the op (`HEAD` first, then the chunked upload) and drops the row. `useBlobSrc`
 * serves the queued bytes as an object URL until then, the server URL afterwards. Document
 * revisions (contracts §27) go through `attachRevision` the same way.
 */

export interface AttachInput {
  entity: AttachableEntity;
  entity_id: string;
  kind: AttachmentKind;
  file: Blob;
}

export interface AttachResult {
  /** SHA-256 of the bytes (hex): what `attachment_link.blob_sha` and e.g. `asset.photo_blob_sha` hold. */
  sha: string;
  /** The `attachment_link` append op, already in the sync queue. */
  op: Op;
  /** True while the bytes wait on this device for the server; `attach` always queues them. */
  pending: boolean;
}

/**
 * Contracts §74.1: the largest file is the organization's (`maxFileBytes(org.settings)`, 1–200
 * MB, 25 by default; the server refuses larger ones with `413 too_large { max_mb }`). Without the
 * org row (a test, the first sync) the default holds.
 */
export function useMaxFileBytes(): number {
  const org = useLive("org")[0];
  return maxFileBytes(org?.fields.settings ?? null);
}

/** The organization's file limit in whole MB, for «Up to N MB» and «larger than N MB». */
export function useMaxFileMb(): number {
  return Math.floor(useMaxFileBytes() / FILE_MB_BYTES);
}

/**
 * The `max_mb` of a server's `413 too_large` body (contracts §74.1), else `fallback`: the server's
 * own limit wins over the one this device has seen (an admin may just have changed it).
 */
export function tooLargeMb(
  body: Record<string, unknown> | null | undefined,
  fallback: number,
): number {
  const mb = body?.max_mb;
  return typeof mb === "number" && Number.isInteger(mb) && mb > 0 ? mb : fallback;
}

/** The file is larger than the organization's limit; nothing was queued. */
export class BlobTooLargeError extends Error {
  readonly size: number;
  /** The limit it went over, in bytes and in whole MB (for «at most N MB»). */
  readonly maxBytes: number;
  readonly maxMb: number;
  constructor(size: number, maxBytes: number = maxFileBytes(null)) {
    super(`attachment too large: ${size} bytes (at most ${maxBytes})`);
    this.name = "BlobTooLargeError";
    this.size = size;
    this.maxBytes = maxBytes;
    this.maxMb = Math.floor(maxBytes / FILE_MB_BYTES);
  }
}

/** Mime of a file, falling back to octet-stream when the browser does not know it. */
export function mimeOf(file: Blob): string {
  return file.type || "application/octet-stream";
}

/** Reads a Blob into bytes (File, camera capture, canvas export). */
export async function bytesOf(file: Blob): Promise<Uint8Array> {
  return new Uint8Array(await file.arrayBuffer());
}

/**
 * The hash of `file` as it is. `attach` records the hash of `preparePhoto(file)` for photos, so a
 * form that wants to show "already attached" for a photo hashes `await preparePhoto(file)`.
 */
export async function shaOf(file: Blob): Promise<string> {
  return sha256Hex(await bytesOf(file));
}

/** A photo larger than this is downscaled before it is hashed and queued. */
export const PHOTO_MAX_BYTES = 2 * 1024 * 1024;
/** The long side of a downscaled photo, in pixels. */
export const PHOTO_MAX_SIDE = 2048;
export const PHOTO_JPEG_QUALITY = 0.85;

/**
 * A phone photo fit for a work order (contracts §23): an image over 2 MB comes back as a JPEG
 * (quality 0.85) with at most 2048 px on the long side, orientation applied. Anything else — a
 * small image, a non-image, a format this browser cannot decode, or no `createImageBitmap` /
 * canvas at all (jsdom) — comes back unchanged, as does a result that would not be smaller.
 */
export async function preparePhoto(file: Blob): Promise<Blob> {
  if (file.size <= PHOTO_MAX_BYTES || !file.type.startsWith("image/")) return file;
  if (typeof globalThis.createImageBitmap !== "function") return file;
  let bitmap: ImageBitmap;
  try {
    bitmap = await globalThis.createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    return file; // e.g. HEIC in a browser that cannot decode it
  }
  try {
    const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const jpeg = await encodeJpeg(bitmap, width, height);
    return jpeg && jpeg.size > 0 && jpeg.size < file.size ? jpeg : file;
  } catch {
    return file;
  } finally {
    bitmap.close?.();
  }
}

/** Draws the bitmap at `width` × `height` on white (a JPEG has no alpha) and encodes it. */
async function encodeJpeg(
  bitmap: ImageBitmap,
  width: number,
  height: number,
): Promise<Blob | null> {
  const draw = (ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D) => {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
  };
  if (typeof globalThis.OffscreenCanvas === "function") {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    draw(ctx);
    return canvas.convertToBlob({ type: "image/jpeg", quality: PHOTO_JPEG_QUALITY });
  }
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  draw(ctx);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", PHOTO_JPEG_QUALITY));
}

/**
 * What `attach` writes through: `useSync().write`, whose second argument queues the bytes with
 * the op in one transaction. (Any `(input) => Promise<Op>` still type-checks, but only a writer
 * that honours `opts.blob` keeps the bytes.)
 */
export type AttachWrite = (input: LocalWrite, opts?: WriteOptions) => Promise<Op>;

/**
 * What `attach` writes, prepared without writing it: the hash, the `attachment_link` append and
 * the bytes to queue beside it (a photo passes through `preparePhoto` first). Throws
 * `BlobTooLargeError` over `maxBytes` (the org's file limit, contracts §74.1).
 */
export async function prepareAttachment(
  input: AttachInput,
  maxBytes: number = maxFileBytes(null),
): Promise<{
  sha: string;
  write: LocalWrite;
  blob: { sha: string; mime: string; bytes: Uint8Array };
}> {
  const file = input.kind === "photo" ? await preparePhoto(input.file) : input.file;
  if (file.size > maxBytes) throw new BlobTooLargeError(file.size, maxBytes);
  const bytes = await bytesOf(file);
  const sha = await sha256Hex(bytes);
  return {
    sha,
    write: {
      entity: "attachment_link",
      kind: "append",
      payload: {
        blob_sha: sha,
        entity: input.entity,
        entity_id: input.entity_id,
        kind: input.kind,
      },
    },
    blob: { sha, mime: mimeOf(file), bytes },
  };
}

/**
 * Attaches `file` to a record: one `attachment_link` append `{ blob_sha, entity, entity_id, kind }`
 * through `write` with the bytes queued beside it (who may attach follows the parent row's
 * permissions, plan 5.11). A photo passes through `preparePhoto` first. Works offline: the result
 * is `pending: true` and the sync loop uploads the bytes after the op. Callers that also point a
 * field at the blob (an asset's `photo_blob_sha`) write that update themselves after this resolves
 * — or use `attachWith`, which writes both as one unit.
 * Throws `BlobTooLargeError` over `maxBytes` and whatever `write` throws (`OfflineLockedError`).
 */
export async function attach(
  write: AttachWrite,
  input: AttachInput,
  maxBytes: number = maxFileBytes(null),
): Promise<AttachResult> {
  const prepared = await prepareAttachment(input, maxBytes);
  const op = await write(prepared.write, { blob: prepared.blob });
  return { sha: prepared.sha, op, pending: true };
}

/** What `attachWith` writes through: `useSync().writeMany`. */
export type AttachManyWrite = (
  inputs: readonly LocalWrite[],
  opts?: WriteManyOptions,
) => Promise<Op[]>;

/**
 * Attaches `file` and writes what names it in **one** queue transaction (contracts §53: a photo or
 * signature answer — the `attachment_link` append, then `then(sha)`, with the bytes beside them),
 * so a closed tab keeps all or none. Throws like `attach`.
 */
export async function attachWith(
  writeMany: AttachManyWrite,
  input: AttachInput,
  then: (sha: string) => readonly LocalWrite[],
  maxBytes: number = maxFileBytes(null),
): Promise<{ sha: string; ops: Op[] }> {
  const prepared = await prepareAttachment(input, maxBytes);
  const ops = await writeMany([prepared.write, ...then(prepared.sha)], {
    blobs: [prepared.blob],
  });
  return { sha: prepared.sha, ops };
}

/** `attachWith` bound to the signed-in person's sync queue. */
export function useAttachWith(): (
  input: AttachInput,
  then: (sha: string) => readonly LocalWrite[],
) => Promise<{ sha: string; ops: Op[] }> {
  const sync = useSync();
  const maxBytes = useMaxFileBytes();
  return useCallback(
    (input: AttachInput, then: (sha: string) => readonly LocalWrite[]) =>
      attachWith(sync.writeMany, input, then, maxBytes),
    [sync.writeMany, maxBytes],
  );
}

export interface MarkupInput {
  entity: AttachableEntity;
  entity_id: string;
  /** The original photo the copy was drawn on (its `blob_sha`). */
  source_sha: string;
  /** The flattened JPEG. */
  file: Blob;
}

/**
 * A marked-up copy of a photo (contracts §83.1): the flattened JPEG becomes a new blob and a new
 * `attachment_link` `{ kind: photo, source_sha }` on the same record, both in **one** `writeMany`
 * — the link op and the bytes queued beside it — so a closed tab keeps all or none. The original
 * link and its bytes are untouched. Works offline like `attach`. Throws `BlobTooLargeError` over
 * `maxBytes` (the org's file limit, §74.1) and whatever `writeMany` throws.
 */
export async function attachMarkup(
  writeMany: AttachManyWrite,
  input: MarkupInput,
  maxBytes: number = maxFileBytes(null),
): Promise<{ sha: string; ops: Op[] }> {
  const prepared = await prepareAttachment(
    { entity: input.entity, entity_id: input.entity_id, kind: "photo", file: input.file },
    maxBytes,
  );
  if (prepared.sha === input.source_sha) throw new Error("the copy is the original's own bytes");
  const write: LocalWrite = {
    ...prepared.write,
    payload: { ...prepared.write.payload, source_sha: input.source_sha },
  };
  const ops = await writeMany([write], { blobs: [prepared.blob] });
  return { sha: prepared.sha, ops };
}

/** `attachMarkup` bound to the signed-in person's sync queue. */
export function useAttachMarkup(): (input: MarkupInput) => Promise<{ sha: string; ops: Op[] }> {
  const sync = useSync();
  const maxBytes = useMaxFileBytes();
  return useCallback(
    (input: MarkupInput) => attachMarkup(sync.writeMany, input, maxBytes),
    [sync.writeMany, maxBytes],
  );
}

/**
 * The bytes of a photo for the editor (contracts §83): still queued on this device → those;
 * otherwise `GET /blobs/:sha` with the bearer header (an `<img>` from another origin — the iPhone
 * app's — would taint the canvas, a fetched Blob never does). Null when neither is reachable
 * (offline and not on this device).
 */
export function usePhotoBytes(sha: string | null): {
  blob: Blob | null;
  state: "loading" | "ready" | "missing";
} {
  const sync = useOptionalSync();
  const node = sync?.node ?? null;
  const [result, setResult] = useState<{ sha: string; blob: Blob | null } | null>(null);
  useEffect(() => {
    if (!sha) return;
    let live = true;
    void (async () => {
      let blob: Blob | null = null;
      try {
        const queued = node?.pendingBlob(sha) ?? null;
        if (queued && node) {
          const bytes = await node.pendingBlobBytes(queued.actor_id, sha);
          if (bytes) blob = new Blob([bytes as BlobPart], { type: queued.mime });
        }
        if (!blob) {
          const res = await fetch(apiUrl(`/blobs/${sha}`), {
            headers: authHeaders(),
            cache: "no-store",
          });
          if (res.ok) blob = await res.blob();
        }
      } catch {
        blob = null;
      }
      if (live) setResult({ sha, blob });
    })();
    return () => {
      live = false;
    };
  }, [sha, node]);
  if (!sha) return { blob: null, state: "missing" };
  if (result?.sha !== sha) return { blob: null, state: "loading" };
  return result.blob ? { blob: result.blob, state: "ready" } : { blob: null, state: "missing" };
}

/** `attach` bound to the signed-in person's sync queue. */
export function useAttach(): (input: AttachInput) => Promise<AttachResult> {
  const sync = useSync();
  const maxBytes = useMaxFileBytes();
  return useCallback(
    (input: AttachInput) => attach(sync.write, input, maxBytes),
    [sync.write, maxBytes],
  );
}

export interface RevisionInput {
  document_id: string;
  file: Blob;
  /** Defaults to the `File`'s own name, else "document". */
  file_name?: string;
  label?: string;
  note?: string;
}

export interface RevisionResult {
  sha: string;
  /** The `document_revision` append, queued with the bytes. */
  revision: Op;
  /** The `document` update `current_revision_id = <revision>`. */
  update: Op;
  pending: true;
}

/** Longest file name a revision keeps (contracts §27). */
const FILE_NAME_MAX = 255;

function fileNameOf(input: RevisionInput): string {
  const given = input.file_name ?? (input.file as Partial<File>).name ?? "";
  const trimmed = given.trim();
  return (trimmed === "" ? "document" : trimmed).slice(0, FILE_NAME_MAX);
}

function optionalText(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

/**
 * A new revision of a document (contracts §27), like `attach` for photos: the file as it is (never
 * downscaled) is hashed, the `document_revision` append `{ document_id, blob_sha, file_name, mime,
 * size, label, note }` is written through `write` with the bytes queued beside it in the same
 * transaction (the blob queue of §23 uploads them after the push), then one `document` update
 * points `current_revision_id` at it. Works offline. The uploader keeps the file on this device
 * as "recent" so it opens offline after the queued bytes are gone. Throws `BlobTooLargeError`
 * over `maxBytes` (the org's file limit, contracts §74.1) and whatever `write` throws.
 */
export async function attachRevision(
  write: AttachWrite,
  input: RevisionInput,
  maxBytes: number = maxFileBytes(null),
): Promise<RevisionResult> {
  if (input.file.size > maxBytes) throw new BlobTooLargeError(input.file.size, maxBytes);
  const bytes = await bytesOf(input.file);
  const sha = await sha256Hex(bytes);
  const mime = mimeOf(input.file);
  const revision = await write(
    {
      entity: "document_revision",
      kind: "append",
      payload: {
        document_id: input.document_id,
        blob_sha: sha,
        file_name: fileNameOf(input),
        mime,
        size: bytes.byteLength,
        label: optionalText(input.label),
        note: optionalText(input.note),
      },
    },
    { blob: { sha, mime, bytes } },
  );
  const update = await write({
    entity: "document",
    entity_id: input.document_id,
    kind: "update",
    payload: { current_revision_id: revision.entity_id },
  });
  await docCache()
    .put(sha, new Blob([bytes as BlobPart], { type: mime }), "recent")
    .catch(() => undefined);
  return { sha, revision, update, pending: true };
}

/** `attachRevision` bound to the signed-in person's sync queue. */
export function useAttachRevision(): (input: RevisionInput) => Promise<RevisionResult> {
  const sync = useSync();
  const maxBytes = useMaxFileBytes();
  return useCallback(
    (input: RevisionInput) => attachRevision(sync.write, input, maxBytes),
    [sync.write, maxBytes],
  );
}

/**
 * Object URLs of queued bytes, shared by every component that shows the same blob and revoked
 * when the last one lets go. Keyed by hash: the same hash is the same bytes, whoever queued them.
 */
interface LocalUrl {
  users: number;
  url: string | null;
  ready: Promise<string | null>;
}

const localUrls = new Map<string, LocalUrl>();

function acquireLocalUrl(
  sha: string,
  mime: string,
  load: () => Promise<Uint8Array | null>,
): LocalUrl {
  let entry = localUrls.get(sha);
  if (!entry) {
    const created: LocalUrl = { users: 0, url: null, ready: Promise.resolve(null) };
    created.ready = load()
      .then((bytes) => {
        if (!bytes || created.users === 0 || typeof URL.createObjectURL !== "function") return null;
        created.url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
        return created.url;
      })
      .catch(() => null);
    localUrls.set(sha, created);
    entry = created;
  }
  entry.users += 1;
  return entry;
}

function releaseLocalUrl(sha: string, entry: LocalUrl): void {
  entry.users -= 1;
  if (entry.users > 0) return;
  if (localUrls.get(sha) === entry) localUrls.delete(sha);
  if (entry.url !== null) {
    URL.revokeObjectURL(entry.url);
    entry.url = null;
  }
}

/**
 * A URL an `<img>`, `<iframe>` or link can load for a blob:
 * - bytes still queued on this device for the signed-in person → a local object URL (revoked
 *   when no component uses it any more);
 * - otherwise the server URL with the session token as `?token=` (these elements cannot send
 *   headers; `GET /blobs/:sha` accepts it);
 * - null without a hash or a session — and for a moment while queued bytes are being read. The
 *   screen then shows "Photo will appear when the device is online".
 */
export function useBlobSrc(sha: string | null | undefined): string | null {
  const sync = useOptionalSync();
  const node = sync?.node ?? null;
  const queued = sha && node ? node.pendingBlob(sha) : null;
  const queuedActor = queued?.actor_id ?? null;
  const queuedMime = queued?.mime ?? null;
  const [local, setLocal] = useState<{ sha: string; url: string } | null>(null);

  useEffect(() => {
    if (!sha || !node || queuedActor === null || queuedMime === null) return;
    let live = true;
    const entry = acquireLocalUrl(sha, queuedMime, () => node.pendingBlobBytes(queuedActor, sha));
    void entry.ready.then((url) => {
      if (live && url) setLocal({ sha, url });
    });
    return () => {
      live = false;
      releaseLocalUrl(sha, entry);
      setLocal((current) => (current?.sha === sha ? null : current));
    };
  }, [sha, node, queuedActor, queuedMime]);

  if (!sha) return null;
  if (queued) {
    if (local?.sha === sha) return local.url;
    return localUrls.get(sha)?.url ?? null;
  }
  const token = getSessionToken();
  return token ? blobViewUrl(sha, token) : null;
}
