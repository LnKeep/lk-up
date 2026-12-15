// Browser live channels for `SyncLoop`: a WebSocket on `/sync/ws?token=` (browsers cannot set
// headers on sockets), then `EventSource` on `/sync/sse?token=` with the same frames. Both carry
// `&v=<app version>` in place of the `X-Lkup-Client` header (tails §7).

import { apiUrl, wsUrl } from "../lib/server.ts";
import { getSessionToken } from "../lib/session.ts";
import { CLIENT_VERSION } from "../lib/version.ts";
import type { LiveChannel, LiveFactory, LiveFrame, LiveHandlers } from "./loop.ts";

/** `/sync/ws?token=…&v=…` — the query of both live channels. */
export function liveQuery(token: string): string {
  return `token=${encodeURIComponent(token)}&v=${encodeURIComponent(CLIENT_VERSION)}`;
}

function parseFrame(data: unknown): LiveFrame | null {
  if (typeof data !== "string") return null;
  try {
    const frame = JSON.parse(data) as { type?: unknown; epoch?: unknown; seq_high?: unknown };
    if (
      frame.type === "seq" &&
      typeof frame.epoch === "string" &&
      typeof frame.seq_high === "number"
    ) {
      return { type: "seq", epoch: frame.epoch, seq_high: frame.seq_high };
    }
    if (frame.type === "epoch" && typeof frame.epoch === "string") {
      return { type: "epoch", epoch: frame.epoch };
    }
  } catch {
    // not a frame
  }
  return null;
}

function openSocket(token: string, h: LiveHandlers): LiveChannel | null {
  if (typeof WebSocket === "undefined") return null;
  let ws: WebSocket;
  try {
    ws = new WebSocket(wsUrl(`/sync/ws?${liveQuery(token)}`));
  } catch {
    return null;
  }
  let closed = false;
  ws.onopen = () => {
    ws.send(JSON.stringify(h.hello()));
    h.onUp();
  };
  ws.onmessage = (event) => {
    const frame = parseFrame(event.data);
    if (frame) h.onFrame(frame);
  };
  const down = () => {
    if (closed) return;
    closed = true;
    h.onDown();
  };
  ws.onerror = down;
  ws.onclose = down;
  return {
    close() {
      closed = true;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // already closed
      }
    },
  };
}

function openEventSource(token: string, h: LiveHandlers): LiveChannel | null {
  if (typeof EventSource === "undefined") return null;
  let es: EventSource;
  try {
    es = new EventSource(apiUrl(`/sync/sse?${liveQuery(token)}`));
  } catch {
    return null;
  }
  let closed = false;
  es.onopen = () => h.onUp();
  es.onmessage = (event) => {
    const frame = parseFrame(event.data);
    if (frame) h.onFrame(frame);
  };
  es.onerror = () => {
    // EventSource retries on its own while CONNECTING; CLOSED means it gave up.
    if (closed || es.readyState !== EventSource.CLOSED) return;
    closed = true;
    h.onDown();
  };
  return {
    close() {
      closed = true;
      es.onopen = null;
      es.onmessage = null;
      es.onerror = null;
      es.close();
    },
  };
}

/** The `live` option of `SyncLoop` in a browser. Returns null without a session token. */
export const browserLive: LiveFactory = (kind, handlers) => {
  const token = getSessionToken();
  if (!token) return null;
  return kind === "ws" ? openSocket(token, handlers) : openEventSource(token, handlers);
};
