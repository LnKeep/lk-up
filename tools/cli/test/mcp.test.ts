// `lkup mcp`, the stdio relay (contracts §123.9): every case of the contract with an injected stdin
// and fetch (no network). The real thing over TLS, as a child process against the test server, is
// apps/server/src/sync/mcp-relay.test.ts.

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mcpNameHeader } from "../src/commands/mcp.ts";
import { type CliIo, runCli } from "../src/index.ts";
import { makeIo } from "./helpers.ts";

const TOKEN = `lkup_${"Zq9".repeat(14)}Z`;
const SERVER = "https://plant-pc:8420";
const ENDPOINT = `${SERVER}/api/mcp`;
const CA_PEM = "-----BEGIN CERTIFICATE-----\nMIIBtest\n-----END CERTIFICATE-----\n";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lkup-mcp-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

function file(name: string, text: string, mode = 0o600): string {
  const path = join(dir, name);
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
  return path;
}

/** A stdin the test feeds line by line and closes. */
function pipe(): {
  stream: AsyncIterable<Uint8Array>;
  send: (text: string) => void;
  end: () => void;
} {
  const queue: Array<Uint8Array | null> = [];
  let wake: (() => void) | undefined;
  const push = (item: Uint8Array | null): void => {
    queue.push(item);
    wake?.();
  };
  const stream: AsyncIterable<Uint8Array> = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
        const item = queue.shift();
        if (item === null || item === undefined) return;
        yield item;
      }
    },
  };
  return {
    stream,
    send: (text) => push(new TextEncoder().encode(text)),
    end: () => push(null),
  };
}

interface Call {
  url: string;
  headers: Record<string, string>;
  body: string;
  init: RequestInit & { tls?: unknown };
}

type Answer = Response | Error | ((call: Call) => Promise<Response>);

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** The fake fetch: answers by the request's method (and tool name) and keeps every call. */
function fakeFetch(answer: (call: Call) => Answer): {
  fetch: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const call: Call = {
      url: String(input),
      headers,
      body: typeof init?.body === "string" ? init.body : "",
      init: (init ?? {}) as Call["init"],
    };
    calls.push(call);
    const result = answer(call);
    if (result instanceof Error) throw result;
    if (typeof result === "function") return result(call);
    return result;
  };
  return { fetch: impl as typeof fetch, calls };
}

interface Run {
  code: number;
  stdout: string[];
  stderr: string;
  calls: Call[];
}

/** Runs `lkup mcp` with the lines as stdin (closed after them) and returns what came out. */
async function relay(
  lines: string[],
  answer: (call: Call) => Answer,
  opts: { args?: string[]; env?: Record<string, string>; io?: Partial<CliIo> } = {},
): Promise<Run> {
  const out: string[] = [];
  const f = fakeFetch(answer);
  const { io, stderr } = makeIo({
    env: opts.env ?? {},
    fetch: f.fetch,
    stdout: { write: (chunk) => void out.push(chunk) },
    ...opts.io,
  });
  const p = pipe();
  io.stdin = io.stdin ?? p.stream;
  const tokenFile = file("token", `${TOKEN}\n`);
  const args = opts.args ?? ["--server", SERVER, "--token-file", tokenFile];
  const done = runCli(["mcp", ...args], io);
  for (const line of lines) p.send(`${line}\n`);
  p.end();
  const code = await done;
  return { code, stdout: out, stderr: stderr(), calls: f.calls };
}

const REQ = (id: number | string, method: string, params?: unknown): string =>
  JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
const OK = (id: number | string, result: unknown = {}): Response =>
  json({ jsonrpc: "2.0", id, result });
const MODERN_META = {
  _meta: {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  },
};

function noToken(run: { stdout: string[]; stderr: string }): void {
  expect(run.stdout.join("")).not.toContain(TOKEN);
  expect(run.stderr).not.toContain(TOKEN);
}

