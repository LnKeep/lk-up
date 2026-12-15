// `lkup mcp` — the stdio relay of the MCP server (contracts §123.9). A desktop assistant that can only
// start a program (Claude Desktop) starts this one: it reads JSON-RPC lines on stdin, POSTs each one,
// unchanged, to `<server>/api/mcp` with the bearer token, and writes each answer back as one line on
// stdout. It holds NO tool logic (the tools exist once, on the server) and no state but the protocol
// version a legacy `initialize` negotiated. stdout carries only JSON-RPC; everything else goes to
// stderr, and the token is never printed, never taken from an argument and never sent anywhere but
// the server's `Authorization` header. There is no code path that turns certificate checks off: a
// private CA is passed with `--ca-file` (Bun's `fetch` extension `tls.ca`, which adds it to the roots).
// The server is trusted, but the relay guards the way back as it guards the way out (review of §123,
// L6): an answer must carry the id of the request it answers, the line written is rebuilt from
// `{ jsonrpc, id, result | error }` so nothing else a server adds reaches the assistant, an answer is
// read as a stream with an 8 MB cap, and at most 16 requests are in flight at once (review 2, N5: the
// cap is per answer, so the relay can hold 16 x 8 MB = 128 MB of answers; at 32 x 32 MB it was a gigabyte).

import { readFileSync, statSync } from "node:fs";
import { parseArgs } from "../args.ts";
import type { Command } from "../command.ts";
import type { CliIo } from "../io.ts";
import { printHelp, usageError } from "../util.ts";

const NAME = "mcp";
const SUMMARY = "Relay an MCP client's stdio to the server's /api/mcp (AI assistants).";
const USAGE = "lkup mcp --server <https-url> [--ca-file <pem>] [--token-file <file>]";
const TOKEN_ENV = "LKUP_API_TOKEN";
const TOKEN_SHAPE = /^lkup_[A-Za-z0-9_-]{43}$/;
/** Anything shaped like a token is hidden from every line written to stderr. */
const TOKEN_LIKE = /lkup_[A-Za-z0-9_-]{8,}/g;
/** The server's own limit for one message (`API_BODY_MAX`). */
const MESSAGE_MAX_BYTES = 256 * 1024;
/** A line longer than this is dropped without being parsed (its id cannot be read cheaply). */
const LINE_MAX_CHARS = 4 * 1024 * 1024;
/** One request to the server; a tool call is a few REST calls, so this is generous. */
const REQUEST_TIMEOUT_MS = 120_000;
/** After stdin closes, requests still in flight get this long. */
const DRAIN_MS = 10_000;
/** An answer larger than this is dropped (read as a stream, so the rest is never taken from the connection). */
const ANSWER_MAX_BYTES = 8 * 1024 * 1024;
/** Requests to the server at once; the rest wait for a place. Worst case held: this many answers of the cap above. */
const MAX_IN_FLIGHT = 16;

const META_VERSION = "io.modelcontextprotocol/protocolVersion";

const BODY = [
  "Starts as an MCP server on standard input and output, for an assistant that starts programs",
  "(Claude Desktop). Each line the assistant writes is sent as it is to <server>/api/mcp and the",
  "answer is written back as one line. Nothing else is printed on stdout.",
  "",
  "  --server <https-url>   the plant server, e.g. https://plant-pc:8420 (https only)",
  "  --ca-file <pem>        the plant's CA certificate (the server's /trust page, or",
  "                         `lkup trust export --to lkup-ca.pem` on its PC); it is added to the",
  "                         roots this computer already trusts. Certificate checks cannot be turned off.",
  "  --token-file <file>    a file holding the API token (Settings -> API); else the environment",
  `                         variable ${TOKEN_ENV}. The token is never taken from an argument.`,
  "",
  'A "Read only" token is enough for an assistant that only looks things up.',
  "Exit codes: 0 when standard input ends, 2 for bad arguments or a missing token.",
].join("\n");

/** Bun's fetch extension; the standard `RequestInit` does not declare it. */
interface FetchInitWithTls extends RequestInit {
  tls?: { ca?: string };
}

type Json = Record<string, unknown>;
type RpcId = string | number;

const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const readableId = (v: unknown): RpcId | undefined =>
  typeof v === "string" || (typeof v === "number" && Number.isInteger(v)) ? v : undefined;

/** A header value that survives HTTP as it is: printable ASCII without a leading or trailing space. */
const isPlainHeader = (value: string): boolean =>
  /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value);

