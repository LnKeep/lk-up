// Sync smoke against a running server (Bun): pair a node with real Ed25519 keys, push one work
// order through `ClientNode`, pull it back with its receipt, open the WebSocket feed, print a
// Cyrillic work order's sheet (fonts embedded in the compiled binary), and read the notification
// stream (contracts §174) the way `curl -N` does: a second person, with the phone token (`lkup_…`,
// scope `notify`) their app mints, receives the frame of a work order the admin assigns to them, and a
// reconnect with `Last-Event-ID` gets the later frame before `ready`; their session reads the same
// stream, the token only through the header, and a revoked token is 410. Then the push relay
// (contracts §179): a fake relay on 127.0.0.1 is set by the administrator, the technician registers
// a fake iOS token; while their stream is open and acknowledging the fake relay hears nothing for
// 12 s, and once the stream is closed the next work order reaches it once, within 2 s, with the
// frame's words.
//
//   bun apps/server/scripts/smoke-sync.ts https://127.0.0.1:8420 AAAA-BBBB
//
// TLS verification is off (local CA). Exit code is non-zero on any failure.

import { readFileSync } from "node:fs";
import { ClientNode, generateKeyPair, schemaRegistry, ulid } from "@lkup/sync";
import { PDFDict, PDFDocument, PDFName } from "pdf-lib";

const [url, code] = process.argv.slice(2);
if (!url || !code) {
  console.error("usage: smoke-sync.ts <server url> <invite code>");
  process.exit(2);
}
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
// Contracts §7: every client request declares its version; this script is the repo's own.
const CLIENT_VERSION = readFileSync(new URL("../../../VERSION", import.meta.url), "utf8").trim();

const fail = (message: string): never => {
  console.error(`smoke-sync FAILED: ${message}`);
  process.exit(1);
};

async function json<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) fail(`${what}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

const keys = await generateKeyPair();
const node = new ClientNode({
  node_id: ulid(Date.now(), Math.random),
  keys,
  policies: schemaRegistry(),
});

const pair = await json<{ token: string; person_id: string; site_ids: string[]; epoch: string }>(
  await fetch(`${url}/api/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Lkup-Client": CLIENT_VERSION },
    body: JSON.stringify({
      code,
      node: {
        node_id: node.node_id,
        public_key: keys.publicKeyB64,
        kind: "station",
        label: "smoke",
      },
    }),
  }),
  "pair",
);
node.signIn(pair.person_id);
const headers = {
  Authorization: `Bearer ${pair.token}`,
  "Content-Type": "application/json",
  "X-Lkup-Client": CLIENT_VERSION,
};
console.log(`paired node ${node.node_id} as person ${pair.person_id}, epoch ${pair.epoch}`);
// The session token is what the admin curls of docs/NEXT_SESSION.md use (people, invites).
console.log(`session token ${pair.token}`);

const boot = await json<Parameters<ClientNode["applyBootstrap"]>[0]>(
  await fetch(`${url}/sync/bootstrap`, { headers }),
  "bootstrap",
);
node.applyBootstrap(boot);
const site = pair.site_ids[0] ?? fail("the session has no site");
const wo = await node.localWrite({
  entity: "work_order",
  kind: "create",
  payload: {
    site_id: site,
    title: "Smoke test",
    type: "corrective",
    status: "open",
    priority: "low",
  },
});
const push = await json<{ accepted: string[]; rejected: { reason: string }[]; seq_high: number }>(
  await fetch(`${url}/sync/push`, {
    method: "POST",
    headers,
    body: JSON.stringify({ epoch: node.epoch, ops: node.pendingOps() }),
  }),
  "push",
);
if (!push.accepted.includes(wo.op_id)) fail(`push rejected: ${JSON.stringify(push.rejected)}`);
console.log(`pushed ${wo.op_id}, seq_high ${push.seq_high}`);

const pull = await json<Parameters<ClientNode["applyPull"]>[0]>(
  await fetch(`${url}/sync/pull?since=${node.confirmed_seq}&cursor=${node.cursor}`, { headers }),
  "pull",
);
const receipt = pull.receipts.find((r) => r.op_id === wo.op_id) ?? fail("no receipt in the pull");
const health = await json<{ fingerprint: string; seq_high: number }>(
  await fetch(`${url}/api/health`),
  "health",
);
if (receipt.server_seq !== health.seq_high) fail("receipt seq differs from health seq_high");
const applied = node.applyPull(pull);
if (!applied.applied || node.pendingOps().length !== 0) fail("the op did not leave the outbox");
const number = node.get("work_order", wo.entity_id)?.fields.number;
console.log(
  `pulled receipt #${receipt.server_seq} (${receipt.result.status}), number ${String(number)}`,
);

