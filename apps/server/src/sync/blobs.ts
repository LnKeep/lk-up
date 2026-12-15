// Content-addressed blob storage (plan 5.2, 5.11; contracts §2.2): chunks of at most 4 MiB land in
// `blobs/tmp/<sha>/<index>`, `complete` concatenates them in index order while hashing, verifies the
// SHA-256 and moves the file to `blobs/<sha[0..2]>/<sha>`. Bytes arrive after the ops that
// reference them ("operations first, then blobs").

import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { FILE_MB_BYTES, MAX_FILE_BYTES_CAP, type SqliteDriver } from "@lkup/schema";

export const MAX_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * Contracts §74.1: Bun's `maxRequestBodySize` (default 128 MiB, server-wide — Bun has no per-route
 * limit). The blob upload is chunked (`MAX_CHUNK_BYTES` per request) and never comes near it; the
 * restricted upload is one multipart request, so the server allows the 200 MB cap plus room for
 * the multipart fields. Every other route stays at `DEFAULT_BODY_MAX` (`bodyCap` in `app.ts`).
 */
export const REQUEST_BODY_MAX = MAX_FILE_BYTES_CAP + 1024 * 1024;
/** What Bun allowed every route before §74: a declared body above it is `413 too_large`. */
export const DEFAULT_BODY_MAX = 128 * 1024 * 1024;
/**
 * The routes that may carry a whole file in one request (the restricted uploads, contracts §50, and
 * a device's PLC program or HMI export, contracts §152).
 */
export function isFileUploadPath(method: string, path: string): boolean {
  return (
    method === "POST" &&
    (path === "/api/admin/documents" ||
      path === "/api/lk/v1/files" ||
      /^\/api\/admin\/documents\/[^/]+\/revisions$/.test(path))
  );
}
export const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface BlobRow {
  sha256: string;
  size: number;
  mime: string;
  created_at: number;
  created_by: string;
}

export type CompleteResult =
  | { ok: true; size: number; existed: boolean }
  | { ok: false; error: "no_chunks" | "hash_mismatch" | "size_mismatch" | "too_large" }
  | { ok: false; error: "chunk_missing"; index: number };