/**
 * `Mcp-Name` (Streamable HTTP, «Request Metadata»): the name as it is when it is plain visible ASCII
 * that does not look like the sentinel; else `=?base64?<UTF-8 in base64>?=`.
 */
export function mcpNameHeader(name: string): string {
  const looksLikeSentinel = /^=\?base64\?.*\?=$/s.test(name);
  if (isPlainHeader(name) && !looksLikeSentinel) return name;
  return `=?base64?${Buffer.from(name, "utf8").toString("base64")}?=`;
}

/** Characters some line readers also split on (NEL, line and paragraph separator): kept out of the output. */
const LINE_SEPARATORS = [0x85, 0x2028, 0x2029].map((code) => String.fromCharCode(code));

/** One line of JSON with no raw line separator in it (the stdio transport forbids embedded newlines). */
function oneLine(value: unknown): string {
  let text = JSON.stringify(value);
  for (const ch of LINE_SEPARATORS) {
    const escaped = `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
    text = text.split(ch).join(escaped);
  }
  return text;
}

/** Text a person may read: control characters out, at most `max` characters. */
function tidy(text: string, max = 300): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
  const clean = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * The body of an answer as text, read as a stream; null when it is longer than `max` bytes (declared
 * or counted) — the reading stops there and the connection's rest is cancelled, never buffered.
 */
async function readCapped(response: Response, max: number): Promise<string | null> {
  const declared = Number(response.headers.get("content-length"));
  const body = response.body;
  if (Number.isFinite(declared) && declared > max) {
    await body?.cancel().catch(() => undefined);
    return null;
  }
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
}

/**
 * The line to write for a server's JSON-RPC answer to the request `id`: built from `jsonrpc`, `id`
 * and the `result` or the `error` (code, message, data) only. A `problem` when the answer is not one for
 * this request: it names another id, has both a result and an error, or an error that is not one.
 */
function rebuild(rpc: Json, id: RpcId): { line: Json } | { problem: string } {
  if ("id" in rpc && rpc.id !== undefined && rpc.id !== id) {
    return { problem: "LineKeeper Up answered with another id; the answer was dropped" };
  }
  const invalid = { problem: "LineKeeper Up sent an answer that is not a valid JSON-RPC answer" };
  const hasResult = "result" in rpc;
  const hasError = "error" in rpc;
  if (hasResult === hasError) return invalid;
  if (hasResult) return { line: { jsonrpc: "2.0", id, result: rpc.result } };
  const error = rpc.error;
  if (!isRecord(error) || !Number.isInteger(error.code) || typeof error.message !== "string") {
    return invalid;
  }
  return {
    line: {
      jsonrpc: "2.0",
      id,
      error: {
        code: error.code,
        message: error.message,
        ...(error.data === undefined ? {} : { data: error.data }),
      },
    },
  };
}

interface Settings {
  endpoint: string;
  host: string;
  token: string;
  ca?: string;
}

/** The codes of a certificate that does not chain to a trusted root (Node's and Bun's names). */
const UNTRUSTED = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "CERT_UNTRUSTED",
  "CERT_SIGNATURE_FAILURE",
  "CERT_CHAIN_TOO_LONG",
]);

const VALUE_FLAGS = ["--server", "--ca-file", "--token-file"];

/** Arguments that must never be accepted: a secret on a command line is visible to every process. */
const TOKEN_FLAGS = new Set(["--token", "--api-token", "--bearer", "--secret", "--authorization"]);

function refuseArguments(io: CliIo, parsed: ReturnType<typeof parseArgs>): number {
  const flagName = (arg: string): string => (arg.startsWith("--") ? arg.split("=")[0] : "") ?? "";
  const stray = [...parsed.unknown, ...parsed.positionals];
  // Whatever the form (`--token x`, `--token=x`, a bare value), nothing of it is echoed back.
  if (stray.some((arg) => TOKEN_FLAGS.has(flagName(arg)) || /lkup_[A-Za-z0-9_-]{8,}/.test(arg))) {
    return usageError(
      io,
      USAGE,
      `a token is never taken from an argument: put it in a file (--token-file) or in ${TOKEN_ENV}`,
    );
  }
  const first = parsed.unknown[0];
  if (first !== undefined) {
    const name = flagName(first);
    if (VALUE_FLAGS.includes(first)) {
      return usageError(io, USAGE, `'${name}' needs a value`);
    }
    return usageError(io, USAGE, `unexpected argument '${name === "" ? "-" : name}'`);
  }
  return usageError(io, USAGE, "unexpected positional argument");
}

function readSettings(
  args: string[],
  io: CliIo,
): { ok: true; settings: Settings } | { ok: false; code: number } {
  const parsed = parseArgs(args, { valueFlags: VALUE_FLAGS });
  if (parsed.unknown.length > 0 || parsed.positionals.length > 0) {
    return { ok: false, code: refuseArguments(io, parsed) };
  }
  const fail = (message: string): { ok: false; code: number } => ({
    ok: false,
    code: usageError(io, USAGE, message),
  });

  const serverFlag = parsed.flags.get("--server");
  if (typeof serverFlag !== "string") return fail("--server <https-url> is required");
  let url: URL;
  try {
    url = new URL(serverFlag);
  } catch {
    return fail("--server is not a valid address; write it as https://host:port");
  }
  if (url.protocol !== "https:") {
    return fail("--server must be an https address: the token travels in every request");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return fail("--server must be a plain address: no credentials, query or fragment");
  }
  const endpoint = `${url.origin}${url.pathname.replace(/\/+$/, "")}/api/mcp`;

  let token: string | undefined;
  const tokenFile = parsed.flags.get("--token-file");
  if (typeof tokenFile === "string") {
    try {
      token = readFileSync(tokenFile, "utf8").trim();
      if (
        (io.platform ?? process.platform) !== "win32" &&
        (statSync(tokenFile).mode & 0o044) !== 0
      ) {
        io.stderr.write(
          `lkup mcp: warning: the token file is readable by other users; run chmod 600 on it\n`,
        );
      }
    } catch {
      return fail("the token file cannot be read");
    }
  } else {
    token = io.env[TOKEN_ENV]?.trim();
  }
  if (token === undefined || token === "") {
    return fail(`no token: use --token-file <file> or set ${TOKEN_ENV}`);
  }
  if (!TOKEN_SHAPE.test(token)) {
    return fail(
      "the token is not an API token (it starts with lkup_ and is made in Settings -> API)",
    );
  }

  let ca: string | undefined;
  const caFile = parsed.flags.get("--ca-file");
  if (typeof caFile === "string") {
    try {
      ca = readFileSync(caFile, "utf8");
    } catch {
      return fail("the CA file cannot be read");
    }
    if (!ca.includes("-----BEGIN CERTIFICATE-----")) {
      return fail("the CA file is not a PEM certificate");
    }
  }
  return { ok: true, settings: { endpoint, host: url.host, token, ...(ca ? { ca } : {}) } };
}

/** The sentence for a failed connection; a certificate problem says how to get the CA. */
function reasonFor(err: unknown, s: Settings): string {
  const code = isRecord(err) && typeof err.code === "string" ? err.code : "";
  const hostname = s.host.replace(/:\d+$/, "");
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") {
    return `the certificate does not name ${hostname}: use an address listed in Settings -> Server`;
  }
  if (code === "CERT_HAS_EXPIRED" || code === "CERT_NOT_YET_VALID") {
    return "the certificate is expired or not valid yet: check the clocks of this computer and of the server";
  }
  if (UNTRUSTED.has(code)) {
    const how = `get the plant's CA from https://${s.host}/trust (or run \`lkup trust export --to lkup-ca.pem\` on the server's PC)`;
    return s.ca === undefined
      ? `the certificate is not trusted: ${how} and pass it with --ca-file`
      : `the certificate is not trusted by the --ca-file given: ${how}`;
  }
  if (/^(ERR_TLS|ERR_SSL|SSL|CERT_|X509)/.test(code)) return `the TLS handshake failed (${code})`;
  if (code === "ConnectionRefused" || code === "ECONNREFUSED") {
    return "connection refused: is the server running, and is the address right?";
  }
  if (code === "ConnectionClosed" || code === "ECONNRESET") return "the connection was closed";
  if (err instanceof Error && err.message !== "") return tidy(err.message);
  return "the request failed";
}

/** The relay proper: lines in, lines out. */
async function relay(
  settings: Settings,
  io: CliIo,
  stdin: AsyncIterable<Uint8Array>,
): Promise<number> {
  const { endpoint, token, ca } = settings;
  const doFetch = io.fetch ?? fetch;
  interface Entry {
    controller: AbortController;
    cancelled: boolean;
  }
  /** The requests with an id that were sent or are waiting for a place, by id: what a cancel finds. */
  const inflight = new Map<string, Entry>();
  const running = new Set<Promise<void>>();
  /** At most MAX_IN_FLIGHT requests are with the server; the others wait here in order. */
  let active = 0;
  const waiting: Array<() => void> = [];
  const acquire = (): Promise<void> => {
    if (active < MAX_IN_FLIGHT) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => waiting.push(resolve));
  };
  const release = (): void => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };
  /** The protocol version the last relayed `initialize` settled on; the header of later legacy requests. */
  let legacyVersion: string | undefined;

  const scrubStderr = (text: string): string => {
    let out = text.replace(TOKEN_LIKE, "lkup_…");
    if (token !== "") out = out.split(token).join("lkup_…");
    return out;
  };
  const note = (text: string): void => {
    io.stderr.write(`${scrubStderr(`lkup mcp: ${text}`)}\n`);
  };
  /** One whole line, the secret out of it should a server ever echo it. */
  const emit = (value: unknown): void => {
    io.stdout.write(`${oneLine(value).split(token).join("lkup_…")}\n`);
  };
  const rpcFail = (id: RpcId, code: number, message: string): void => {
    emit({ jsonrpc: "2.0", id, error: { code, message } });
  };

  async function exchange(
    message: Json,
    raw: string,
    id: RpcId | undefined,
    entry: Entry | undefined,
  ): Promise<void> {
    const method = typeof message.method === "string" ? message.method : undefined;
    const params = isRecord(message.params) ? message.params : {};
    const failed = (text: string, status?: number): void => {
      if (id === undefined) note(`${status === undefined ? "" : `HTTP ${status}: `}${text}`);
      else if (!entry?.cancelled) rpcFail(id, -32603, text);
    };

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    };
    if (method !== undefined && isPlainHeader(method)) headers["Mcp-Method"] = method;
    if (method === "tools/call" && typeof params.name === "string") {
      headers["Mcp-Name"] = mcpNameHeader(params.name);
    }
    const meta = isRecord(params._meta) ? params._meta[META_VERSION] : undefined;
    const version =
      typeof meta === "string" ? meta : method === "initialize" ? undefined : legacyVersion;
    if (version !== undefined && isPlainHeader(version)) headers["MCP-Protocol-Version"] = version;

    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = entry ? AbortSignal.any([entry.controller.signal, timeout]) : timeout;
    const init: FetchInitWithTls = {
      method: "POST",
      headers,
      body: raw,
      signal,
      redirect: "error",
      ...(ca ? { tls: { ca } } : {}),
    };

    const send = async (): Promise<void> => {
      let response: Response;
      try {
        response = await doFetch(endpoint, init);
      } catch (err) {
        if (entry?.cancelled) return;
        const why = timeout.aborted
          ? `timed out after ${REQUEST_TIMEOUT_MS / 1000} s`
          : reasonFor(err, settings);
        failed(`Could not reach ${new URL(endpoint).origin}: ${why}`);
        return;
      }
      if (response.status === 202) return;
      let text: string | null;
      try {
        text = await readCapped(response, ANSWER_MAX_BYTES);
      } catch (err) {
        if (entry?.cancelled) return;
        failed(
          `Could not reach ${new URL(endpoint).origin}: ${timeout.aborted ? "timed out" : reasonFor(err, settings)}`,
        );
        return;
      }
      if (entry?.cancelled) return;
      if (text === null) {
        failed("LineKeeper Up answered more than 8 MB; the answer was dropped", response.status);
        return;
      }

      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      const rpc =
        isRecord(body) && body.jsonrpc === "2.0" && ("result" in body || "error" in body)
          ? body
          : undefined;
      if (rpc !== undefined && (response.ok || "error" in rpc)) {
        if (id === undefined) {
          note(`the server answered a notification with ${response.status}`);
          return;
        }
        const rebuilt = rebuild(rpc, id);
        if ("problem" in rebuilt) {
          failed(rebuilt.problem, response.status);
          return;
        }
        if (
          method === "initialize" &&
          isRecord(rpc.result) &&
          typeof rpc.result.protocolVersion === "string"
        ) {
          legacyVersion = rpc.result.protocolVersion;
        }
        emit(rebuilt.line);
        return;
      }
      // Not a JSON-RPC answer: a REST-style refusal (401, 413, 429, 503), a proxy's page, nothing useful.
      let said = `LineKeeper Up answered ${response.status}`;
      if (isRecord(body) && typeof body.error === "string") {
        said += ` ${tidy(body.error, 60)}`;
        if (typeof body.message === "string") said += `: ${tidy(body.message)}`;
      } else {
        said += response.ok
          ? ": not a JSON-RPC answer"
          : `${response.statusText ? ` ${tidy(response.statusText, 60)}` : ""}: not a JSON answer`;
      }
      const retry = Number(response.headers.get("retry-after"));
      if (response.status === 429 && Number.isFinite(retry) && retry > 0) {
        said += ` Retry after ${Math.ceil(retry)} s.`;
      }
      failed(said, response.status);
    };
    await send();
  }

  function handleLine(raw: string): void {
    if (raw.trim() === "") return;
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      note("a line that is not JSON was dropped");
      return;
    }
    if (!isRecord(message)) {
      note("a line that is not a JSON-RPC message was dropped");
      return;
    }
    const hasId = "id" in message;
    const id = readableId(message.id);
    if (hasId && id === undefined) {
      note("a message with an invalid id was dropped");
      return;
    }
    if (Buffer.byteLength(raw, "utf8") > MESSAGE_MAX_BYTES) {
      if (id !== undefined)
        rpcFail(id, -32600, `The message is larger than ${MESSAGE_MAX_BYTES} bytes.`);
      else note("a message over 256 KB was dropped");
      return;
    }
    if (message.method === "notifications/cancelled" && isRecord(message.params)) {
      const target = readableId(message.params.requestId);
      const pending = target === undefined ? undefined : inflight.get(JSON.stringify(target));
      if (pending) {
        pending.cancelled = true;
        pending.controller.abort();
      }
    }
    const entry: Entry | undefined =
      id === undefined ? undefined : { controller: new AbortController(), cancelled: false };
    const key = id === undefined ? "" : JSON.stringify(id);
    if (entry) inflight.set(key, entry);
    const job = (async (): Promise<void> => {
      await acquire();
      try {
        // cancelled while it waited for a place: never sent
        if (entry?.cancelled) return;
        await exchange(message, raw, id, entry);
      } finally {
        release();
        if (entry && inflight.get(key) === entry) inflight.delete(key);
      }
    })().catch(() => {
      note("a request failed unexpectedly");
    });
    running.add(job);
    void job.finally(() => running.delete(job));
  }

  note(`relaying to ${endpoint}`);

  const decoder = new TextDecoder("utf-8");
  let pending = "";
  let skipping = false;
  const take = (text: string): void => {
    pending += text;
    for (;;) {
      const nl = pending.indexOf("\n");
      if (nl < 0) break;
      const line = pending.slice(0, nl).replace(/\r$/, "");
      pending = pending.slice(nl + 1);
      if (skipping) skipping = false;
      else handleLine(line);
    }
    if (pending.length > LINE_MAX_CHARS) {
      note("a line over 4 MB was dropped");
      pending = "";
      skipping = true;
    }
  };
  for await (const chunk of stdin) {
    take(decoder.decode(chunk, { stream: true }));
  }
  take(decoder.decode());
  if (pending !== "" && !skipping) handleLine(pending.replace(/\r$/, ""));

  // stdin closed: the requests in flight get a few seconds, then the rest are given up.
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const drained = await Promise.race([
    Promise.allSettled([...running]).then(() => true),
    new Promise<boolean>((resolve) => {
      drainTimer = setTimeout(() => resolve(false), DRAIN_MS);
    }),
  ]);
  clearTimeout(drainTimer);
  if (!drained) {
    for (const entry of inflight.values()) {
      entry.cancelled = true;
      entry.controller.abort();
    }
    note("standard input closed with requests still waiting; they were given up");
  }
  return 0;
}

export const mcpCommand: Command = {
  name: NAME,
  summary: SUMMARY,
  usage: USAGE,
  async run(args, io) {
    if (args.includes("--help") || args.includes("-h")) {
      return printHelp(io, NAME, SUMMARY, USAGE, BODY);
    }
    const read = readSettings(args, io);
    if (!read.ok) return read.code;
    if (io.stdin === undefined) {
      io.stderr.write("lkup mcp: there is no standard input to read\n");
      return 2;
    }
    return relay(read.settings, io, io.stdin);
  },
};