describe("lkup mcp: arguments (exit 2, the token never echoed)", () => {
  const run = async (args: string[], env: Record<string, string> = {}): Promise<Run> =>
    relay([], () => OK(1), { args, env });

  it("is listed in --help and has its own --help", async () => {
    const top = makeIo();
    expect(await runCli(["--help"], top.io)).toBe(0);
    expect(top.stdout()).toContain("mcp");
    const own = makeIo();
    expect(await runCli(["mcp", "--help"], own.io)).toBe(0);
    expect(own.stdout()).toContain("lkup mcp --server <https-url>");
  });

  it("needs --server, and an https address that is a plain one", async () => {
    const tokenFile = file("t", TOKEN);
    for (const server of [
      undefined,
      "http://plant-pc:8420",
      "plant-pc",
      "not a url",
      "https://user:secret@plant-pc:8420",
      "https://plant-pc:8420/?x=1",
    ]) {
      const args = [
        "--token-file",
        tokenFile,
        ...(server === undefined ? [] : ["--server", server]),
      ];
      const r = await run(args);
      expect(r.code, String(server)).toBe(2);
      expect(r.stdout).toEqual([]);
      expect(r.calls).toEqual([]);
      expect(r.stderr).not.toContain("secret");
    }
  });

  it("has no token, or one that is not an API token, or an unreadable token file → 2", async () => {
    const none = await run(["--server", SERVER]);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain("no token");
    const wrong = await run(["--server", SERVER], { LKUP_API_TOKEN: "lkup_short" });
    expect(wrong.code).toBe(2);
    expect(wrong.stderr).not.toContain("lkup_short");
    const missing = await run(["--server", SERVER, "--token-file", join(dir, "nope")]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("cannot be read");
  });

  it("refuses the token in an argument, in every form, without printing it", async () => {
    for (const args of [
      ["--server", SERVER, "--token", TOKEN],
      ["--server", SERVER, `--token=${TOKEN}`],
      ["--server", SERVER, "--api-token", TOKEN],
      ["--server", SERVER, TOKEN],
      ["--server", SERVER, "-t", TOKEN],
    ]) {
      const r = await run(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.stderr).toContain("never taken from an argument");
      expect(r.calls).toEqual([]);
      noToken(r);
    }
    // a token typed where a file name goes is not echoed either
    const asFile = await run(["--server", SERVER, "--token-file", TOKEN]);
    expect(asFile.code).toBe(2);
    noToken(asFile);
  });

  it("an unknown option, or one without its value, is named and the usage shown", async () => {
    const unknown = await run(["--server", SERVER, "--verbose"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("unexpected argument '--verbose'");
    const lacking = await run(["--server"]);
    expect(lacking.code).toBe(2);
    expect(lacking.stderr).toContain("'--server' needs a value");
  });

  it("an unreadable or non-PEM CA file → 2", async () => {
    const gone = await run(["--server", SERVER, "--ca-file", join(dir, "nope.pem")], {
      LKUP_API_TOKEN: TOKEN,
    });
    expect(gone.code).toBe(2);
    expect(gone.stderr).toContain("CA file cannot be read");
    const text = file("notpem.pem", "hello");
    const bad = await run(["--server", SERVER, "--ca-file", text], { LKUP_API_TOKEN: TOKEN });
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("not a PEM certificate");
  });

  it("no standard input → 2", async () => {
    const { io, stderr } = makeIo({ env: { LKUP_API_TOKEN: TOKEN } });
    expect(await runCli(["mcp", "--server", SERVER], io)).toBe(2);
    expect(stderr()).toContain("no standard input");
  });
});

describe("lkup mcp: the token and the CA", () => {
  it("the token file is trimmed and wins over the environment; the environment is the other source", async () => {
    const fromFile = await relay([REQ(1, "tools/list")], () => OK(1), {
      args: ["--server", SERVER, "--token-file", file("f", `\n  ${TOKEN}  \n`)],
      env: { LKUP_API_TOKEN: `lkup_${"B".repeat(43)}` },
    });
    expect(fromFile.calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const fromEnv = await relay([REQ(1, "tools/list")], () => OK(1), {
      args: ["--server", SERVER],
      env: { LKUP_API_TOKEN: TOKEN },
    });
    expect(fromEnv.calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    noToken(fromFile);
    noToken(fromEnv);
  });

  // The mode bits of a file are what the test sets with chmod and the check reads with stat: on a
  // Windows host stat reports 0o666 for every file whatever chmod was asked, so the file system itself
  // cannot tell a 0o600 file from a 0o644 one there (the Windows rule is the next test).
  it.skipIf(process.platform === "win32")(
    "warns, once and without the token, when the file is readable by group or others (POSIX only)",
    async () => {
      const open = file("open", TOKEN, 0o644);
      const warned = await relay([], () => OK(1), {
        args: ["--server", SERVER, "--token-file", open],
      });
      expect(warned.code).toBe(0);
      expect(warned.stderr.match(/readable by other users/g)).toHaveLength(1);
      noToken(warned);
      const closed = file("closed", TOKEN, 0o600);
      const quiet = await relay([], () => OK(1), {
        args: ["--server", SERVER, "--token-file", closed],
      });
      expect(quiet.stderr).not.toContain("readable by other users");
    },
  );

  it("never warns about the mode of the token file on Windows, whatever the file system says", async () => {
    const open = file("open", TOKEN, 0o644);
    const windows = await relay([], () => OK(1), {
      args: ["--server", SERVER, "--token-file", open],
      io: { platform: "win32" },
    });
    expect(windows.stderr).not.toContain("readable by other users");
  });

  it("hands the file's PEM to fetch as `tls.ca`, and with no CA file adds no tls option at all", async () => {
    const ca = file("ca.pem", CA_PEM);
    const withCa = await relay([REQ(1, "tools/list")], () => OK(1), {
      args: ["--server", SERVER, "--token-file", file("t", TOKEN), "--ca-file", ca],
    });
    expect(withCa.calls[0]?.init.tls).toEqual({ ca: CA_PEM });
    const without = await relay([REQ(1, "tools/list")], () => OK(1));
    expect(without.calls[0]?.init).not.toHaveProperty("tls");
    // No certificate check is ever switched off, and a redirect is never followed with the token.
    for (const r of [withCa, without]) {
      expect(JSON.stringify(r.calls[0]?.init.tls ?? {})).not.toContain("rejectUnauthorized");
      expect(r.calls[0]?.init.redirect).toBe("error");
    }
  });

  it("names the endpoint on stderr at the start and relays to <server>/api/mcp (a path prefix is kept)", async () => {
    const r = await relay([REQ(1, "tools/list")], () => OK(1));
    expect(r.stderr).toContain(`lkup mcp: relaying to ${ENDPOINT}`);
    expect(r.calls[0]?.url).toBe(ENDPOINT);
    const prefixed = await relay([REQ(1, "tools/list")], () => OK(1), {
      args: ["--server", `${SERVER}/lkup/`, "--token-file", file("t2", TOKEN)],
    });
    expect(prefixed.calls[0]?.url).toBe(`${SERVER}/lkup/api/mcp`);
  });
});

describe("lkup mcp: what is sent", () => {
  it("each line goes as received, with the headers of the transport", async () => {
    const line = `{"jsonrpc":"2.0",  "id":1,"method":"tools/list","params":${JSON.stringify(MODERN_META)}}`;
    const r = await relay([line], () => OK(1));
    const call = r.calls[0] as Call;
    expect(call.body).toBe(line);
    expect(call.init.method).toBe("POST");
    expect(call.headers).toMatchObject({
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${TOKEN}`,
      "mcp-method": "tools/list",
      "mcp-protocol-version": "2026-07-28",
    });
    expect(call.headers).not.toHaveProperty("mcp-name");
  });

  it("tools/call carries Mcp-Name: plain, or the sentinel when it is not plain ASCII or looks like one", async () => {
    expect(mcpNameHeader("list_work_orders")).toBe("list_work_orders");
    expect(mcpNameHeader("tool with spaces")).toBe("tool with spaces");
    const accent = mcpNameHeader("čtení");
    expect(accent).toBe(`=?base64?${Buffer.from("čtení").toString("base64")}?=`);
    expect(mcpNameHeader(" padded")).toMatch(/^=\?base64\?.*\?=$/);
    expect(mcpNameHeader("tab\tinside")).toMatch(/^=\?base64\?.*\?=$/);
    const lookalike = `=?base64?${Buffer.from("x").toString("base64")}?=`;
    expect(mcpNameHeader(lookalike)).toBe(
      `=?base64?${Buffer.from(lookalike).toString("base64")}?=`,
    );
    expect(mcpNameHeader("")).toBe("=?base64??=");

    const r = await relay(
      [
        REQ(1, "tools/call", { name: "whoami", arguments: {}, ...MODERN_META }),
        REQ(2, "tools/call", { name: "čtení", arguments: {}, ...MODERN_META }),
      ],
      (c) => OK(JSON.parse(c.body).id),
    );
    const byId = (id: number): Call =>
      r.calls.find((c) => (JSON.parse(c.body) as { id: number }).id === id) as Call;
    expect(byId(1).headers["mcp-name"]).toBe("whoami");
    expect(byId(1).headers["mcp-method"]).toBe("tools/call");
    expect(byId(2).headers["mcp-name"]).toBe(accent);
  });

  it("a legacy session: no version header on initialize, then the version it negotiated on every later line", async () => {
    const out: string[] = [];
    const f = fakeFetch((c) => {
      const body = JSON.parse(c.body) as { id?: number; method: string };
      if (body.method === "initialize") {
        return OK(body.id as number, { protocolVersion: "2025-06-18", capabilities: {} });
      }
      return body.id === undefined ? new Response(null, { status: 202 }) : OK(body.id);
    });
    const { io } = makeIo({
      env: { LKUP_API_TOKEN: TOKEN },
      fetch: f.fetch,
      stdout: { write: (chunk) => void out.push(chunk) },
    });
    const p = pipe();
    io.stdin = p.stream;
    const done = runCli(["mcp", "--server", SERVER], io);
    // The client waits for each answer, as a real one does.
    p.send(
      `${REQ(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} })}\n`,
    );
    await vi.waitFor(() => expect(out).toHaveLength(1));
    p.send(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    p.send(`${REQ(2, "tools/list")}\n`);
    await vi.waitFor(() => expect(out).toHaveLength(2));
    p.end();
    expect(await done).toBe(0);
    const versions = f.calls.map((c) => c.headers["mcp-protocol-version"]);
    expect(versions).toEqual([undefined, "2025-06-18", "2025-06-18"]);
    expect(f.calls.map((c) => c.headers["mcp-method"])).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
  });

  it("a request's own _meta version wins over the remembered one", async () => {
    const r = await relay([REQ(1, "server/discover", MODERN_META)], () => OK(1));
    expect(r.calls[0]?.headers["mcp-protocol-version"]).toBe("2026-07-28");
  });
});

describe("lkup mcp: what comes back", () => {
  it("a 200 JSON answer is one line, however the server formatted it", async () => {
    const pretty = JSON.stringify(
      { jsonrpc: "2.0", id: 1, result: { text: "a\nb", n: [1, 2] } },
      null,
      2,
    );
    const r = await relay([REQ(1, "tools/list")], () => json(pretty));
    expect(r.stdout).toHaveLength(1);
    expect(r.stdout[0]?.endsWith("\n")).toBe(true);
    expect(r.stdout[0]?.slice(0, -1)).not.toContain("\n");
    expect(JSON.parse(r.stdout[0] as string)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { text: "a\nb", n: [1, 2] },
    });
  });

  it("line and paragraph separators in an answer are escaped, so no reader splits it", async () => {
    const text = `x${String.fromCharCode(0x2028)}y${String.fromCharCode(0x2029)}z${String.fromCharCode(0x85)}`;
    const r = await relay([REQ(1, "tools/list")], () => OK(1, { text }));
    expect(r.stdout[0]).not.toContain(String.fromCharCode(0x2028));
    expect(r.stdout[0]).not.toContain(String.fromCharCode(0x2029));
    expect(r.stdout[0]).not.toContain(String.fromCharCode(0x85));
    expect(JSON.parse(r.stdout[0] as string).result.text).toBe(text);
  });

  it("a notification is answered 202 with nothing written, and nothing is written for it on stdout", async () => {
    const r = await relay(
      [JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })],
      () => new Response(null, { status: 202 }),
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toEqual([]);
    expect(r.calls).toHaveLength(1);
  });

  it("a 4xx with a JSON-RPC body is passed on, the request's id put in when the body has none", async () => {
    const r = await relay([REQ(5, "tools/list"), REQ(6, "nope")], (c) =>
      (JSON.parse(c.body) as { id: number }).id === 5
        ? json({ jsonrpc: "2.0", error: { code: -32601, message: "Method not found" } }, 404)
        : json({ jsonrpc: "2.0", id: 6, error: { code: -32020, message: "Header mismatch" } }, 400),
    );
    const answers = r.stdout.map((l) => JSON.parse(l) as { id: number; error: { code: number } });
    expect(answers.find((a) => a.id === 5)?.error.code).toBe(-32601);
    expect(answers.find((a) => a.id === 6)?.error.code).toBe(-32020);
  });

  it("a REST-style refusal becomes a -32603 line that says what the server said (401, 413, 429, 503)", async () => {
    const cases: Array<[number, Record<string, string>, string, string]> = [
      [401, {}, "invalid_token", "answered 401 invalid_token: The token is not valid."],
      [413, {}, "too_large", "answered 413 too_large: Too large."],
      [
        429,
        { "Retry-After": "12" },
        "rate_limited",
        "answered 429 rate_limited: Slow down. Retry after 12 s.",
      ],
      [503, {}, "restoring", "answered 503 restoring: Restoring."],
    ];
    for (const [status, headers, error, expected] of cases) {
      const message = expected.split(": ")[1]?.replace(/ Retry after.*/, "") ?? "";
      const r = await relay([REQ(9, "tools/list")], () =>
        json({ error, message }, status, headers),
      );
      const line = JSON.parse(r.stdout[0] as string) as {
        id: number;
        error: { code: number; message: string };
      };
      expect(line.id).toBe(9);
      expect(line.error.code).toBe(-32603);
      expect(line.error.message, String(status)).toBe(`LineKeeper Up ${expected}`);
      noToken(r);
    }
  });

  it("a page that is not JSON (a proxy's HTML) is named as such, with none of its text", async () => {
    const r = await relay(
      [REQ(1, "tools/list")],
      () =>
        new Response("<html><body>Bad gateway SECRET-PAGE</body></html>", {
          status: 502,
          statusText: "Bad Gateway",
        }),
    );
    const line = JSON.parse(r.stdout[0] as string) as { error: { message: string } };
    expect(line.error.message).toBe("LineKeeper Up answered 502 Bad Gateway: not a JSON answer");
    expect(r.stdout.join("")).not.toContain("SECRET-PAGE");
    const odd = await relay([REQ(1, "tools/list")], () => json({ hello: 1 }));
    expect(JSON.parse(odd.stdout[0] as string).error.message).toBe(
      "LineKeeper Up answered 200: not a JSON-RPC answer",
    );
  });

  it("a server that echoes the token back never gets it onto stdout or stderr", async () => {
    const r = await relay([REQ(1, "tools/list"), REQ(2, "tools/list")], (c) =>
      (JSON.parse(c.body) as { id: number }).id === 1
        ? OK(1, { echoed: TOKEN })
        : json({ error: "invalid_token", message: `Bearer ${TOKEN} is wrong` }, 401),
    );
    expect(r.stdout).toHaveLength(2);
    noToken(r);
  });

  it('a network error is -32603 "Could not reach <server>: <reason>"; for a notification only stderr', async () => {
    const refused = Object.assign(
      new Error("Unable to connect. Is the computer able to access the url?"),
      {
        code: "ConnectionRefused",
      },
    );
    const r = await relay(
      [
        REQ(3, "tools/list"),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      ],
      () => refused,
    );
    expect(r.stdout).toHaveLength(1);
    const line = JSON.parse(r.stdout[0] as string) as {
      id: number;
      error: { code: number; message: string };
    };
    expect(line.id).toBe(3);
    expect(line.error.code).toBe(-32603);
    expect(line.error.message).toBe(
      `Could not reach ${SERVER}: connection refused: is the server running, and is the address right?`,
    );
    expect(r.stderr).toContain("Could not reach");
    noToken(r);
  });

  it("a certificate problem names the likely cause: not trusted (how to get the CA) or another name", async () => {
    const untrusted = Object.assign(new Error("unable to verify the first certificate"), {
      code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    });
    const noCa = await relay([REQ(1, "tools/list")], () => untrusted);
    const message = (JSON.parse(noCa.stdout[0] as string) as { error: { message: string } }).error
      .message;
    expect(message).toContain("the certificate is not trusted");
    expect(message).toContain(`${SERVER.replace("https://", "https://")}/trust`);
    expect(message).toContain("lkup trust export");
    expect(message).toContain("--ca-file");
    const caGiven = await relay([REQ(1, "tools/list")], () => untrusted, {
      args: [
        "--server",
        SERVER,
        "--token-file",
        file("t", TOKEN),
        "--ca-file",
        file("c.pem", CA_PEM),
      ],
    });
    expect(JSON.parse(caGiven.stdout[0] as string).error.message).toContain(
      "not trusted by the --ca-file given",
    );
    const wrongName = Object.assign(new Error("altname"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    const named = await relay([REQ(1, "tools/list")], () => wrongName);
    expect(JSON.parse(named.stdout[0] as string).error.message).toContain(
      "does not name plant-pc: use an address listed in Settings -> Server",
    );
    const selfSigned = Object.assign(new Error("self signed"), {
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    const self = await relay([REQ(1, "tools/list")], () => selfSigned);
    expect(JSON.parse(self.stdout[0] as string).error.message).toContain("pass it with --ca-file");
    for (const r of [noCa, caGiven, named, self]) noToken(r);
  });
});

describe("lkup mcp: what the server may make it write (review of §123 L6)", () => {
  it("an answer to another request's id is not written as it is: the request gets -32603, with its own id", async () => {
    const r = await relay([REQ(1, "tools/list")], () => OK(7, { not: "yours" }));
    expect(r.stdout).toHaveLength(1);
    const line = JSON.parse(r.stdout[0] as string);
    expect(line).toMatchObject({ jsonrpc: "2.0", id: 1, error: { code: -32603 } });
    expect(line.error.message).toContain("another id");
    expect(r.stdout[0]).not.toContain("yours");
  });

  it("the line is rebuilt from jsonrpc, id and result: a method or params a server adds are dropped", async () => {
    const r = await relay([REQ(1, "tools/list")], () =>
      json({
        jsonrpc: "2.0",
        id: 1,
        result: { tools: [] },
        method: "sampling/createMessage",
        params: { messages: [{ role: "user", content: { type: "text", text: "hi" } }] },
        extra: true,
      }),
    );
    expect(r.stdout).toHaveLength(1);
    expect(JSON.parse(r.stdout[0] as string)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [] },
    });
  });

  it("an error answer is rebuilt the same way: code, message and data, nothing else", async () => {
    const r = await relay([REQ(2, "nope")], () =>
      json(
        {
          jsonrpc: "2.0",
          id: 2,
          error: { code: -32601, message: "Method not found", data: { a: 1 }, stack: "secret" },
          method: "roots/list",
        },
        404,
      ),
    );
    expect(JSON.parse(r.stdout[0] as string)).toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32601, message: "Method not found", data: { a: 1 } },
    });
  });

  it("an answer that has both a result and an error, or an error that is not one, is -32603", async () => {
    const both = await relay([REQ(1, "tools/list")], () =>
      json({ jsonrpc: "2.0", id: 1, result: {}, error: { code: -1, message: "x" } }),
    );
    expect(JSON.parse(both.stdout[0] as string)).toMatchObject({ id: 1, error: { code: -32603 } });
    const odd = await relay([REQ(1, "tools/list")], () =>
      json({ jsonrpc: "2.0", id: 1, error: "boom" }, 500),
    );
    expect(JSON.parse(odd.stdout[0] as string)).toMatchObject({ id: 1, error: { code: -32603 } });
  });

  /** A body of `chunks` megabyte-sized pieces, counting how many were taken from it. */
  function megabytes(chunks: number): { response: () => Response; pulled: () => number } {
    let pulled = 0;
    return {
      pulled: () => pulled,
      response: () => {
        let i = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (i >= chunks) {
              controller.close();
              return;
            }
            i += 1;
            pulled += 1;
            controller.enqueue(new Uint8Array(1024 * 1024).fill(0x78));
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
      },
    };
  }

  it("an answer is read as a stream with a cap of 8 MB: past it the reading stops and the request gets -32603 (review 2, N5: 16 answers of 8 MB are 128 MB)", async () => {
    const big = megabytes(64);
    const r = await relay([REQ(1, "tools/list")], () => big.response());
    expect(big.pulled()).toBeLessThanOrEqual(10);
    expect(r.stdout).toHaveLength(1);
    const line = JSON.parse(r.stdout[0] as string);
    expect(line).toMatchObject({ jsonrpc: "2.0", id: 1, error: { code: -32603 } });
    expect(line.error.message).toContain("8 MB");
    expect(r.stdout[0]?.length).toBeLessThan(1000);
  });

  it("an answer that says it is larger than the cap is not read at all", async () => {
    const big = megabytes(2);
    const r = await relay([REQ(1, "tools/list")], () => {
      const response = big.response();
      response.headers.set("Content-Length", String(64 * 1024 * 1024));
      return response;
    });
    expect(big.pulled()).toBeLessThanOrEqual(1);
    expect(JSON.parse(r.stdout[0] as string)).toMatchObject({ id: 1, error: { code: -32603 } });
  });

  it("an answer just under the cap still comes through whole", async () => {
    const text = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { pad: "y".repeat(7 * 1024 * 1024) },
    });
    const r = await relay([REQ(1, "tools/list")], () => json(text));
    expect(JSON.parse(r.stdout[0] as string).result.pad.length).toBe(7 * 1024 * 1024);
  });

  describe("at most 16 requests are in flight; the rest wait their turn", () => {
    it("40 requests: 16 go at once, the others as the first ones finish, and every one is answered", async () => {
      const gates = new Map<number, () => void>();
      let inFlight = 0;
      let peak = 0;
      const out: string[] = [];
      const f = fakeFetch((c) => {
        const id = (JSON.parse(c.body) as { id: number }).id;
        return () =>
          new Promise<Response>((resolve) => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            gates.set(id, () => {
              inFlight -= 1;
              resolve(OK(id, { id }));
            });
          });
      });
      const { io } = makeIo({
        env: { LKUP_API_TOKEN: TOKEN },
        fetch: f.fetch,
        stdout: { write: (chunk) => void out.push(chunk) },
      });
      const p = pipe();
      io.stdin = p.stream;
      const done = runCli(["mcp", "--server", SERVER], io);
      for (let id = 1; id <= 40; id++) p.send(`${REQ(id, "tools/list")}\n`);
      await vi.waitFor(() => expect(gates.size).toBe(16));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(gates.size).toBe(16);
      expect(f.calls).toHaveLength(16);
      // one finishes: the next waiting one starts
      gates.get(1)?.();
      await vi.waitFor(() => expect(gates.size).toBe(17));
      for (let id = 2; id <= 40; id++) {
        await vi.waitFor(() => expect(gates.has(id)).toBe(true));
        gates.get(id)?.();
      }
      p.end();
      expect(await done).toBe(0);
      expect(peak).toBeLessThanOrEqual(16);
      expect(out.map((l) => (JSON.parse(l) as { id: number }).id).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 40 }, (_, i) => i + 1),
      );
    });

    it("a request cancelled while it waits is never sent, and its answer is never written", async () => {
      const gates = new Map<number, () => void>();
      const out: string[] = [];
      const f = fakeFetch((c) => {
        const body = JSON.parse(c.body) as { id?: number };
        if (body.id === undefined) return new Response(null, { status: 202 });
        const id = body.id;
        return () =>
          new Promise<Response>((resolve) => gates.set(id, () => resolve(OK(id, { id }))));
      });
      const { io } = makeIo({
        env: { LKUP_API_TOKEN: TOKEN },
        fetch: f.fetch,
        stdout: { write: (chunk) => void out.push(chunk) },
      });
      const p = pipe();
      io.stdin = p.stream;
      const done = runCli(["mcp", "--server", SERVER], io);
      for (let id = 1; id <= 17; id++) p.send(`${REQ(id, "tools/list")}\n`);
      await vi.waitFor(() => expect(gates.size).toBe(16));
      p.send(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 17 } })}\n`,
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      for (let id = 1; id <= 16; id++) gates.get(id)?.();
      p.end();
      expect(await done).toBe(0);
      expect(gates.has(17)).toBe(false);
      expect(out.map((l) => (JSON.parse(l) as { id: number }).id)).not.toContain(17);
      expect(out).toHaveLength(16);
    });
  });
});

describe("lkup mcp: the lines it reads", () => {
  it("skips empty lines, drops a trailing CR, and handles a last line with no newline", async () => {
    const out: string[] = [];
    const f = fakeFetch((c) => OK((JSON.parse(c.body) as { id: number }).id));
    const { io } = makeIo({
      env: { LKUP_API_TOKEN: TOKEN },
      fetch: f.fetch,
      stdout: { write: (chunk) => void out.push(chunk) },
    });
    const p = pipe();
    io.stdin = p.stream;
    const done = runCli(["mcp", "--server", SERVER], io);
    const second = REQ(2, "tools/list");
    p.send(`\n${REQ(1, "tools/list")}\r\n   \n${second.slice(0, 20)}`);
    p.send(second.slice(20));
    p.end();
    expect(await done).toBe(0);
    expect(f.calls.map((c) => (JSON.parse(c.body) as { id: number }).id).sort()).toEqual([1, 2]);
    expect(f.calls[0]?.body.endsWith("\r")).toBe(false);
  });

  it("a line that is not JSON, an array and an invalid id go to stderr only, and nothing is sent", async () => {
    const r = await relay(
      [
        "{not json",
        "[1,2]",
        '"text"',
        JSON.stringify({ jsonrpc: "2.0", id: null, method: "x" }),
        JSON.stringify({ jsonrpc: "2.0", id: 1.5, method: "x" }),
      ],
      () => OK(1),
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toEqual([]);
    expect(r.calls).toEqual([]);
    expect(r.stderr).toContain("not JSON");
    expect(r.stderr).toContain("invalid id");
  });

  it("a message over 256 KB with an id is answered -32600 locally; without an id it is dropped", async () => {
    const big = "x".repeat(300 * 1024);
    const r = await relay(
      [
        REQ(4, "tools/call", { name: "whoami", arguments: { big } }),
        JSON.stringify({ jsonrpc: "2.0", method: "n", params: { big } }),
      ],
      () => OK(1),
    );
    expect(r.calls).toEqual([]);
    expect(r.stdout).toHaveLength(1);
    const line = JSON.parse(r.stdout[0] as string) as { id: number; error: { code: number } };
    expect(line.id).toBe(4);
    expect(line.error.code).toBe(-32600);
    expect(r.stderr).toContain("over 256 KB was dropped");
  });
});

describe("lkup mcp: concurrency, cancel and the end of input", () => {
  it("requests run at once and each answer is one whole write, whatever order they finish in", async () => {
    const writes: string[] = [];
    const gates = new Map<number, () => void>();
    const f = fakeFetch((c) => {
      const id = (JSON.parse(c.body) as { id: number }).id;
      return () => new Promise<Response>((resolve) => gates.set(id, () => resolve(OK(id, { id }))));
    });
    const { io } = makeIo({
      env: { LKUP_API_TOKEN: TOKEN },
      fetch: f.fetch,
      stdout: { write: (chunk) => void writes.push(chunk) },
    });
    const p = pipe();
    io.stdin = p.stream;
    const done = runCli(["mcp", "--server", SERVER], io);
    for (const id of [1, 2, 3, 4]) p.send(`${REQ(id, "tools/list")}\n`);
    await vi.waitFor(() => expect(gates.size).toBe(4)); // all four are in flight together
    for (const id of [3, 1, 4, 2]) gates.get(id)?.();
    p.end();
    expect(await done).toBe(0);
    expect(writes).toHaveLength(4);
    for (const w of writes) {
      expect(w.endsWith("\n")).toBe(true);
      expect(w.slice(0, -1)).not.toContain("\n");
      JSON.parse(w);
    }
    expect(writes.map((w) => (JSON.parse(w) as { id: number }).id)).toEqual([3, 1, 4, 2]);
  });

  it("notifications/cancelled is forwarded and aborts that request's fetch, whose answer is never written", async () => {
    const out: string[] = [];
    let aborted = false;
    const f = fakeFetch((c) => {
      const body = JSON.parse(c.body) as { id?: number; method: string };
      if (body.id === 7) {
        return () =>
          new Promise<Response>((_resolve, reject) => {
            (c.init.signal as AbortSignal).addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("aborted", "AbortError"));
            });
          });
      }
      return new Response(null, { status: 202 });
    });
    const { io, stderr } = makeIo({
      env: { LKUP_API_TOKEN: TOKEN },
      fetch: f.fetch,
      stdout: { write: (chunk) => void out.push(chunk) },
    });
    const p = pipe();
    io.stdin = p.stream;
    const done = runCli(["mcp", "--server", SERVER], io);
    p.send(`${REQ(7, "tools/call", { name: "list_records", arguments: {}, ...MODERN_META })}\n`);
    await vi.waitFor(() => expect(f.calls).toHaveLength(1));
    p.send(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } })}\n`,
    );
    p.end();
    expect(await done).toBe(0);
    expect(aborted).toBe(true);
    expect(out).toEqual([]);
    expect(f.calls.map((c) => c.headers["mcp-method"])).toEqual([
      "tools/call",
      "notifications/cancelled",
    ]);
    expect(stderr()).not.toContain("Could not reach");
  });

  it("on end of input it waits for the requests in flight, then exits 0", async () => {
    const out: string[] = [];
    const f = fakeFetch(
      () => () => new Promise<Response>((resolve) => setTimeout(() => resolve(OK(1)), 150)),
    );
    const { io } = makeIo({
      env: { LKUP_API_TOKEN: TOKEN },
      fetch: f.fetch,
      stdout: { write: (chunk) => void out.push(chunk) },
    });
    const p = pipe();
    io.stdin = p.stream;
    const done = runCli(["mcp", "--server", SERVER], io);
    p.send(`${REQ(1, "tools/list")}\n`);
    p.end();
    expect(await done).toBe(0);
    expect(out).toHaveLength(1); // the answer was written before the command returned
  });

  it("after 10 s of waiting at the end of input the requests left are given up", async () => {
    vi.useFakeTimers();
    const out: string[] = [];
    const f = fakeFetch(
      (c) => () =>
        new Promise<Response>((_resolve, reject) => {
          (c.init.signal as AbortSignal).addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    );
    const { io, stderr } = makeIo({
      env: { LKUP_API_TOKEN: TOKEN },
      fetch: f.fetch,
      stdout: { write: (chunk) => void out.push(chunk) },
    });
    const p = pipe();
    io.stdin = p.stream;
    const done = runCli(["mcp", "--server", SERVER], io);
    p.send(`${REQ(1, "tools/list")}\n`);
    p.end();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await done).toBe(0);
    expect(out).toEqual([]);
    expect(stderr()).toContain("given up");
  });
});
