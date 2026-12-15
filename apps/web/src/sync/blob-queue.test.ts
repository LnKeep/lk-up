// @vitest-environment node
// The blob queue in the sync loop (contracts §23): a photo attached offline waits with its
// `attachment_link` op, goes after the push (HEAD first, then the chunked upload), and a failure
// backs off for that blob alone without holding back any op.

import { CipherError, MemoryClientDb, PersistentClientNode } from "@lkup/db-client";
import { mulberry32, schemaRegistry, sha256Hex, testkit } from "@lkup/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearSessionToken, setSessionToken } from "../lib/session.ts";
import { InProcessTransport } from "./in-process.ts";
import { BLOB_RETRY_MAX_MS, BLOB_RETRY_MIN_MS, blobRetryDelay, SyncLoop } from "./loop.ts";
import { HttpSyncTransport, isSyncError } from "./transport.ts";

const { actor, createStand, createTestNode, enrol, SITE_1 } = testkit;

interface Flags {
  offline: boolean;
  blobFailure: string | null;
}

async function rig(seed: number) {
  const stand = await createStand({ seed });
  const { authority, clock } = stand;
  const manager = actor(`m${seed}`, "manager", [SITE_1]);
  const technician = actor(`t${seed}`, "technician", [SITE_1]);
  const node = await PersistentClientNode.open({
    db: new MemoryClientDb(),
    policies: schemaRegistry(),
    clock,
    random: mulberry32(seed).next,
  });
  for (const who of [manager, technician]) {
    await enrol(stand, {
      ...(await createTestNode({ seed: seed + 500, actor: who, clock })),
      node_id: node.node_id,
      keys: node.keys,
    });
  }
  const flags: Flags = { offline: false, blobFailure: null };
  const transport = new InProcessTransport(authority, node.node_id, {
    personId: manager.actor_id,
    offline: () => flags.offline,
    blobFailure: () => flags.blobFailure,
  });
  await transport.pair({
    code: "x",
    node: { node_id: node.node_id, public_key: node.keys.publicKeyB64, kind: "phone" },
  });
  await node.signIn(manager.actor_id);
  const loop = new SyncLoop({
    node,
    transport,
    timerMs: 0,
    now: () => clock.now(),
    blobs: transport,
  });
  await loop.syncNow(); // bootstrap
  const wo = await node.localWrite({
    entity: "work_order",
    kind: "create",
    payload: { title: "pump", status: "open", site_id: SITE_1 },
  });
  await loop.syncNow();
  return { stand, authority, clock, node, transport, loop, flags, manager, technician, wo };
}

type Rig = Awaited<ReturnType<typeof rig>>;

function photo(n: number, seed = 1): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 13 + seed) & 0xff;
  return out;
}

/** What `attach` does: the link op and the bytes, in one write. */
async function attach(r: Rig, bytes: Uint8Array) {
  const sha = await sha256Hex(bytes);
  const op = await r.node.localWrite(
    {
      entity: "attachment_link",
      kind: "append",
      payload: { blob_sha: sha, entity: "work_order", entity_id: r.wo.entity_id, kind: "photo" },
    },
    { blob: { sha, mime: "image/jpeg", bytes } },
  );
  r.loop.touch();
  return { sha, op };
}

function linkOnServer(r: Rig, sha: string): boolean {
  return r.authority.store
    .states()
    .some((s) => s.entity === "attachment_link" && s.fields.blob_sha === sha);
}

