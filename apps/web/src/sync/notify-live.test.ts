// The notification stream's client (contracts §175.2) with a fake `fetch` that streams, a fake
// document and fake timers: the lines of an event stream, the headers, resume with `Last-Event-ID`,
// the silence watchdog, the back-off, what stops the client until the next return to the app, and
// the acknowledgements.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACK_DELAY_MS,
  BACKOFF_MAX_MS,
  BACKOFF_MIN_MS,
  type NotifyDeps,
  type NotifyFrame,
  NotifyLive,
  parseNotifyFrame,
  SILENCE_MS,
  SseParser,
} from "./notify-live.ts";
import { REQUEST_TIMEOUT_MS } from "./transport.ts";

const encoder = new TextEncoder();
const HEADERS = { "X-Lkup-Client": "9.9.9", Authorization: "Bearer session-token" };

function data(id: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id,
    kind: "wo_assigned",
    title: "Plant One",
    text: `WO-${id} assigned to you: Pump`,
    link: `/work-orders/${id}`,
    created_at: 1_000,
    site_id: "site-1",
    ...extra,
  });
}

/** One notification frame as the server writes it (`id`, `event`, `data`, a blank line). */
function wire(id: string, extra: Record<string, unknown> = {}): string {
  return `id: ${id}\nevent: notification\ndata: ${data(id, extra)}\n\n`;
}

interface Call {
  url: string;
  init: RequestInit;
}

interface Live {
  response: Response;
  push(text: string): void;
  end(): void;
}

/** A 200 event stream the test writes to; an abort of the request errors the body. */
function stream(init?: RequestInit): Live {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  init?.signal?.addEventListener("abort", () => {
    try {
      controller.error(new DOMException("aborted", "AbortError"));
    } catch {
      // already closed
    }
  });
  return {
    response: new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    push: (text) => controller.enqueue(encoder.encode(text)),
    end: () => controller.close(),
  };
}

type Step = (init: RequestInit) => Response | Promise<Response>;

