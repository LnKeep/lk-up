// Derived ids (contracts §24, §38, §48): an id the server decides once and for all from a key, so
// a replay, a restart or a second runner proposes the very same op and the authority never logs
// it twice — and a device that knows the key finds the record the moment it arrives. The ULID's
// time part is the moment the record belongs to; its random part comes from the SHA-256 of the
// key. The server hashes synchronously (node's `createHash`) and calls `derivedUlidOf`; the web
// app hashes with WebCrypto through `derivedUlid`.

import { ulid } from "./ulid.ts";

/** The ULID of `timeMs` whose random part is read from `digest` (its first 16 bytes count). */
export function derivedUlidOf(timeMs: number, digest: Uint8Array): string {
  let i = 0;
  return ulid(Math.max(0, Math.floor(timeMs)), () => (digest[i++] ?? 0) / 256);
}

/** `derivedUlidOf` over the SHA-256 of `key` (WebCrypto). */
export async function derivedUlid(timeMs: number, key: string): Promise<string> {
  const bytes = new TextEncoder().encode(key);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return derivedUlidOf(timeMs, new Uint8Array(digest));
}

/**
 * The key of the corrective work order the server creates for one checklist answer — a reading
 * out of its limits (contracts §38) or a Fail on an item that asks for one (§48): the answer's
 * work order, item and op id, and (contracts §62.4) the asset of a round the answer is for. The
 * main asset (`assetKey` null) keeps the key it had before rounds, so old answers keep their
 * corrective work orders. Its id is `derivedUlid(answer.at, key)`.
 */
export function correctiveWorkOrderKey(
  workOrderId: string,
  itemId: string,
  resultOpId: string,
  assetKey: string | null = null,
): string {
  return assetKey === null
    ? `ool|${workOrderId}|${itemId}|${resultOpId}|work_order`
    : `ool|${workOrderId}|${itemId}|${resultOpId}|${assetKey}|work_order`;
}

/** The id of the corrective work order for the answer `resultOpId` written at `at` (unix ms). */
export function correctiveWorkOrderId(
  workOrderId: string,
  itemId: string,
  resultOpId: string,
  at: number,
  assetKey: string | null = null,
): Promise<string> {
  return derivedUlid(at, correctiveWorkOrderKey(workOrderId, itemId, resultOpId, assetKey));
}
