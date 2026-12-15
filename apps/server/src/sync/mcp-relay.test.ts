// Contracts §123.9, the real thing: `lkup mcp` as a child process (Bun, `tools/cli/src/bin.ts`)
// against the test server over real TLS with a test CA. The cases of the contract with an injected
// stdin and fetch are tools/cli/test/mcp.test.ts. Here: the lines it relays, a notification that
// gets no answer, a malformed line, a server that goes away mid-session, a 429 passed through, and
// every way a connection can fail, each with the token searched for in everything the relay printed.

import { type ChildProcess, spawn } from "node:child_process";
import { type EventEmitter, once } from "node:events";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { testkit } from "@lkup/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_TOKEN_REQUESTS } from "./api-guard.ts";
import { T0, tokenFor } from "./api-testkit.ts";
import { listenTls, otherCa, type TlsFront } from "./https.testkit.ts";
import { META_CAPABILITIES, META_VERSION } from "./mcp.ts";
import { createTestServer, mainSiteId, type TestServer } from "./testkit.ts";

const BIN = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "tools",
  "cli",
  "src",
  "bin.ts",
);

type Json = Record<string, unknown>;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const meta = { [META_VERSION]: "2026-07-28", [META_CAPABILITIES]: {} };
const request = (id: number, method: string, params: Json = {}): string =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: meta } });

interface Plant {
  s: TestServer;
  front: TlsFront;
  token: string;
  tokenFile: string;
}

/** The test server behind a real TLS listener, a manager's read token, the token in a 0600 file. */
async function plant(
  wrap?: (req: Request, next: () => Promise<Response>) => Promise<Response> | Response,
): Promise<Plant> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  cleanups.push(() => s.destroy());
  const made = await s.runtime.createPerson({
    name: "Mia Manager",
    role: "manager",
    site_id: mainSiteId(s),
  });
  if ("ok" in made) throw new Error(made.error);
  const token = (await tokenFor(s, made.person_id, "read", null)).secret;
  const front = await listenTls((req) => {
    const next = (): Promise<Response> => Promise.resolve(s.app.fetch(req));
    return wrap ? wrap(req, next) : next();
  });
  cleanups.push(() => front.close());
  const tokenFile = join(front.dir, "token");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  return { s, front, token, tokenFile };
}

interface Relay {
  child: ChildProcess;
  send: (line: string) => void;
  /** Whole stdout lines so far. */
  lines: () => string[];
  answers: () => Json[];
  stderr: () => string;
  /** Waits for `n` stdout lines. */
  waitLines: (n: number) => Promise<void>;
  /** Closes stdin and waits for the exit code. */
  finish: () => Promise<number | null>;
}

function startRelay(args: string[], env: Record<string, string> = {}): Relay {
  const base: Record<string, string | undefined> = { ...process.env };
  delete base.LKUP_API_TOKEN;
  delete base.NODE_EXTRA_CA_CERTS;
  delete base.SSL_CERT_FILE;
  const child = spawn("bun", [BIN, "mcp", ...args], { env: { ...base, ...env } });
  cleanups.push(() => {
    child.kill("SIGKILL");
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d: Buffer) => {
    out += d.toString("utf8");
  });
  child.stderr.on("data", (d: Buffer) => {
    err += d.toString("utf8");
  });
  const closed = once(child as unknown as EventEmitter, "close") as Promise<[number | null]>;
  const lines = (): string[] => {
    const whole = out.split("\n");
    whole.pop(); // what follows the last newline is not a whole line yet
    return whole;
  };
  return {
    child,
    send: (line) => {
      child.stdin.write(`${line}\n`);
    },
    lines,
    answers: () => lines().map((l) => JSON.parse(l) as Json),
    stderr: () => err,
    waitLines: (n) => vi.waitFor(() => expect(lines()).toHaveLength(n), { timeout: 15_000 }),
    finish: async () => {
      child.stdin.end();
      return (await closed)[0];
    },
  };
}

const serverArgs = (p: Plant): string[] => [
  "--server",
  p.front.url,
  "--ca-file",
  p.front.caPath,
  "--token-file",
  p.tokenFile,
];

/** The token is nowhere in what the relay printed. */
function expectNoToken(r: Relay, token: string): void {
  expect(r.lines().join("\n")).not.toContain(token);
  expect(r.stderr()).not.toContain(token);
}