class FakeDocument extends EventTarget {
  visibilityState: "visible" | "hidden" = "visible";
  set(state: "visible" | "hidden"): void {
    this.visibilityState = state;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

function rig(options: { headers?: boolean } = {}) {
  const doc = new FakeDocument();
  const win = new EventTarget();
  const calls: Call[] = [];
  const acks: Call[] = [];
  const steps: Step[] = [];
  const frames: NotifyFrame[] = [];
  let shown = 0;
  const deps: NotifyDeps = {
    fetch: async (url, init) => {
      if (url.endsWith("/api/notify/ack")) {
        acks.push({ url, init });
        return new Response(null, { status: 204 });
      }
      calls.push({ url, init });
      const step = steps.shift();
      if (!step) throw new TypeError("network down");
      return step(init);
    },
    headers: () => (options.headers === false ? null : HEADERS),
    url: (path) => path,
    doc: doc as unknown as NotifyDeps["doc"],
    win: win as unknown as NotifyDeps["win"],
  };
  const live = new NotifyLive(
    {
      onShown: () => {
        shown += 1;
      },
      onFrame: (f) => frames.push(f),
    },
    deps,
  );
  const ids = (list: readonly Call[]) =>
    list.map((c) => (c.init.headers as Record<string, string>)["Last-Event-ID"] ?? null);
  return {
    doc,
    win,
    calls,
    acks,
    steps,
    frames,
    live,
    shown: () => shown,
    cursors: () => ids(calls),
    ackedIds: () => acks.flatMap((a) => (JSON.parse(String(a.init.body)) as { ids: string[] }).ids),
    /** Queues a stream for the next connect and returns what the test writes to it. */
    open(): Live {
      let current: Live | undefined;
      steps.push((init) => {
        current = stream(init);
        return current.response;
      });
      return {
        get response(): Response {
          throw new Error("not opened yet");
        },
        push: (text) => {
          if (!current) throw new Error("the stream was not opened yet");
          current.push(text);
        },
        end: () => current?.end(),
      };
    },
    status(code: number, headers: Record<string, string> = {}): void {
      steps.push(() => new Response(null, { status: code, headers }));
    },
  };
}

/** Whether the request of a call was aborted. */
const aborted = (call: Call | undefined): boolean => call?.init.signal?.aborted === true;

/** Lets the promises of a step settle. */
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("the notification stream client (contracts §175.2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens on a visible page with the session as a header and no token in the address", async () => {
    const r = rig();
    const s = r.open();
    r.live.start();
    await settle();
    expect(r.shown()).toBe(1);
    expect(r.calls).toHaveLength(1);
    const call = r.calls[0] as Call;
    expect(call.url).toBe("/api/notify/stream");
    expect(call.url).not.toContain("token");
    expect(call.init.method).toBe("GET");
    expect(call.init.cache).toBe("no-store");
    expect(call.init.headers).toEqual({
      "X-Lkup-Client": "9.9.9",
      Authorization: "Bearer session-token",
      Accept: "text/event-stream",
    });
    s.push("retry: 3000\n\n");
    s.push(": keep-alive\n\n");
    await settle();
    expect(r.frames).toEqual([]);
    r.live.close();
  });

  it("opens nothing without a session, nothing while hidden, and a return connects with no cursor", async () => {
    const none = rig({ headers: false });
    none.live.start();
    await settle();
    expect(none.calls).toHaveLength(0);
    none.live.close();

    const r = rig();
    r.doc.visibilityState = "hidden";
    r.live.start();
    await settle();
    expect(r.calls).toHaveLength(0);
    expect(r.shown()).toBe(0);
    const first = r.open();
    r.doc.set("visible");
    await settle();
    expect(r.calls).toHaveLength(1);
    expect(r.shown()).toBe(1);
    first.push(wire("n1"));
    await settle();
    expect(r.frames.map((f) => f.id)).toEqual(["n1"]);

    // hidden: the connection is aborted and nothing is opened until the page is shown again
    r.doc.set("hidden");
    await settle();
    expect(aborted(r.calls[0])).toBe(true);
    await vi.advanceTimersByTimeAsync(BACKOFF_MAX_MS * 2);
    expect(r.calls).toHaveLength(1);
    r.open();
    r.doc.set("visible");
    await settle();
    expect(r.calls).toHaveLength(2);
    expect(r.cursors()).toEqual([null, null]);
    expect(r.shown()).toBe(2);
    r.live.close();
  });

  it("closes on close(): the connection is aborted and nothing reconnects", async () => {
    const r = rig();
    r.open();
    r.live.start();
    await settle();
    r.live.close();
    await settle();
    expect(aborted(r.calls[0])).toBe(true);
    await vi.advanceTimersByTimeAsync(BACKOFF_MAX_MS * 2);
    expect(r.calls).toHaveLength(1);
    r.doc.set("hidden");
    r.doc.set("visible");
    await settle();
    expect(r.calls).toHaveLength(1);
  });

  it("reads frames split anywhere, two data lines, comments, unknown events, bad frames and a //host link", async () => {
    const r = rig();
    const s = r.open();
    r.live.start();
    await settle();
    const whole = `retry: 3000\n\n${wire("a")}`;
    for (const piece of [whole.slice(0, 7), whole.slice(7, 60), whole.slice(60)]) s.push(piece);
    s.push(": keep-alive\n\n");
    // two data lines are one value joined by a newline: JSON survives a break between members
    const json = data("b", { text: "two lines" });
    const cut = json.indexOf(",");
    s.push(`id: b\nevent: notification\ndata: ${json.slice(0, cut)}\ndata: ${json.slice(cut)}\n\n`);
    s.push("event: weather\ndata: {}\n\n");
    s.push("id: c\nevent: notification\ndata: not json\n\n");
    s.push(wire("d", { link: "//evil.example/x" }));
    s.push(wire("e", { link: "https://evil.example/x" }));
    s.push(wire("f", { link: null, title: null, site_id: null }));
    s.push(`id: g\r\nevent: notification\r\ndata: ${data("g")}\r\n\r\n`);
    // a frame without an id, with a number for text, and a created_at that is not a number
    s.push(
      `event: notification\ndata: ${JSON.stringify({ kind: "x", text: "t", created_at: 1 })}\n\n`,
    );
    s.push(wire("h", { text: 5 }));
    s.push(wire("i", { created_at: "soon" }));
    await settle();
    expect(r.frames.map((f) => f.id)).toEqual(["a", "b", "d", "e", "f", "g"]);
    expect(r.frames[1]?.text).toBe("two lines");
    expect(r.frames.find((f) => f.id === "d")?.link).toBeNull();
    expect(r.frames.find((f) => f.id === "e")?.link).toBeNull();
    expect(r.frames[0]).toEqual({
      id: "a",
      kind: "wo_assigned",
      title: "Plant One",
      text: "WO-a assigned to you: Pump",
      link: "/work-orders/a",
      created_at: 1_000,
      site_id: "site-1",
    });
    expect(r.frames.find((f) => f.id === "f")).toMatchObject({
      link: null,
      title: null,
      site_id: null,
    });
    r.live.close();
  });

  it("reconnects at the stream's end with Last-Event-ID = the last frame's id", async () => {
    const r = rig();
    const first = r.open();
    r.live.start();
    await settle();
    first.push(wire("n1") + wire("n2"));
    await settle();
    first.end();
    await settle();
    expect(r.calls).toHaveLength(1);
    const second = r.open();
    await vi.advanceTimersByTimeAsync(BACKOFF_MIN_MS);
    expect(r.calls).toHaveLength(2);
    expect(r.cursors()).toEqual([null, "n2"]);
    // the server says ready after every connect, which resets the back-off to 2 s
    second.push(`event: ready\ndata: {"backlog":0}\n\n${wire("n3")}`);
    await settle();
    second.end();
    r.open();
    await vi.advanceTimersByTimeAsync(BACKOFF_MIN_MS);
    expect(r.cursors()).toEqual([null, "n2", "n3"]);
    r.live.close();
  });

  it("60 s of silence aborts the socket and reconnects at once; a keep-alive restarts the clock", async () => {
    const r = rig();
    const first = r.open();
    r.live.start();
    await settle();
    first.push(wire("n1"));
    await settle();
    await vi.advanceTimersByTimeAsync(SILENCE_MS - 1_000);
    first.push(": keep-alive\n\n");
    await vi.advanceTimersByTimeAsync(SILENCE_MS - 1_000);
    expect(r.calls).toHaveLength(1);
    r.open();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(r.calls).toHaveLength(2);
    expect(aborted(r.calls[0])).toBe(true);
    expect(r.cursors()).toEqual([null, "n1"]);
    r.live.close();
  });

  it("backs off 2 s doubling to 60 s on errors and 503, and a ready line resets it", async () => {
    const r = rig();
    r.live.start();
    // no step queued: the fetch throws a network error; then two 503s
    await settle();
    expect(r.calls).toHaveLength(1);
    const gaps: number[] = [];
    let waited = 0;
    let seen = r.calls.length;
    r.status(503);
    r.status(503);
    for (let i = 0; i < 400 && r.calls.length < 9; i += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      waited += 1_000;
      if (r.calls.length !== seen) {
        seen = r.calls.length;
        gaps.push(waited);
        waited = 0;
      }
    }
    expect(gaps.slice(0, 7)).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);

    // a stream that says ready resets the back-off to 2 s
    const s = r.open();
    await vi.advanceTimersByTimeAsync(BACKOFF_MAX_MS);
    s.push('event: ready\ndata: {"backlog":0}\n\n');
    await settle();
    s.end();
    const before = r.calls.length;
    r.open();
    await vi.advanceTimersByTimeAsync(BACKOFF_MIN_MS);
    expect(r.calls.length).toBe(before + 1);
    r.live.close();
  });

