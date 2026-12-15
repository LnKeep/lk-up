// An idle SSE stream on Bun's real socket (contracts §132). `Bun.serve` closes a connection that has
// had no byte for `idleTimeout` seconds (default 10, with "request timed out after 10 seconds" in the
// log); a stream is quiet between its keep-alive comments, which come every 25 s, so with the
// default every idle stream was reset after ten seconds. This script serves the real app with the
// server's own `SERVER_IDLE_TIMEOUT_S`, a keep-alive period of 12 s (longer than Bun's default, so
// the old setting would fail here) and expects the first frame at once, then the `: keep-alive`
// comment after about 12 s on the same, still open, connection. Contracts §174: the notification
// stream (`GET /api/notify/stream`) is held open beside it, the same way: `ready` at once, the
// keep-alive after about 12 s, and `Cache-Control: no-store` on the real socket.
// `sync/sse-idle-under-bun.test.ts` runs it from vitest (`bun` must be on the PATH).
//
//   bun apps/server/scripts/sse-idle-under-bun.ts
//
// Exit code is non-zero on any failure.

import assert from "node:assert/strict";
import { createApp } from "../src/app.ts";
import { createTestServer, FIRST_INVITE, pairClient } from "../src/sync/testkit.ts";
import { SERVER_IDLE_TIMEOUT_S } from "../src/timeouts.ts";

if (typeof Bun === "undefined") {
  console.error("sse-idle-under-bun.ts must run under bun");
  process.exit(2);
}

const KEEP_ALIVE_MS = 12_000;
assert.ok(
  SERVER_IDLE_TIMEOUT_S * 1000 > KEEP_ALIVE_MS,
  "the idle timeout must be longer than the keep-alive this script uses",
);

const s = await createTestServer();
const app = createApp({
  version: "0.0.0-sse-idle",
  schemaVersion: 1,
  instanceId: s.instanceId,
  epoch: () => s.runtime.epoch,
  fingerprint: "sha256:sse-idle",
  mode: "authority",
  web: null,
  sync: s.runtime,
  sseKeepAliveMs: KEEP_ALIVE_MS,
});
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: app.fetch,
  idleTimeout: SERVER_IDLE_TIMEOUT_S,
});
try {
  const admin = await pairClient(s, FIRST_INVITE);

  /** Holds one stream open and returns when its first frame and its keep-alive came (ms from the start). */
  async function hold(path: string, firstFrame: string) {
    const started = Date.now();
    const res = await fetch(`http://127.0.0.1:${server.port}${path}`);
    assert.equal(res.status, 200, path);
    assert.ok(res.body, `${path}: the stream has a body`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let firstAt = -1;
    let keepAliveAt = -1;
    const deadline = started + KEEP_ALIVE_MS + 8_000;
    while (keepAliveAt < 0) {
      const left = deadline - Date.now();
      assert.ok(left > 0, `${path}: no keep-alive comment in time; got ${JSON.stringify(text)}`);
      const next = await Promise.race([
        reader.read(),
        Bun.sleep(left).then(() => "timeout" as const),
      ]);
      assert.notEqual(
        next,
        "timeout",
        `${path}: no keep-alive comment in time; got ${JSON.stringify(text)}`,
      );
      if (next === "timeout") break;
      assert.equal(
        next.done,
        false,
        `${path}: the stream was closed after ${Date.now() - started} ms`,
      );
      text += decoder.decode(next.value, { stream: true });
      if (firstAt < 0 && text.includes(firstFrame)) firstAt = Date.now() - started;
      if (text.includes(": keep-alive")) keepAliveAt = Date.now() - started;
    }
    assert.ok(firstAt >= 0 && firstAt < 2_000, `${path}: the first frame took ${firstAt} ms`);
    assert.ok(
      keepAliveAt >= KEEP_ALIVE_MS - 500,
      `${path}: the keep-alive came early: ${keepAliveAt} ms`,
    );
    console.log(
      `${path.split("?")[0]}: first frame at ${firstAt} ms, keep-alive at ${keepAliveAt} ms on the same connection`,
    );
    await reader.cancel();
    return res;
  }

  const [sync, notify] = await Promise.all([
    hold(`/sync/sse?token=${admin.token}`, '"type":"seq"'),
    hold(`/api/notify/stream?token=${admin.token}`, "event: ready"),
  ]);
  assert.match(sync.headers.get("content-type") ?? "", /^text\/event-stream/);
  assert.match(notify.headers.get("content-type") ?? "", /^text\/event-stream/);
  assert.equal(notify.headers.get("cache-control"), "no-store");
  console.log(`OK: sse idle under bun ${Bun.version}`);
} finally {
  server.stop(true);
  s.destroy();
}
process.exit(0);