describe("lkup mcp over real TLS (contracts §123.9)", () => {
  it("relays tools/list, a tools/call and server/discover; a notification gets no answer", async () => {
    const p = await plant();
    const r = startRelay(serverArgs(p));
    r.send(request(1, "server/discover"));
    r.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    r.send(request(2, "tools/list"));
    r.send(request(3, "tools/call", { name: "whoami", arguments: {} }));
    await r.waitLines(3);
    expect(await r.finish()).toBe(0);
    const byId = new Map(r.answers().map((a) => [a.id, a]));
    expect(byId.size).toBe(3);
    const discover = (byId.get(1) as { result: Json }).result;
    expect(discover.supportedVersions).toContain("2026-07-28");
    expect(discover.resultType).toBe("complete");
    const tools = (byId.get(2) as { result: { tools: Array<{ name: string }> } }).result.tools;
    expect(tools).toHaveLength(9); // a read token: the nine read tools
    const whoami = (byId.get(3) as { result: { isError: boolean; structuredContent: Json } })
      .result;
    expect(whoami.isError).toBe(false);
    expect(JSON.stringify(whoami.structuredContent)).toContain("Mia Manager");
    expect(r.stderr()).toContain(`lkup mcp: relaying to ${p.front.url}/api/mcp`);
    // stdout carried JSON-RPC lines and nothing else
    for (const line of r.lines()) expect(JSON.parse(line)).toHaveProperty("jsonrpc", "2.0");
    expectNoToken(r, p.token);
  });

  it("a legacy session: initialize, then tools/list with the negotiated version", async () => {
    const p = await plant();
    const r = startRelay(serverArgs(p));
    r.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t" } },
      }),
    );
    await r.waitLines(1);
    r.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    r.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
    await r.waitLines(2);
    expect(await r.finish()).toBe(0);
    const [init, list] = r.answers() as [{ result: Json }, { result: { tools: unknown[] } }];
    expect(init.result.protocolVersion).toBe("2024-11-05");
    expect(list.result.tools).toHaveLength(9);
    expectNoToken(r, p.token);
  });

  it("a malformed line goes to stderr, nothing to stdout, and the session goes on", async () => {
    const p = await plant();
    const r = startRelay(serverArgs(p));
    r.send("{this is not json");
    r.send("[1,2,3]");
    r.send(request(1, "tools/list"));
    await r.waitLines(1);
    expect(await r.finish()).toBe(0);
    expect(r.lines()).toHaveLength(1);
    expect(r.stderr()).toContain("not JSON");
    expect(r.stderr()).toContain("not a JSON-RPC message");
    expectNoToken(r, p.token);
  });

  // On Windows, Bun lets a child process inherit the test front's listening socket, so `front.stop()` leaves
  // the port LISTENING and the relay's second request hangs until its 120 s timeout. Node does not leak it.
  // The shipped server starts no child process, so it is not affected (STATUS → Gotchas, 2026-10-07).
  it.skipIf(process.platform === "win32" && "Bun" in globalThis)(
    "the server going away mid-session: the next request is a -32603 line, then the session ends cleanly",
    async () => {
      const p = await plant();
      const r = startRelay(serverArgs(p));
      r.send(request(1, "tools/list"));
      await r.waitLines(1);
      await p.front.stop();
      r.send(request(2, "tools/list"));
      r.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
      await r.waitLines(2);
      expect(await r.finish()).toBe(0);
      const gone = r.answers()[1] as { id: number; error: { code: number; message: string } };
      expect(gone.id).toBe(2);
      expect(gone.error.code).toBe(-32603);
      expect(gone.error.message).toMatch(/^Could not reach https:\/\/127\.0\.0\.1:\d+: /);
      expect(r.lines()).toHaveLength(2); // the notification added no line
      expectNoToken(r, p.token);
    },
  );

  it("a 429 of the token's budget comes through as a line that says so, and the session goes on", async () => {
    const p = await plant();
    const r = startRelay(serverArgs(p));
    // A client sends a few at a time; the relay would take them all at once, but 600 TLS
    // handshakes in one burst measure the machine, not the budget.
    const total = API_TOKEN_REQUESTS + 5;
    for (let sent = 0; sent < total; sent += 40) {
      const batch = Math.min(40, total - sent);
      for (let i = 1; i <= batch; i++) r.send(request(sent + i, "tools/list"));
      await r.waitLines(sent + batch);
    }
    expect(await r.finish()).toBe(0);
    const answers = r.answers() as Array<{
      result?: Json;
      error?: { code: number; message: string };
    }>;
    const limited = answers.filter((a) => a.error !== undefined);
    expect(limited.length).toBeGreaterThanOrEqual(5);
    expect(answers.filter((a) => a.result !== undefined).length).toBe(API_TOKEN_REQUESTS);
    for (const a of limited) {
      expect(a.error?.code).toBe(-32603);
      expect(a.error?.message).toMatch(
        /^LineKeeper Up answered 429 rate_limited: .+ Retry after \d+ s\.$/,
      );
    }
    expectNoToken(r, p.token);
  });
});