// Idempotency: the same push again returns the original receipt, nothing is committed twice.
const again = await json<{ receipts: { op_id: string; sig: string }[]; seq_high: number }>(
  await fetch(`${url}/sync/push`, {
    method: "POST",
    headers,
    body: JSON.stringify({ epoch: node.epoch, ops: [wo] }),
  }),
  "push (retry)",
);
const same = again.receipts.find((r) => r.op_id === wo.op_id);
if (!same || same.sig !== receipt.sig || again.seq_high !== health.seq_high) {
  fail("a retried push did not return the original receipt");
}
console.log("retry returned the original receipt");

const wsUrl = `${url.replace(/^http/, "ws")}/sync/ws?token=${pair.token}&v=${CLIENT_VERSION}`;
const frame = await new Promise<string>((resolve, reject) => {
  const ws = new WebSocket(wsUrl, { tls: { rejectUnauthorized: false } } as never);
  const timer = setTimeout(() => reject(new Error("no frame within 5 s")), 5000);
  ws.onmessage = (evt) => {
    clearTimeout(timer);
    resolve(String(evt.data));
    ws.close();
  };
  ws.onerror = (evt) =>
    reject(new Error(`websocket error: ${String((evt as ErrorEvent).message)}`));
}).catch((err: Error) => fail(err.message));
const parsed = JSON.parse(frame) as { type: string; seq_high: number };
if (parsed.type !== "seq" || parsed.seq_high !== health.seq_high)
  fail(`unexpected ws frame ${frame}`);
console.log(`websocket frame ${frame}`);

// A work order whose title is Cyrillic, as a sheet from the COMPILED binary (contracts §66.9): the
// font files are embedded in the executable (`/$bunfs`), which no test from source reads, and the
// sheet must carry them. A Helvetica-only sheet would print «?» for these letters.
const cyrillic = await node.localWrite({
  entity: "work_order",
  kind: "create",
  payload: {
    site_id: site,
    title: "Насос №2 — Олена",
    type: "corrective",
    status: "open",
    priority: "low",
  },
});
const second = await json<{ accepted: string[]; rejected: { reason: string }[] }>(
  await fetch(`${url}/sync/push`, {
    method: "POST",
    headers,
    body: JSON.stringify({ epoch: node.epoch, ops: node.pendingOps() }),
  }),
  "push (Cyrillic)",
);
if (!second.accepted.includes(cyrillic.op_id))
  fail(`push rejected: ${JSON.stringify(second.rejected)}`);