  it("times out a connect whose headers never come, and backs off", async () => {
    const r = rig();
    r.steps.push(
      (init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    r.live.start();
    await settle();
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(aborted(r.calls[0])).toBe(true);
    expect(r.calls).toHaveLength(1);
    r.open();
    await vi.advanceTimersByTimeAsync(BACKOFF_MIN_MS);
    expect(r.calls).toHaveLength(2);
    r.live.close();
  });

  it("a 429 waits for Retry-After when it is longer than the back-off", async () => {
    const r = rig();
    r.status(429, { "Retry-After": "20" });
    r.live.start();
    await settle();
    expect(r.calls).toHaveLength(1);
    r.open();
    await vi.advanceTimersByTimeAsync(19_000);
    expect(r.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(r.calls).toHaveLength(2);
    r.live.close();
  });

  it("a network that comes back (online) ends the wait at once, a 429's wait is kept", async () => {
    const r = rig();
    r.live.start();
    await settle();
    expect(r.calls).toHaveLength(1);
    r.open();
    r.win.dispatchEvent(new Event("online"));
    await settle();
    expect(r.calls).toHaveLength(2);
    r.live.close();

    const budget = rig();
    budget.status(429, { "Retry-After": "30" });
    budget.live.start();
    await settle();
    budget.open();
    budget.win.dispatchEvent(new Event("online"));
    await settle();
    expect(budget.calls).toHaveLength(1);
    budget.live.close();
  });

  for (const [name, respond] of [
    ["a 404 (an older server)", (r: ReturnType<typeof rig>) => r.status(404)],
    ["a 401", (r: ReturnType<typeof rig>) => r.status(401)],
    ["a 403", (r: ReturnType<typeof rig>) => r.status(403)],
    ["a 426", (r: ReturnType<typeof rig>) => r.status(426)],
    [
      "a 200 of another type (no stream there)",
      (r: ReturnType<typeof rig>) =>
        r.steps.push(
          () =>
            new Response("<html></html>", {
              status: 200,
              headers: { "Content-Type": "text/html" },
            }),
        ),
    ],
  ] as const) {
    it(`${name} stops the client until the page is hidden and shown again, which tries once`, async () => {
      const r = rig();
      respond(r);
      r.live.start();
      await settle();
      expect(r.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(BACKOFF_MAX_MS * 3);
      r.win.dispatchEvent(new Event("online"));
      await settle();
      expect(r.calls).toHaveLength(1);
      respond(r);
      r.doc.set("hidden");
      r.doc.set("visible");
      await settle();
      expect(r.calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(BACKOFF_MAX_MS * 3);
      expect(r.calls).toHaveLength(2);
      r.live.close();
    });
  }

  it("acknowledges every frame: three in one request, sixty in two, 300 ms after the first", async () => {
    const r = rig();
    const s = r.open();
    r.live.start();
    await settle();
    s.push(wire("n1") + wire("n2"));
    await settle();
    await vi.advanceTimersByTimeAsync(ACK_DELAY_MS - 10);
    expect(r.acks).toHaveLength(0);
    s.push(wire("n3"));
    await vi.advanceTimersByTimeAsync(10);
    expect(r.acks).toHaveLength(1);
    const ack = r.acks[0] as Call;
    expect(ack.url).toBe("/api/notify/ack");
    expect(ack.init.method).toBe("POST");
    expect(ack.init.headers).toEqual({ ...HEADERS, "Content-Type": "application/json" });
    expect(JSON.parse(String(ack.init.body))).toEqual({ ids: ["n1", "n2", "n3"] });
    expect(ack.init.keepalive).toBeUndefined();

    const sixty = Array.from({ length: 60 }, (_, i) => `m${i}`);
    s.push(sixty.map((id) => wire(id)).join(""));
    await settle();
    await vi.advanceTimersByTimeAsync(ACK_DELAY_MS);
    expect(r.acks).toHaveLength(3);
    expect(r.ackedIds().slice(3)).toEqual(sixty);
    expect(
      r.acks.slice(1).map((a) => (JSON.parse(String(a.init.body)) as { ids: string[] }).ids.length),
    ).toEqual([50, 10]);
    r.live.close();
  });

  it("sends what is queued at once with keepalive when the page is hidden; a failed ack is dropped", async () => {
    const r = rig();
    const s = r.open();
    r.live.start();
    await settle();
    s.push(wire("n1"));
    await settle();
    r.doc.set("hidden");
    await settle();
    expect(r.acks).toHaveLength(1);
    expect(r.acks[0]?.init.keepalive).toBe(true);
    expect(r.ackedIds()).toEqual(["n1"]);

    const broken = rig();
    const original = broken.live;
    const t = broken.open();
    original.start();
    await settle();
    t.push(wire("x1"));
    await settle();
    await vi.advanceTimersByTimeAsync(ACK_DELAY_MS);
    expect(broken.acks).toHaveLength(1);
    original.close();
  });

  it("a frame is acknowledged and handed on even when the handler throws", async () => {
    const doc = new FakeDocument();
    const acks: string[] = [];
    const s = stream();
    const deps: NotifyDeps = {
      fetch: async (url, init) => {
        if (url.endsWith("/ack")) {
          acks.push(String(init.body));
          return new Response(null, { status: 204 });
        }
        return s.response;
      },
      headers: () => HEADERS,
      url: (p) => p,
      doc: doc as unknown as NotifyDeps["doc"],
      win: null,
    };
    let seen = 0;
    const live = new NotifyLive(
      {
        onShown: () => undefined,
        onFrame: () => {
          seen += 1;
          throw new Error("handler broke");
        },
      },
      deps,
    );
    live.start();
    await settle();
    s.push(wire("a") + wire("b"));
    await settle();
    await vi.advanceTimersByTimeAsync(ACK_DELAY_MS);
    expect(seen).toBe(2);
    expect(acks).toEqual([JSON.stringify({ ids: ["a", "b"] })]);
    live.close();
  });
});

describe("the event stream lines", () => {
  it("handles CRLF, CR and a pair broken between chunks", () => {
    const p = new SseParser();
    expect(p.push("event: a\r")).toEqual([]);
    expect(p.push("\ndata: 1\r")).toEqual([]);
    expect(p.push("\n\r")).toEqual([{ event: "a", id: null, data: "1" }]);
    expect(p.push("\ndata: 2\rdata: 3\r\r")).toEqual([
      { event: "message", id: null, data: "2\n3" },
    ]);
  });

  it("ignores comments, retry and a value's one leading space; an event with no data is nothing", () => {
    const p = new SseParser();
    const out = p.push(
      ": hi\nretry: 3000\n\nid: 7\nevent: x\ndata:  two spaces\n\nevent: ready\n\n",
    );
    expect(out).toEqual([{ event: "x", id: "7", data: " two spaces" }]);
  });
});

describe("a frame's shape", () => {
  it("accepts the seven keys, nulls and a path link; refuses the rest", () => {
    const ok = parseNotifyFrame(data("a"));
    expect(ok?.link).toBe("/work-orders/a");
    expect(parseNotifyFrame(data("a", { title: null, site_id: null, link: null }))).toMatchObject({
      title: null,
      site_id: null,
      link: null,
    });
    expect(parseNotifyFrame(data("a", { link: "/" }))?.link).toBeNull();
    expect(parseNotifyFrame(data("a", { link: "work-orders/1" }))?.link).toBeNull();
    for (const bad of [
      "[]",
      "null",
      "7",
      "{",
      data("", {}),
      data("a", { kind: 1 }),
      data("a", { text: null }),
      data("a", { created_at: null }),
      data("a", { title: 3 }),
      data("a", { site_id: 3 }),
    ]) {
      expect(parseNotifyFrame(bad), bad).toBeNull();
    }
  });
});
