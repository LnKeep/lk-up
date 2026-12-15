// A real TLS listener for tests (contracts §123, pass B): a private CA, a leaf for 127.0.0.1 and a
// `node:https` server around any `Request -> Response` handler (`app.fetch` of the test server). The
// vitest process runs on Node, so a client that must run on Bun (the `lkup mcp` relay) or on plain
// Node (the ERP example) is started as a child process and reaches this server over the loopback.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCa, issueLeaf, type PemKeyPair } from "../certs.ts";

export interface TlsFront {
  /** `https://127.0.0.1:<port>` */
  url: string;
  port: number;
  /** The CA that signed the leaf. */
  ca: PemKeyPair;
  /** A temporary folder holding `ca.pem`; removed by `close()`. */
  dir: string;
  caPath: string;
  /** Requests answered so far. */
  hits: () => number;
  /** Stops listening and drops every open connection (the server "going away"); the files stay. */
  stop: () => Promise<void>;
  /** `stop()`, then removes the temporary folder. */
  close: () => Promise<void>;
}

/** Another CA that signed nothing: a client given this one must refuse the front's leaf. */
export async function otherCa(): Promise<PemKeyPair> {
  return createCa("01K00000000000000000000OTH");
}

export async function listenTls(
  handler: (request: Request) => Response | Promise<Response>,
  opts: { sans?: Array<{ type: "dns" | "ip"; value: string }> } = {},
): Promise<TlsFront> {
  const ca = await createCa("01K00000000000000000000TLS");
  const leaf = await issueLeaf(
    ca,
    opts.sans ?? [{ type: "ip", value: "127.0.0.1" }],
    "lkup-test-leaf",
  );
  let hits = 0;
  const server: Server = createServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      hits += 1;
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
      }
      const method = req.method ?? "GET";
      const body = method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks);
      const port = (server.address() as AddressInfo).port;
      const request = new Request(`https://127.0.0.1:${port}${req.url ?? "/"}`, {
        method,
        headers,
        body,
      });
      Promise.resolve(handler(request)).then(
        async (answer) => {
          const out: Record<string, string> = {};
          answer.headers.forEach((value, name) => {
            out[name] = value;
          });
          res.writeHead(answer.status, out);
          res.end(Buffer.from(await answer.arrayBuffer()));
        },
        () => {
          res.writeHead(500);
          res.end();
        },
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const dir = mkdtempSync(join(tmpdir(), "lkup-tls-"));
  mkdirSync(dir, { recursive: true });
  const caPath = join(dir, "ca.pem");
  writeFileSync(caPath, ca.certPem);
  const stop = async (): Promise<void> => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return {
    url: `https://127.0.0.1:${port}`,
    port,
    ca,
    dir,
    caPath,
    hits: () => hits,
    stop,
    close: async () => {
      await stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