describe("SyncLoop blob queue (§23)", () => {
  it("a photo attached offline goes after its op: HEAD, chunks, complete; the row goes", async () => {
    const r = await rig(301);
    r.flags.offline = true;
    const bytes = photo(4 * 1024 * 1024 + 1000); // two chunks: 4 MiB + the rest
    const { sha } = await attach(r, bytes);
    expect(r.loop.state.blobs).toBe(1);
    await expect(r.loop.syncNow()).rejects.toThrow("Failed to fetch");
    expect(r.transport.blobLog).toEqual([]); // nothing is tried while the push fails
    expect(r.node.pendingBlob(sha)).toMatchObject({ attempts: 0, size: bytes.byteLength });

    r.flags.offline = false;
    let linkFirst: boolean | null = null;
    const hasBlob = r.transport.hasBlob.bind(r.transport);
    r.transport.hasBlob = async (s) => {
      linkFirst ??= linkOnServer(r, s);
      return hasBlob(s);
    };
    await r.loop.syncNow();
    const outcome = await r.loop.uploadBlobs();
    expect(outcome.failed).toBe(0);
    expect(linkFirst).toBe(true); // ops first: the link was on the server before the bytes
    expect(r.transport.blobLog).toEqual([
      `HEAD ${sha}`,
      `PUT ${sha}/0`,
      `PUT ${sha}/1`,
      `POST ${sha}/complete`,
    ]);
    const stored = r.transport.blobs.get(sha);
    // (hashes, not `toEqual`: a deep compare of megabytes element by element takes seconds)
    expect(stored && (await sha256Hex(stored.bytes))).toBe(sha);
    expect(stored?.bytes.byteLength).toBe(bytes.byteLength);
    expect(stored?.mime).toBe("image/jpeg");
    expect(r.node.pendingBlobs()).toEqual([]);
    expect(await r.node.db.pendingBlobs()).toEqual([]);
    expect(r.loop.state).toMatchObject({ blobs: 0, blobError: null, pending: 0 });
  }, 20_000);

  it("a blob whose link op has not left the outbox waits for the push", async () => {
    const r = await rig(302);
    const { sha } = await attach(r, photo(100));
    // a pass outside a round (the loop was not asked to sync): the op is still pending
    expect(await r.loop.uploadBlobs()).toEqual({ uploaded: 0, present: 0, failed: 0 });
    expect(r.transport.blobLog).toEqual([]);
    await r.loop.syncNow();
    await r.loop.uploadBlobs();
    expect(r.transport.blobs.has(sha)).toBe(true);
  });

  it("skips the upload when the server already has the blob", async () => {
    const r = await rig(303);
    const bytes = photo(500, 2);
    const { sha } = await attach(r, bytes);
    r.transport.blobs.set(sha, { bytes, mime: "image/jpeg", created_by: "someone else" });
    await r.loop.syncNow();
    expect(await r.loop.uploadBlobs()).toMatchObject({ present: 1, uploaded: 0 });
    expect(r.transport.blobLog).toEqual([`HEAD ${sha}`]);
    expect(r.node.pendingBlobs()).toEqual([]);
  });

  it("a failure backs off for that blob alone and never holds back an op", async () => {
    const r = await rig(304);
    const { sha } = await attach(r, photo(200, 3));
    r.flags.blobFailure = "busy";
    await r.loop.syncNow();
    expect(await r.loop.uploadBlobs()).toMatchObject({ failed: 1 });
    expect(r.node.pendingBlob(sha)).toMatchObject({ attempts: 1, last_error: "busy" });
    expect(r.loop.state).toMatchObject({ blobs: 1, blobError: "busy", lastError: null });
    expect(linkOnServer(r, sha)).toBe(true);

    // ops keep flowing while the photo waits
    r.flags.blobFailure = null;
    const log = r.transport.blobLog.length;
    await r.node.localWrite({
      entity: "work_order",
      entity_id: r.wo.entity_id,
      kind: "update",
      payload: { priority: "high" },
    });
    await r.loop.syncNow();
    await r.loop.uploadBlobs();
    expect(r.loop.state).toMatchObject({ pending: 0, lastError: null });
    expect(r.authority.store.get("work_order", r.wo.entity_id)?.fields.priority).toBe("high");
    expect(r.transport.blobLog).toHaveLength(log); // still inside its back-off: not tried

    r.clock.advance(BLOB_RETRY_MIN_MS);
    await r.loop.syncNow();
    expect(await r.loop.uploadBlobs()).toMatchObject({ uploaded: 1, failed: 0 });
    expect(r.transport.blobs.has(sha)).toBe(true);
    expect(r.loop.state).toMatchObject({ blobs: 0, blobError: null });
  });

  it("the back-off doubles per failure up to ten minutes; retryBlobsNow clears it", async () => {
    expect(blobRetryDelay(1)).toBe(BLOB_RETRY_MIN_MS);
    expect(blobRetryDelay(2)).toBe(2 * BLOB_RETRY_MIN_MS);
    expect(blobRetryDelay(3)).toBe(4 * BLOB_RETRY_MIN_MS);
    expect(blobRetryDelay(50)).toBe(BLOB_RETRY_MAX_MS);

    const r = await rig(305);
    const { sha } = await attach(r, photo(64, 4));
    r.flags.blobFailure = "busy";
    await r.loop.syncNow();
    await r.loop.uploadBlobs();
    r.clock.advance(BLOB_RETRY_MIN_MS);
    await r.loop.uploadBlobs();
    expect(r.node.pendingBlob(sha)?.attempts).toBe(2);
    r.clock.advance(BLOB_RETRY_MIN_MS); // the second wait is twice as long
    await r.loop.uploadBlobs();
    expect(r.node.pendingBlob(sha)?.attempts).toBe(2);
    r.flags.blobFailure = null;
    r.loop.retryBlobsNow();
    await r.loop.uploadBlobs();
    expect(r.node.pendingBlob(sha)).toBeNull();
  });

  it("bytes that cannot be decrypted are counted as unreadable and kept", async () => {
    const r = await rig(306);
    const { sha } = await attach(r, photo(64, 5));
    const spy = vi
      .spyOn(r.node, "pendingBlobBytes")
      .mockRejectedValue(new CipherError("decryption failed"));
    await r.loop.syncNow();
    await r.loop.uploadBlobs();
    expect(r.node.pendingBlob(sha)).toMatchObject({ attempts: 1, last_error: "unreadable" });
    expect(r.transport.blobLog).toEqual([`HEAD ${sha}`]);
    spy.mockRestore();
  });

  it("a sealed person's photos wait for them: the next person never uploads them", async () => {
    const r = await rig(307);
    r.flags.offline = true;
    const { sha } = await attach(r, photo(300, 6));
    await r.node.signOut("keep");
    r.flags.offline = false;
    r.authority.bindNode(r.node.node_id, r.technician.actor_id);
    await r.node.signIn(r.technician.actor_id);
    r.loop.touch();
    expect(r.loop.state.blobs).toBe(0);
    await r.loop.syncNow();
    await r.loop.uploadBlobs();
    expect(r.transport.blobLog).toEqual([]);
    expect(await r.node.db.pendingBlobs()).toHaveLength(1);

    // the manager returns: the op goes, then the photo
    await r.node.signOut("keep");
    r.authority.bindNode(r.node.node_id, r.manager.actor_id);
    await r.node.signIn(r.manager.actor_id);
    await r.loop.syncNow();
    await r.loop.uploadBlobs();
    expect(linkOnServer(r, sha)).toBe(true);
    expect(r.transport.blobs.has(sha)).toBe(true);
    expect(r.node.pendingBlobs()).toEqual([]);
  });
});

