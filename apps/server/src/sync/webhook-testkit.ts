// Helpers for the webhook tests (contracts §116): a local HTTP sink on an ephemeral port that records
// what it is sent and answers as told (nothing in these tests calls out of the machine), timers the
// test runs by hand, and a server with an administrator, a webhook pointing at the sink, and the
// steps that turn a work order into a delivery.

import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type SqliteDriver, ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import type { Schedule } from "./telegram.ts";
import {
  createTestServer,
  FIRST_INVITE,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
  type TestServerOptions,
  woPayload,
} from "./testkit.ts";
import { DEFAULT_SELF } from "./webhook-url.ts";
import type { WebhookService, WebhookView } from "./webhooks.ts";

export interface Received {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
  at: number;
}

export interface SinkBehavior {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  /** Never answer (the request stays open until the sink closes). */
  hang?: boolean;
}

export interface Sink {
  /** `http://127.0.0.1:<port><path>`. */
  url(path?: string): string;
  port: number;
  received: Received[];
  /** How the sink answers from now on; a path's own behaviour (`on`) wins. */
  respond(behavior: SinkBehavior): void;
  on(path: string, behavior: SinkBehavior): void;
  close(): Promise<void>;
}

export async function startSink(): Promise<Sink> {
  const received: Received[] = [];
  let behavior: SinkBehavior = { status: 200 };
  const perPath = new Map<string, SinkBehavior>();
  const sockets = new Set<import("node:net").Socket>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
        at: Date.now(),
      });
      const b = perPath.get(req.url ?? "") ?? behavior;
      if (b.hang) return;
      res.writeHead(b.status ?? 200, b.headers ?? {});
      res.end(b.body ?? "");
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    received,
    url: (path = "/hook") => `http://127.0.0.1:${port}${path}`,
    respond(next) {
      behavior = next;
    },
    on(path, next) {
      perPath.set(path, next);
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Timers the test runs by hand: `advance` moves the server clock and fires what is due. */
export function manualTimers(clock: () => { now(): number; advance(ms: number): void }) {
  let tasks: Array<{ at: number; fn: () => void; live: boolean; ms: number }> = [];
  const schedule: Schedule = (fn, ms) => {
    const task = { at: clock().now() + ms, fn, live: true, ms };
    tasks.push(task);
    return () => {
      task.live = false;
    };
  };
  return {
    schedule,
    /** The delays of the live timers, shortest first. */
    delays: () =>
      tasks
        .filter((t) => t.live)
        .map((t) => t.at - clock().now())
        .sort((a, b) => a - b),
    advance(ms: number) {
      clock().advance(ms);
      const due = tasks.filter((t) => t.live && t.at <= clock().now());
      tasks = tasks.filter((t) => !due.includes(t));
      for (const t of due) t.fn();
    },
  };
}

export interface DeliveryRowData {
  id: string;
  webhook_id: string;
  event_id: string;
  kind: string;
  epoch: string | null;
  seq: number | null;
  site_id: string | null;
  body: string;
  status: string;
  attempts: number;
  next_at: number | null;
  last_attempt_at: number | null;
  response_code: number | null;
  duration_ms: number | null;
  error: string | null;
  test: number;
  created_at: number;
  delivered_at: number | null;
}

export interface WebhookWorld {
  s: TestServer;
  sink: Sink;
  admin: TestClient;
  site: string;
  svc: WebhookService;
  timers: ReturnType<typeof manualTimers>;
  /** A webhook posting to the sink (path `/hook` unless told), `kinds` default the work order ones. */
  hook(input?: Record<string, unknown>): { id: string; secret: string; view: WebhookView };
  /** The admin writes a work order and syncs it; the id. */
  wo(title?: string, extra?: Record<string, unknown>): Promise<string>;
  /** A work order written by the server itself (no session needed, whatever the clock says). */
  sys(title?: string): Promise<string>;
  /** The follower pass, the pump, and every attempt to its end. */
  flush(): Promise<void>;
  rows(webhookId?: string): DeliveryRowData[];
  db(): SqliteDriver;
  /** A restart: the runtime is closed and opened again on the same data dir; `s` and `svc` follow. */
  reopen(): Promise<void>;
  close(): Promise<void>;
}

export async function webhookWorld(
  opts: Partial<TestServerOptions> & { timeoutMs?: number; fetch?: never } = {},
): Promise<WebhookWorld> {
  const sink = await startSink();
  const clock = new testkit.ManualClock(Date.now());
  const timers = manualTimers(() => clock);
  const { timeoutMs, ...rest } = opts;
  const s = await createTestServer({
    ...rest,
    clock,
    webhooks: { schedule: timers.schedule, timeoutMs, ...rest.webhooks },
  });
  const admin = await pairClient(s, FIRST_INVITE, "browser", "admin pc");
  await admin.sync();
  const site = mainSiteId(s);
  const world: WebhookWorld = {
    s,
    sink,
    admin,
    site,
    svc: s.runtime.webhooks,
    timers,
    hook(input = {}) {
      const made = world.svc.create(
        {
          name: "ERP",
          url: sink.url("/hook"),
          kinds: ["work_order.created", "work_order.done"],
          ...input,
        },
        admin.person_id,
        DEFAULT_SELF,
      );
      if (!made.ok) throw new Error(`webhook not created: ${made.error} ${made.detail ?? ""}`);
      return { id: made.webhook.id, secret: made.secret, view: made.webhook };
    },
    async wo(title = "Pump leaking", extra = {}) {
      const op = await admin.node.localWrite({
        entity: "work_order",
        kind: "create",
        payload: {
          site_id: site,
          title,
          status: "open",
          type: "corrective",
          priority: "medium",
          ...extra,
        },
      });
      await admin.sync();
      return op.entity_id;
    },
    async sys(title = "By the server") {
      const id = ulid(world.s.clock.now());
      const res = await world.s.runtime.instanceOps([
        {
          entity: "work_order",
          entity_id: id,
          kind: "create",
          payload: woPayload(site, world.s.clock.now(), { title }),
        },
      ]);
      if (res.rejected.length > 0)
        throw new Error(`work order refused: ${res.rejected[0]?.reason}`);
      return id;
    },
    async flush() {
      await world.s.runtime.followers.runNow();
      world.svc.pump();
      await world.svc.idle();
    },
    rows(webhookId) {
      return world.s.runtime.db.all<DeliveryRowData>(
        webhookId
          ? "SELECT * FROM webhook_delivery WHERE webhook_id = $id ORDER BY seq, created_at, rowid"
          : "SELECT * FROM webhook_delivery ORDER BY seq, created_at, rowid",
        webhookId ? { id: webhookId } : undefined,
      );
    },
    db: () => world.s.runtime.db,
    async reopen() {
      world.s = await world.s.reopen();
      world.svc = world.s.runtime.webhooks;
    },
    async close() {
      world.s.destroy();
      await sink.close();
    },
  };
  return world;
}