const sheet = await fetch(`${url}/api/work-orders/${cyrillic.entity_id}/pdf`, { headers });
if (sheet.status !== 200) fail(`sheet: ${sheet.status} ${await sheet.text()}`);
const sheetBytes = new Uint8Array(await sheet.arrayBuffer());
if (new TextDecoder().decode(sheetBytes.slice(0, 5)) !== "%PDF-") fail("the sheet is not a PDF");
const sheetDoc = await PDFDocument.load(sheetBytes);
let fontFiles = 0;
for (const [, object] of sheetDoc.context.enumerateIndirectObjects()) {
  if (object instanceof PDFDict && object.has(PDFName.of("FontFile2"))) fontFiles += 1;
}
if (fontFiles < 1) fail("the Cyrillic sheet embeds no font file");
console.log(`Cyrillic sheet: ${sheetBytes.byteLength} bytes, ${fontFiles} embedded font file(s)`);
// Contracts §174: the notification stream, read as `curl -N -H "Authorization: Bearer …"
// <url>/api/notify/stream` reads it. The admin adds a technician, pairs them, and assigns work
// orders to them; the stream must carry each work order within two seconds — read with the phone
// token the technician's app mints (part 1b; part 1a read it with their session).
const person = await json<{ person_id: string }>(
  await fetch(`${url}/api/admin/people`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Smoke Tech", role: "technician", site_id: site }),
  }),
  "create the technician",
);
const invite = await json<{ code: string }>(
  await fetch(`${url}/api/admin/invites`, {
    method: "POST",
    headers,
    body: JSON.stringify({ person_id: person.person_id }),
  }),
  "invite the technician",
);
const techKeys = await generateKeyPair();
const techNode = new ClientNode({
  node_id: ulid(Date.now(), Math.random),
  keys: techKeys,
  policies: schemaRegistry(),
});
const tech = await json<{ token: string; person_id: string }>(
  await fetch(`${url}/api/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Lkup-Client": CLIENT_VERSION },
    body: JSON.stringify({
      code: invite.code,
      node: {
        node_id: techNode.node_id,
        public_key: techKeys.publicKeyB64,
        kind: "phone",
        label: "smoke phone",
      },
    }),
  }),
  "pair the technician",
);
// the app mints its device's phone token once: `lkup_…`, shown in the answer and nowhere else
const minted = await fetch(`${url}/api/session/notifications/phone-token`, {
  method: "POST",
  headers: { Authorization: `Bearer ${tech.token}`, "X-Lkup-Client": CLIENT_VERSION },
});
if (minted.status !== 201) fail(`phone token: ${minted.status} ${await minted.text()}`);
if (minted.headers.get("cache-control") !== "no-store") fail("phone token: not no-store");
const phoneToken = ((await minted.json()) as { token?: string }).token ?? "";
if (!/^lkup_[A-Za-z0-9_-]{43}$/.test(phoneToken)) fail("phone token: not an lkup_ secret");
console.log("phone token: minted");

const streamHeaders = (token: string, extra: Record<string, string> = {}) => ({
  Authorization: `Bearer ${token}`,
  "X-Lkup-Client": CLIENT_VERSION,
  ...extra,
});

/** An open stream, read the way `curl -N` prints it: `until` keeps what came before. */
async function openStream(token: string, extra: Record<string, string> = {}) {
  const ctl = new AbortController();
  const res = await fetch(`${url}/api/notify/stream`, {
    headers: streamHeaders(token, extra),
    signal: ctl.signal,
  });
  if (res.status !== 200) fail(`stream: ${res.status} ${await res.text()}`);
  const reader = res.body?.getReader() ?? fail("stream: no body");
  const decoder = new TextDecoder();
  let text = "";
  return {
    async until(done: (text: string) => boolean, ms: number, what: string): Promise<string> {
      const deadline = Date.now() + ms;
      while (!done(text)) {
        const left = deadline - Date.now();
        if (left <= 0) fail(`${what}: not in ${ms} ms, got ${JSON.stringify(text)}`);
        const next = await Promise.race([
          reader.read(),
          new Promise<"late">((resolve) => setTimeout(() => resolve("late"), left)),
        ]);
        if (next === "late") fail(`${what}: not in ${ms} ms, got ${JSON.stringify(text)}`);
        else if (next.done) fail(`${what}: the stream ended, got ${JSON.stringify(text)}`);
        else text += decoder.decode(next.value, { stream: true });
      }
      return text;
    },
    cancel: async () => {
      ctl.abort();
      await reader.cancel().catch(() => undefined);
    },
  };
}

async function assignToTech(title: string): Promise<string> {
  const op = await node.localWrite({
    entity: "work_order",
    kind: "create",
    payload: {
      site_id: site,
      title,
      type: "corrective",
      status: "open",
      priority: "low",
      assignee_id: tech.person_id,
    },
  });
  const pushed = await json<{ accepted: string[]; rejected: { reason: string }[] }>(
    await fetch(`${url}/sync/push`, {
      method: "POST",
      headers,
      body: JSON.stringify({ epoch: node.epoch, ops: [op] }),
    }),
    `push (${title})`,
  );
  if (!pushed.accepted.includes(op.op_id))
    fail(`push rejected: ${JSON.stringify(pushed.rejected)}`);
  return op.entity_id;
}

const firstFrameId = (text: string): string | undefined => /^id: (\S+)$/m.exec(text)?.[1];
const ids = (text: string): string[] => [...text.matchAll(/^id: (\S+)$/gm)].map((m) => m[1] ?? "");

// the stream is open (and `ready`) first; the work order arrives on it
const live = await openStream(phoneToken);
const ready = await live.until((t) => t.includes("event: ready"), 2000, "stream ready");
if (!ready.includes('"backlog":0')) fail(`unexpected backlog: ${JSON.stringify(ready)}`);
const woA = await assignToTech("Smoke stream A");
const framed = await live.until(
  (t) => /event: notification\ndata: .*\n\n/.test(t),
  2000,
  "frame of work order A",
);
const idA = firstFrameId(framed) ?? fail(`no id in ${JSON.stringify(framed)}`);
if (!framed.includes('"kind":"wo_assigned"') || !framed.includes(`/work-orders/${woA}`)) {
  fail(`unexpected frame ${JSON.stringify(framed)}`);
}
console.log(`stream: frame ${idA} for work order ${woA}`);

// a later work order: its frame arrives on the open stream, so the notification is committed; the
// client then goes away without having kept it, and a reconnect from the earlier frame gets it
// before `ready`
const woB = await assignToTech("Smoke stream B");
const framedB = await live.until(
  (t) => t.includes(`/work-orders/${woB}`),
  2000,
  "frame of work order B",
);
await live.cancel();
const idB =
  ids(framedB).find((id) => id !== idA) ?? fail(`no second id in ${JSON.stringify(framedB)}`);
const back = await openStream(phoneToken, { "Last-Event-ID": idA });
const resumed = await back.until((t) => t.includes("event: ready"), 2000, "resume");
await back.cancel();
const resumedIds = ids(resumed);
if (resumedIds.length !== 1 || resumedIds[0] !== idB || !resumed.includes(`/work-orders/${woB}`)) {
  fail(`unexpected resume ${JSON.stringify(resumed)}`);
}
if (resumed.indexOf("event: notification") > resumed.indexOf("event: ready")) {
  fail(`ready came before the frame: ${JSON.stringify(resumed)}`);
}
console.log(`stream: resumed from ${idA}, got ${resumedIds[0]} before ready`);

// the technician's own session reads the same stream; the token is no query parameter
const viaSession = await openStream(tech.token, { "Last-Event-ID": idA });
const sessionText = await viaSession.until((t) => t.includes("event: ready"), 2000, "session");
await viaSession.cancel();
if (!sessionText.includes(`/work-orders/${woB}`)) {
  fail(`the session's stream lacks the later frame: ${JSON.stringify(sessionText)}`);
}
const inQuery = await fetch(`${url}/api/notify/stream?token=${phoneToken}`, {
  headers: { "X-Lkup-Client": CLIENT_VERSION },
});
if (inQuery.status !== 401) fail(`?token=lkup_… answered ${inQuery.status}, not 401`);
console.log("stream: the session reads it too; the token in a query string is refused");

// another person's session reads none of it
const mine = await openStream(pair.token, { "Last-Event-ID": idA });
const others = await mine.until((t) => t.includes("event: ready"), 2000, "the admin's stream");
await mine.cancel();
if (others.includes(idA) || others.includes(resumedIds[0] ?? "x")) {
  fail(`the admin's stream carries a technician's frame: ${JSON.stringify(others)}`);
}
console.log("stream: another person's session reads none of it");

// Contracts §179: the push relay. A fake relay on the loopback (an `http://` address is allowed to a
// loopback host only), set by the administrator; the technician's phone registers a fake iOS token.
const RELAY_KEY = `lkrelay_abcdefghijklmnop.${"A".repeat(43)}`;
const FAKE_IOS_TOKEN = "ab".repeat(32);
const relayHits: Array<Record<string, unknown>> = [];
const relayServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.headers.get("authorization") !== `Bearer ${RELAY_KEY}`) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    if (path === "/v1/check") {
      return Response.json({ kid: "abcdefghijklmnop", platforms: ["ios", "android"] });
    }
    if (path === "/v1/push" && req.method === "POST") {
      relayHits.push((await req.json()) as Record<string, unknown>);
      return Response.json({ result: "ok" });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  },
});
const relayUrl = `http://127.0.0.1:${relayServer.port}`;
const setRelay = await json<{ state: string; key_id: string }>(
  await fetch(`${url}/api/admin/push-relay`, {
    method: "POST",
    headers,
    body: JSON.stringify({ url: relayUrl, key: RELAY_KEY }),
  }),
  "set the push relay",
);
if (setRelay.state !== "ok" || setRelay.key_id !== "abcdefghijklmnop") {
  fail(`unexpected relay view ${JSON.stringify(setRelay)}`);
}
const techHeaders = { Authorization: `Bearer ${tech.token}`, "X-Lkup-Client": CLIENT_VERSION };
const registered = await fetch(`${url}/api/session/push-device`, {
  method: "POST",
  headers: { ...techHeaders, "Content-Type": "application/json" },
  body: JSON.stringify({ platform: "ios", token: FAKE_IOS_TOKEN }),
});
if (registered.status !== 204) fail(`push-device: ${registered.status} ${await registered.text()}`);