describe("HttpSyncTransport blob endpoints (§2.2)", () => {
  afterEach(() => {
    clearSessionToken();
  });

  interface Sent {
    method: string;
    url: string;
    headers: Record<string, string>;
    body: unknown;
  }

  /** `apiUrl()` is relative without a configured server: keep the path from `/blobs` on. */
  const pathOf = (url: string) => url.slice(url.indexOf("/blobs/"));

  function fake(respond: (call: Sent) => Response) {
    const calls: Sent[] = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ]),
      );
      const call: Sent = {
        method: init?.method ?? "GET",
        url: String(input),
        headers,
        body: init?.body,
      };
      calls.push(call);
      return respond(call);
    });
    return {
      calls,
      transport: new HttpSyncTransport({ fetch: fetchFn as unknown as typeof fetch }),
    };
  }

  it("hasBlob: 200 yes, 404 no, anything else is an error", async () => {
    setSessionToken("tok");
    let status = 200;
    const { calls, transport } = fake(() => new Response(null, { status }));
    expect(await transport.hasBlob("ab")).toBe(true);
    expect(calls[0]).toMatchObject({ method: "HEAD" });
    expect(calls[0]?.url.endsWith("/blobs/ab")).toBe(true);
    expect(calls[0]?.headers.authorization).toBe("Bearer tok");
    status = 404;
    expect(await transport.hasBlob("ab")).toBe(false);
    status = 503;
    const err = await transport.hasBlob("ab").catch((e: unknown) => e);
    expect(isSyncError(err) && err.status).toBe(503);
  });

  it("putBlob: 4 MiB chunks in order, then complete with size and mime", async () => {
    setSessionToken("tok");
    const { calls, transport } = fake(() => new Response("{}", { status: 200 }));
    const bytes = new Uint8Array(5 * 1024 * 1024);
    await transport.putBlob("cd", bytes, "image/jpeg");
    expect(calls.map((c) => `${c.method} ${pathOf(c.url)}`)).toEqual([
      "PUT /blobs/cd/chunks/0",
      "PUT /blobs/cd/chunks/1",
      "POST /blobs/cd/complete",
    ]);
    const sizes = calls.slice(0, 2).map((c) => (c.body as Uint8Array).byteLength);
    expect(sizes).toEqual([4 * 1024 * 1024, 1024 * 1024]);
    expect(calls[0]?.headers["content-type"]).toBe("application/octet-stream");
    expect(JSON.parse(String(calls[2]?.body))).toEqual({
      size: 5 * 1024 * 1024,
      mime: "image/jpeg",
    });
    for (const c of calls) expect(c.headers.authorization).toBe("Bearer tok");
  });

  it("putBlob: an empty file is one empty chunk; the server's refusal carries its code", async () => {
    setSessionToken("tok");
    const { calls, transport } = fake((c) =>
      c.url.endsWith("/complete")
        ? new Response(JSON.stringify({ error: "hash_mismatch" }), { status: 409 })
        : new Response("{}", { status: 200 }),
    );
    const err = await transport.putBlob("ef", new Uint8Array(0), "text/plain").catch((e) => e);
    expect(calls.map((c) => pathOf(c.url))).toEqual(["/blobs/ef/chunks/0", "/blobs/ef/complete"]);
    expect(isSyncError(err, "hash_mismatch")).toBe(true);
  });
});
