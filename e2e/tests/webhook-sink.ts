// A webhook receiver for the e2e specs (contracts §116): `node:http` on an ephemeral port of
// 127.0.0.1 — ephemeral because every port of the config's servers is taken and an ephemeral port
// collides with no track's range. It records what it is sent and answers 200, or the status
// `failWith` names; nothing in the specs calls out of the machine.

import { createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface SinkRequest {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
  at: number;
}

export interface WebhookSink {
  /** `http://127.0.0.1:<port><path>`. */
  url(path?: string): string;
  received: SinkRequest[];
  /** Answer every request with this status from now on; `null` goes back to 200. */
  failWith(status: number | null): void;
  close(): Promise<void>;
}

export async function startWebhookSink(): Promise<WebhookSink> {
  const received: SinkRequest[] = [];
  let status = 200;
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({
        path: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
        at: Date.now(),
      });
      res.writeHead(status);
      res.end(status === 200 ? "ok" : "the receiver says no");
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    received,
    url: (path = "/") => `http://127.0.0.1:${port}${path}`,
    failWith(next) {
      status = next ?? 200;
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Whether a request carries a valid `X-LKUP-Signature` for `secret` (contracts §116.10): the HMAC-SHA256
 * hex of «<t>.<body>» keyed by the whole secret, with `t` (unix seconds) within `toleranceS` of now.
 */
export function signatureValid(req: SinkRequest, secret: string, toleranceS = 300): boolean {
  const header = String(req.headers["x-lkup-signature"] ?? "");
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header);
  if (!m) return false;
  const t = Number(m[1]);
  if (Math.abs(Date.now() / 1000 - t) > toleranceS) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${req.body}`).digest("hex");
  return expected === m[2];
}