// at the plant: the stream is open and the phone acknowledges the frame, so the relay is not asked
const present = await openStream(phoneToken);
await present.until((t) => t.includes("event: ready"), 2000, "stream ready (push)");
const woC = await assignToTech("Smoke push C");
const framedC = await present.until((t) => t.includes(`/work-orders/${woC}`), 2000, "frame C");
const idC = firstFrameId(framedC) ?? fail(`no id in ${JSON.stringify(framedC)}`);
const acked = await fetch(`${url}/api/notify/ack`, {
  method: "POST",
  headers: streamHeaders(phoneToken, { "Content-Type": "application/json" }),
  body: JSON.stringify({ ids: [idC] }),
});
if (acked.status !== 204) fail(`ack: ${acked.status}`);
await new Promise((resolve) => setTimeout(resolve, 12_000));
if (relayHits.length !== 0) {
  fail(`the relay heard of a notification the phone acknowledged: ${JSON.stringify(relayHits)}`);
}
console.log("push: the stream open and acknowledging, the relay heard nothing for 12 s");
await present.cancel();
// the request is aborted (a cancelled reader alone leaves Bun's connection open), and the server's
// presence says the device is gone before the next work order
let stillListed = true;
for (let i = 0; i < 20 && stillListed; i += 1) {
  const now = (await (
    await fetch(`${url}/api/session/notifications`, { headers: techHeaders })
  ).json()) as { streams: unknown[] };
  stillListed = now.streams.length > 0;
  if (stillListed) await new Promise((resolve) => setTimeout(resolve, 100));
}
if (stillListed) fail("the server still lists the technician's closed stream after 2 s");