describe("lkup mcp: every way the connection fails (the token is never printed)", () => {
  /** Runs one request through a relay with these arguments and returns its error line. */
  async function failing(p: Plant, args: string[], env: Record<string, string> = {}) {
    const r = startRelay(args, env);
    r.send(request(1, "tools/list"));
    await r.waitLines(1);
    expect(await r.finish()).toBe(0);
    expectNoToken(r, p.token);
    return (r.answers()[0] as { id: number; error: { code: number; message: string } }).error;
  }

  it("a refused connection", async () => {
    const p = await plant();
    const port = p.front.port;
    await p.front.stop();
    const error = await failing(p, [
      "--server",
      `https://127.0.0.1:${port}`,
      "--ca-file",
      p.front.caPath,
      "--token-file",
      p.tokenFile,
    ]);
    expect(error.code).toBe(-32603);
    expect(error.message).toContain("connection refused");
  });

  it("a CA that did not sign the server's certificate", async () => {
    const p = await plant();
    const stranger = join(p.front.dir, "stranger.pem");
    writeFileSync(stranger, (await otherCa()).certPem);
    const error = await failing(p, [
      "--server",
      p.front.url,
      "--ca-file",
      stranger,
      "--token-file",
      p.tokenFile,
    ]);
    expect(error.message).toContain("not trusted by the --ca-file given");
    expect(error.message).toContain("/trust");
  });

  it("no CA at all: a self-signed server is an error that says how to get the CA, never a silent skip", async () => {
    const p = await plant();
    const error = await failing(p, ["--server", p.front.url, "--token-file", p.tokenFile]);
    expect(error.message).toContain("the certificate is not trusted");
    expect(error.message).toContain("lkup trust export");
    expect(error.message).toContain("--ca-file");
    expect(p.front.hits()).toBe(0); // no request got through: nothing was sent unverified
  });

  it("an address the certificate does not name", async () => {
    const p = await plant();
    const error = await failing(p, [
      "--server",
      `https://localhost:${p.front.port}`,
      "--ca-file",
      p.front.caPath,
      "--token-file",
      p.tokenFile,
    ]);
    expect(error.message).toContain("does not name localhost");
    expect(error.message).toContain("Settings -> Server");
    expect(p.front.hits()).toBe(0);
  });

  it("a 401: a token the server does not know", async () => {
    const p = await plant();
    const unknown = `lkup_${"Q".repeat(43)}`;
    const error = await failing(p, ["--server", p.front.url, "--ca-file", p.front.caPath], {
      LKUP_API_TOKEN: unknown,
    });
    expect(error.message).toMatch(/^LineKeeper Up answered 401 invalid_token: /);
    const again = startRelay(["--server", p.front.url, "--ca-file", p.front.caPath], {
      LKUP_API_TOKEN: unknown,
    });
    again.send(request(1, "tools/list"));
    await again.waitLines(1);
    await again.finish();
    expectNoToken(again, unknown);
  });

  it("a 500, with the token echoed in its page by a careless proxy", async () => {
    const p = await plant((req) => {
      const auth = req.headers.get("authorization") ?? "";
      return new Response(`<html>Internal error. Debug: ${auth}</html>`, {
        status: 500,
        statusText: "Internal Server Error",
        headers: { "Content-Type": "text/html" },
      });
    });
    const error = await failing(p, serverArgs(p));
    expect(error.message).toBe(
      "LineKeeper Up answered 500 Internal Server Error: not a JSON answer",
    );
  });

  it("a server that answers a 500 in JSON: its own words, nothing else", async () => {
    const p = await plant(
      () =>
        new Response(
          JSON.stringify({ error: "internal_error", message: "Something went wrong." }),
          {
            status: 500,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );
    const error = await failing(p, serverArgs(p));
    expect(error.message).toBe("LineKeeper Up answered 500 internal_error: Something went wrong.");
  });
});

describe("lkup mcp as a program (contracts §123.9, the token and the arguments)", () => {
  async function runOnce(args: string[], env: Record<string, string> = {}) {
    const r = startRelay(args, env);
    const code = await r.finish();
    return { code, stderr: r.stderr(), stdout: r.lines().join("\n") };
  }

  it("refuses the token in an argument (exit 2) and does not print it", async () => {
    const token = `lkup_${"Y".repeat(43)}`;
    for (const args of [
      ["--server", "https://127.0.0.1:1", "--token", token],
      ["--server", "https://127.0.0.1:1", `--token=${token}`],
      ["--server", "https://127.0.0.1:1", token],
    ]) {
      const r = await runOnce(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.stderr).toContain("never taken from an argument");
      expect(r.stderr).not.toContain(token);
      expect(r.stdout).toBe("");
    }
  });

  it("exits 2 with no token, and 2 for an http address", async () => {
    const none = await runOnce(["--server", "https://127.0.0.1:1"]);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain("no token");
    const plain = await runOnce(["--server", "http://127.0.0.1:1"], {
      LKUP_API_TOKEN: `lkup_${"Y".repeat(43)}`,
    });
    expect(plain.code).toBe(2);
    expect(plain.stderr).toContain("https");
  });
});
