// The notification stream's client (contracts §175.2): `GET /api/notify/stream` read as a `fetch`
// body, so that a missing stream (an older server's 404) can be told from a refusal (401, 403, 426),
// a budget (429) and a dead network, which `EventSource` cannot do; the session goes in
// `Authorization`, never in `?token=` (the access log), and `Last-Event-ID` is ours to set. React-free:
// `fetch`, the document and the session are injected (`NotifyDeps`), the timers are the globals.
//
// One stream per shown page: opened when the page is visible, closed on `hidden`. Silence of 60 s
// (the server's keep-alive is 25 s) aborts a half-open socket and reconnects at once; a failure backs
// off 2 s doubling to 60 s (the sync loop's numbers), reset by the stream's `ready`. Every frame
// received is acknowledged (`POST /api/notify/ack`), shown or not (contracts §174.5).

import { apiUrl } from "../lib/server.ts";
import { authHeaders, getSessionToken } from "../lib/session.ts";
import { REQUEST_TIMEOUT_MS } from "./transport.ts";

export const NOTIFY_STREAM_PATH = "/api/notify/stream";
export const NOTIFY_ACK_PATH = "/api/notify/ack";
/** No byte (a keep-alive comment included) for this long: the connection is dead. */
export const SILENCE_MS = 60_000;
export const BACKOFF_MIN_MS = 2_000;
export const BACKOFF_MAX_MS = 60_000;
/** The acknowledgements of a burst leave together this long after the first. */
export const ACK_DELAY_MS = 300;
/** The server takes this many ids in one acknowledgement. */
export const ACK_BATCH = 50;

/** One notification as the stream sends it (contracts §174.3). */
export interface NotifyFrame {
  id: string;
  kind: string;
  /** The site's name; null for an organization-wide notice. */
  title: string | null;
  /** The line, in the person's language. */
  text: string;
  /** A path inside the app (`/work-orders/…`); null when the server gave none or not a path. */
  link: string | null;
  created_at: number;
  site_id: string | null;
}

/** A frame from the stream's `data:`; null for anything that is not one. */
export function parseNotifyFrame(data: string): NotifyFrame | null {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const f = raw as Record<string, unknown>;
  if (typeof f.id !== "string" || f.id === "") return null;
  if (typeof f.kind !== "string" || typeof f.text !== "string") return null;
  if (typeof f.created_at !== "number" || !Number.isFinite(f.created_at)) return null;
  const nullable = (v: unknown): string | null | undefined =>
    v === null || v === undefined ? null : typeof v === "string" ? v : undefined;
  const title = nullable(f.title);
  const siteId = nullable(f.site_id);
  if (title === undefined || siteId === undefined) return null;
  // Only a path inside the app: `//host` and `https://…` are not links we follow.
  const link = typeof f.link === "string" && /^\/[^/]/.test(f.link) ? f.link : null;
  return {
    id: f.id,
    kind: f.kind,
    title,
    text: f.text,
    link,
    created_at: f.created_at,
    site_id: siteId,
  };
}

export interface SseEvent {
  event: string;
  id: string | null;
  data: string;
}

/**
 * The line rules of an event stream (the WHATWG spec): `id:`, `event:`, one or more `data:`, `:`
 * comments, `retry:` ignored (the back-off is ours), a blank line ends an event. A chunk may end
 * anywhere, a `\r\n` pair included.
 */
export class SseParser {
  private buffer = "";
  private skipLf = false;
  private event = "";
  private id: string | null = null;
  private data: string[] = [];

  push(text: string): SseEvent[] {
    let chunk = text;
    if (this.skipLf) {
      if (chunk.startsWith("\n")) chunk = chunk.slice(1);
      this.skipLf = false;
    }
    this.buffer += chunk;
    const out: SseEvent[] = [];
    for (;;) {
      const end = this.buffer.search(/[\r\n]/);
      if (end < 0) break;
      const line = this.buffer.slice(0, end);
      let next = end + 1;
      if (this.buffer[end] === "\r") {
        if (this.buffer[next] === "\n") next += 1;
        else if (next >= this.buffer.length) this.skipLf = true;
      }
      this.buffer = this.buffer.slice(next);
      const event = this.line(line);
      if (event) out.push(event);
    }
    return out;
  }

  private line(line: string): SseEvent | null {
    if (line === "") {
      const event =
        this.data.length > 0
          ? { event: this.event || "message", id: this.id, data: this.data.join("\n") }
          : null;
      this.event = "";
      this.id = null;
      this.data = [];
      return event;
    }
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.event = value;
    else if (field === "data") this.data.push(value);
    else if (field === "id" && !value.includes("\0")) this.id = value;
    return null;
  }
}