// away: no stream, the next work order is pushed at once, once, with the frame's words
const woD = await assignToTech("Smoke push D");
const pushDeadline = Date.now() + 2000;
while (relayHits.length === 0 && Date.now() < pushDeadline) {
  await new Promise((resolve) => setTimeout(resolve, 50));
}
if (relayHits.length !== 1) fail(`expected one push in 2 s, got ${JSON.stringify(relayHits)}`);
const hit = relayHits[0] as {
  platform?: string;
  token?: string;
  collapse_id?: string;
  alert?: { title?: string; body?: string };
  data?: { link?: string; kind?: string };
};
if (
  hit.platform !== "ios" ||
  hit.token !== FAKE_IOS_TOKEN ||
  !/^\d+$/.test(hit.collapse_id ?? "") ||
  !hit.alert?.title ||
  !hit.alert.body?.includes("Smoke push D") ||
  hit.data?.link !== `/work-orders/${woD}` ||
  hit.data.kind !== "wo_assigned"
) {
  fail(`unexpected push ${JSON.stringify(hit)}`);
}
await new Promise((resolve) => setTimeout(resolve, 500));
if (relayHits.length !== 1) fail(`more than one push: ${JSON.stringify(relayHits)}`);
console.log(
  `push: the stream closed, work order ${woD} reached the relay once (${hit.alert?.title})`,
);

// sign-out: the registration goes first, then the relay is switched off
const unregistered = await fetch(`${url}/api/session/push-device`, {
  method: "DELETE",
  headers: techHeaders,
});
if (unregistered.status !== 204) fail(`push-device delete: ${unregistered.status}`);
const relayOff = await fetch(`${url}/api/admin/push-relay`, { method: "DELETE", headers });
if (relayOff.status !== 204) fail(`push-relay delete: ${relayOff.status}`);
relayServer.stop(true);

// sign-out: the app revokes its token first; the next use is 410 token_gone
const revoked = await fetch(`${url}/api/session/notifications/phone-token`, {
  method: "DELETE",
  headers: { Authorization: `Bearer ${tech.token}`, "X-Lkup-Client": CLIENT_VERSION },
});
if (revoked.status !== 204) fail(`phone token revoke: ${revoked.status}`);
const gone = await fetch(`${url}/api/notify/stream`, { headers: streamHeaders(phoneToken) });
if (gone.status !== 410) fail(`a revoked phone token answered ${gone.status}, not 410`);
await gone.body?.cancel();
console.log("phone token: revoked, then 410");
console.log("smoke-sync OK");