export class BlobStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
    mkdirSync(join(root, "tmp"), { recursive: true });
  }

  finalPath(sha: string): string {
    return join(this.root, sha.slice(0, 2), sha);
  }

  tmpDir(sha: string): string {
    return join(this.root, "tmp", sha);
  }

  has(sha: string): boolean {
    return existsSync(this.finalPath(sha));
  }

  writeChunk(sha: string, index: number, bytes: Uint8Array): void {
    const dir = this.tmpDir(sha);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, String(index)), bytes);
  }

  /**
   * Concatenates the chunks, verifies size and hash, and files the blob. Removes the chunks.
   * Chunks of more than `maxBytes` together (contracts §74.1: the org's `maxFileBytes`, never
   * above the 200 MB cap) are `too_large` and dropped before a byte is read.
   */
  async complete(
    sha: string,
    size: number,
    maxBytes: number = MAX_FILE_BYTES_CAP,
  ): Promise<CompleteResult> {
    const limit = Math.min(maxBytes, MAX_FILE_BYTES_CAP);
    const dir = this.tmpDir(sha);
    if (this.has(sha)) {
      rmSync(dir, { recursive: true, force: true });
      return { ok: true, size: statSync(this.finalPath(sha)).size, existed: true };
    }
    if (!existsSync(dir)) return { ok: false, error: "no_chunks" };
    const indexes = readdirSync(dir)
      .filter((name) => /^\d+$/.test(name))
      .map(Number)
      .sort((a, b) => a - b);
    if (indexes.length === 0) return { ok: false, error: "no_chunks" };
    for (let i = 0; i < indexes.length; i++) {
      if (indexes[i] !== i) return { ok: false, error: "chunk_missing", index: i };
    }
    let total = 0;
    for (const i of indexes) total += statSync(join(dir, String(i))).size;
    if (total > limit) {
      rmSync(dir, { recursive: true, force: true });
      return { ok: false, error: "too_large" };
    }
    if (total !== size) return { ok: false, error: "size_mismatch" };

    const final = this.finalPath(sha);
    mkdirSync(join(this.root, sha.slice(0, 2)), { recursive: true });
    const partial = `${final}.part`;
    const hash = createHash("sha256");
    const { createWriteStream } = await import("node:fs");
    const out = createWriteStream(partial);
    try {
      for (const i of indexes) {
        for await (const chunk of createReadStream(join(dir, String(i)))) {
          const bytes = chunk as Buffer;
          hash.update(bytes);
          if (!out.write(bytes)) {
            await new Promise<void>((resolve) => out.once("drain", () => resolve()));
          }
        }
      }
      await new Promise<void>((resolve, reject) => {
        out.once("error", reject);
        out.end(() => resolve());
      });
    } catch (err) {
      out.destroy();
      rmSync(partial, { force: true });
      throw err;
    }
    if (hash.digest("hex") !== sha) {
      rmSync(partial, { force: true });
      rmSync(dir, { recursive: true, force: true });
      return { ok: false, error: "hash_mismatch" };
    }
    renameSync(partial, final);
    rmSync(dir, { recursive: true, force: true });
    return { ok: true, size: total, existed: false };
  }

  /**
   * The first `length` bytes of the blob: the filed file when it exists, else the first uploaded
   * chunk (what `complete` is about to concatenate); null when neither is there. Contracts §161.3:
   * the header a voice note's type is read from, before anything is filed.
   */
  head(sha: string, length: number): Uint8Array | null {
    const path = existsSync(this.finalPath(sha))
      ? this.finalPath(sha)
      : join(this.tmpDir(sha), "0");
    if (!existsSync(path)) return null;
    const fd = openSync(path, "r");
    try {
      const buffer = new Uint8Array(length);
      const read = readSync(fd, buffer, 0, length, 0);
      return buffer.subarray(0, read);
    } finally {
      closeSync(fd);
    }
  }

  /** Removes the uploaded chunks of a blob that will not be filed (never the filed blob). */
  dropChunks(sha: string): void {
    rmSync(this.tmpDir(sha), { recursive: true, force: true });
  }

  /** The stored bytes as a web stream, with the size, or null when absent. */
  open(sha: string): { size: number; stream: ReadableStream<Uint8Array> } | null {
    const path = this.finalPath(sha);
    if (!existsSync(path)) return null;
    const size = statSync(path).size;
    const stream = Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
    return { size, stream };
  }
}

export function getBlobRow(db: SqliteDriver, sha: string): BlobRow | undefined {
  return db.get<BlobRow>("SELECT * FROM blobs WHERE sha256 = $sha", { sha });
}

export function insertBlobRow(db: SqliteDriver, row: BlobRow): void {
  db.run(
    "INSERT OR IGNORE INTO blobs (sha256, size, mime, created_at, created_by) VALUES ($sha256, $size, $mime, $created_at, $created_by)",
    { ...row },
  );
}

/** Contracts §66.1, §66.6–66.7: the types an organization's logo may have. */
export const LOGO_TYPES = ["image/png", "image/jpeg"] as const;
export type LogoType = (typeof LOGO_TYPES)[number];

/** The logo file the server can hand out: its sha, stored type and size. */
export interface LogoFile {
  sha: string;
  mime: LogoType;
  size: number;
}

/**
 * The logo blob `sha` (the live org's `settings.logo_sha`, contracts §66.6–66.7) when the server
 * holds its bytes and its stored type is PNG or JPEG; null otherwise (no logo, the blob not yet
 * uploaded, or any other type).
 */
export function logoFileOf(
  db: SqliteDriver,
  store: BlobStore,
  sha: string | null,
): LogoFile | null {
  if (!sha || !SHA256_HEX.test(sha)) return null;
  const row = getBlobRow(db, sha);
  if (!row || !(LOGO_TYPES as readonly string[]).includes(row.mime)) return null;
  if (!store.has(sha)) return null;
  try {
    return { sha, mime: row.mime as LogoType, size: statSync(store.finalPath(sha)).size };
  } catch {
    return null;
  }
}

/** The body of a `413 too_large` (contracts §74.1): the limit in whole MB for the message. */
export function tooLargeBody(maxBytes: number): { error: "too_large"; max_mb: number } {
  return { error: "too_large", max_mb: Math.floor(maxBytes / FILE_MB_BYTES) };
}

/** Reads a request body of at most `limit` bytes; null when it is larger. */
export async function readBodyCapped(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}