/** What the client needs from its surroundings; tests inject fakes. */
export interface NotifyDeps {
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** The request headers (app version and session), or null without a session: nothing opens then. */
  headers(): Record<string, string> | null;
  url(path: string): string;
  doc: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  /** Where `online` is heard; null where there is no such event. */
  win: Pick<Window, "addEventListener" | "removeEventListener"> | null;
}

export function browserNotifyDeps(): NotifyDeps {
  return {
    fetch: (url, init) => globalThis.fetch(url, init),
    headers: () => (getSessionToken() ? authHeaders() : null),
    url: apiUrl,
    doc: document,
    win: typeof window === "undefined" ? null : window,
  };
}

export interface NotifyLiveHandlers {
  /** The page is shown: at the start while visible, and at every `hidden → visible`. */
  onShown(): void;
  /** A valid frame, after it was queued for its acknowledgement. */
  onFrame(frame: NotifyFrame): void;
}

export interface NotifyHandle {
  close(): void;
}

/** How the app opens the stream; `SyncProvider` hands the real one to the shell, tests their own. */
export type NotifyOpen = (handlers: NotifyLiveHandlers) => NotifyHandle;

interface Conn {
  ctl: AbortController;
  head: ReturnType<typeof setTimeout> | null;
  silence: ReturnType<typeof setTimeout> | null;
  reader: { cancel(): Promise<unknown> } | null;
}

export class NotifyLive {
  private started = false;
  private visible = false;
  /** No stream on this server (or refused): nothing more until the next `hidden → visible`. */
  private off = false;
  private conn: Conn | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryKind: "backoff" | "budget" | null = null;
  private backoff = BACKOFF_MIN_MS;
  /** The last frame's id, in memory, for one shown period. */
  private cursor: string | null = null;
  private acks: string[] = [];
  private ackTimer: ReturnType<typeof setTimeout> | null = null;
  /** The headers of the last connect: a late acknowledgement is still the same session's. */
  private auth: Record<string, string> | null = null;

  constructor(
    private readonly handlers: NotifyLiveHandlers,
    private readonly deps: NotifyDeps = browserNotifyDeps(),
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.deps.doc.addEventListener("visibilitychange", this.onVisibility);
    this.deps.win?.addEventListener("online", this.onOnline);
    if (this.deps.doc.visibilityState === "visible") this.show();
  }

  close(): void {
    if (!this.started) return;
    this.started = false;
    this.deps.doc.removeEventListener("visibilitychange", this.onVisibility);
    this.deps.win?.removeEventListener("online", this.onOnline);
    this.hide();
  }

  private readonly onVisibility = (): void => {
    if (!this.started) return;
    if (this.deps.doc.visibilityState === "visible") this.show();
    else this.hide();
  };

  private readonly onOnline = (): void => {
    // A dead network is back: the waiting back-off is pointless. A budget (429) still waits.
    if (!this.started || !this.visible || this.retryKind !== "backoff") return;
    this.connect();
  };

  private show(): void {
    if (this.visible) return;
    this.visible = true;
    this.off = false;
    this.cursor = null;
    this.backoff = BACKOFF_MIN_MS;
    this.handlers.onShown();
    this.connect();
  }

  private hide(): void {
    this.visible = false;
    this.cursor = null;
    this.drop();
    this.flushAcks(true);
  }

  /** Ends the connection and any wait; the next `connect` starts clean. */
  private drop(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryKind = null;
    const conn = this.conn;
    if (conn) this.end(conn);
  }

  private end(conn: Conn): void {
    if (conn.head) clearTimeout(conn.head);
    if (conn.silence) clearTimeout(conn.silence);
    conn.head = null;
    conn.silence = null;
    if (this.conn === conn) this.conn = null;
    try {
      conn.ctl.abort();
    } catch {
      // already aborted
    }
    conn.reader?.cancel().catch(() => undefined);
    conn.reader = null;
  }

  private connect(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryKind = null;
    if (!this.started || !this.visible || this.off || this.conn) return;
    const headers = this.deps.headers();
    if (!headers) return;
    this.auth = headers;
    const conn: Conn = { ctl: new AbortController(), head: null, silence: null, reader: null };
    this.conn = conn;
    const init: RequestInit = {
      method: "GET",
      headers: {
        ...headers,
        Accept: "text/event-stream",
        ...(this.cursor ? { "Last-Event-ID": this.cursor } : {}),
      },
      cache: "no-store",
      signal: conn.ctl.signal,
    };
    // The headers must come within the request timeout, as for every request of the app.
    conn.head = setTimeout(() => conn.ctl.abort(), REQUEST_TIMEOUT_MS);
    void this.run(conn, init);
  }

  private async run(conn: Conn, init: RequestInit): Promise<void> {
    let res: Response;
    try {
      res = await this.deps.fetch(this.deps.url(NOTIFY_STREAM_PATH), init);
    } catch {
      if (this.conn !== conn) return;
      this.end(conn);
      this.retry("backoff");
      return;
    }
    if (this.conn !== conn) {
      res.body?.cancel().catch(() => undefined);
      return;
    }
    if (conn.head) clearTimeout(conn.head);
    conn.head = null;
    const status = res.status;
    if (status === 429) {
      const seconds = Number(res.headers.get("Retry-After"));
      const wait = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
      res.body?.cancel().catch(() => undefined);
      this.end(conn);
      this.retry("budget", Math.max(wait, this.backoff));
      return;
    }
    const isStream = (res.headers.get("Content-Type") ?? "")
      .toLowerCase()
      .startsWith("text/event-stream");
    if (
      status === 404 ||
      status === 401 ||
      status === 403 ||
      status === 426 ||
      (status === 200 && !isStream)
    ) {
      // No stream on this server, or no right to one: not before the next return to the app.
      res.body?.cancel().catch(() => undefined);
      this.end(conn);
      this.off = true;
      return;
    }
    if (status !== 200 || !res.body) {
      res.body?.cancel().catch(() => undefined);
      this.end(conn);
      this.retry("backoff");
      return;
    }
    await this.read(conn, res.body);
  }

  private async read(conn: Conn, body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    conn.reader = reader;
    const decoder = new TextDecoder();
    const parser = new SseParser();
    this.arm(conn);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (this.conn !== conn) return;
        if (done) break;
        this.arm(conn);
        for (const event of parser.push(decoder.decode(value, { stream: true }))) {
          this.dispatch(event);
          if (this.conn !== conn) return;
        }
      }
    } catch {
      // a read that failed ends the stream like its end does
    }
    if (this.conn !== conn) return;
    this.end(conn);
    this.retry("backoff");
  }

  /** The silence timer: every byte restarts it; when it runs out the socket is dead. */
  private arm(conn: Conn): void {
    if (conn.silence) clearTimeout(conn.silence);
    conn.silence = setTimeout(() => {
      if (this.conn !== conn) return;
      this.end(conn);
      this.connect();
    }, SILENCE_MS);
  }

  private dispatch(event: SseEvent): void {
    if (event.event === "ready") {
      this.backoff = BACKOFF_MIN_MS;
      return;
    }
    if (event.event !== "notification") return;
    const frame = parseNotifyFrame(event.data);
    if (!frame) return;
    this.cursor = event.id || frame.id;
    this.queueAck(frame.id);
    try {
      this.handlers.onFrame(frame);
    } catch {
      // a handler that throws must not end the stream
    }
  }

  private retry(kind: "backoff" | "budget", delay: number = this.backoff): void {
    if (!this.started || !this.visible || this.off) return;
    this.backoff = Math.min(BACKOFF_MAX_MS, this.backoff * 2);
    this.retryKind = kind;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.retryKind = null;
      this.connect();
    }, delay);
  }

  private queueAck(id: string): void {
    this.acks.push(id);
    if (!this.ackTimer) this.ackTimer = setTimeout(() => this.flushAcks(false), ACK_DELAY_MS);
  }

  /** `POST /api/notify/ack`; a failed one is dropped (the relay of J.7 may send a duplicate). */
  private flushAcks(keepalive: boolean): void {
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    if (this.acks.length === 0) return;
    const ids = this.acks.splice(0);
    const headers = this.auth ?? this.deps.headers();
    if (!headers) return;
    for (let i = 0; i < ids.length; i += ACK_BATCH) {
      try {
        this.deps
          .fetch(this.deps.url(NOTIFY_ACK_PATH), {
            method: "POST",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify({ ids: ids.slice(i, i + ACK_BATCH) }),
            ...(keepalive ? { keepalive: true } : {}),
          })
          .catch(() => undefined);
      } catch {
        // dropped
      }
    }
  }
}

/** The real stream: a `NotifyLive` on the page's `fetch`, inert where there is no document. */
export const browserNotifyOpen: NotifyOpen = (handlers) => {
  if (typeof document === "undefined" || typeof fetch === "undefined") return { close() {} };
  const live = new NotifyLive(handlers);
  live.start();
  return { close: () => live.close() };
};
