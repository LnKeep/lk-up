// The MCP endpoint (contracts §123.1–123.3): `POST /api/mcp`, Model Context Protocol over Streamable
// HTTP, stateless — every answer to a request is ONE `application/json` object (never SSE), no
// session, no GET stream, no batch — authenticated by the SAME bearer token as `/api/v1` through the
// very same `ApiGuard`. It speaks two eras on one endpoint: the stateless revision `2026-07-28`
// (version, capabilities and identity on every request in `_meta`; `server/discover`) and the
// `initialize` revisions before it (`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`); the era
// of a request is told by its own `_meta` (§123.2). The protocol facts were read on
// modelcontextprotocol.io (the «Verified» paragraph of §123).
//
// This file is the protocol: the HTTP envelope, the JSON-RPC checks, the era, the methods. The tools
// (`mcp-tools.ts`) are REST calls made in-process with the caller's own `Authorization` header — the
// MCP layer adds no authority and never reads the store, the database or the reader itself.
//
// OAuth discovery is reserved: `app.ts` answers `/.well-known/oauth-*` and `openid-configuration`
// with `404 { error: "not_found" }` (§123.3) so a client that probes it after a 401 does not take the
// SPA's `index.html` for metadata.

import type { Context, Hono } from "hono";
import type { ApiGuard } from "./api-guard.ts";
import { API_BODY_MAX, type ApiEnv, apiError } from "./api-http.ts";
import { assistantMayWrite } from "./api-tokens.ts";
import { readBodyCapped } from "./blobs.ts";
import { callMcpTool, listMcpTools, MCP_INSTRUCTIONS } from "./mcp-tools.ts";
import type { SyncRuntime } from "./runtime.ts";

export const MCP_PATH = "/api/mcp";
/** Revisions that carry version, identity and capabilities on every request. */
export const MCP_MODERN = ["2026-07-28"] as const;
/** Revisions that open with `initialize` (2024-11-05 only through the stdio relay: its HTTP clients open a GET stream). */
export const MCP_LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
/** What `server/discover` and a version error name. */
export const MCP_VERSIONS: readonly string[] = [...MCP_MODERN, ...MCP_LEGACY];
/** A legacy client that sends no `MCP-Protocol-Version` is read as this one (2025-11-25, transports). */
export const MCP_LEGACY_DEFAULT = "2025-03-26";
/** How long a client may keep `server/discover` and `tools/list` (milliseconds). */
export const MCP_TTL_MS = 300_000;

export const META_VERSION = "io.modelcontextprotocol/protocolVersion";
export const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
export const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

/** JSON-RPC and MCP error codes (the reserved sub-range -32020…-32099 is the specification's). */
export const RPC = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  headerMismatch: -32020,
  unsupportedVersion: -32022,
} as const;

type Json = Record<string, unknown>;
type RpcId = string | number;
type Era = "modern" | "legacy";

const isModern = (v: string): boolean => (MCP_MODERN as readonly string[]).includes(v);
const isLegacy = (v: string): boolean => (MCP_LEGACY as readonly string[]).includes(v);
const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export interface McpOptions {
  /**
   * The origins a browser page of the server's own may have (contracts §123.3 step 3): `https://` with
   * each name or address of the certificate and the listening port, read when a request comes (the
   * names change while the server runs). None when the server knows no names.
   */
  ownOrigins: () => ReadonlySet<string>;
  guard: ApiGuard;
  /** The `/api/v1` router: a tool call is a request to it, made in-process (§123.4). */
  v1: Hono<ApiEnv>;
  /** The product version (`VERSION`), named in `serverInfo`. */
  version: string;
}

/** A JSON-RPC error answer; the id is left out when the request's could not be read. */
function rpcError(
  c: Context,
  status: number,
  code: number,
  message: string,
  id?: RpcId,
  data?: unknown,
): Response {
  return c.json(
    {
      jsonrpc: "2.0",
      ...(id === undefined ? {} : { id }),
      error: { code, message, ...(data === undefined ? {} : { data }) },
    },
    status as 400,
  );
}

/** A header value with the `=?base64?…?=` sentinel decoded; null when the sentinel is malformed. */
export function decodeHeaderValue(value: string): string | null {
  const m = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(value);
  if (!m) return value;
  try {
    const bytes = Buffer.from(m[1] as string, "base64");
    if (bytes.toString("base64").replace(/=+$/, "") !== (m[1] as string).replace(/=+$/, "")) {
      return null;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** A control character (0x00–0x1f, 0x7f) in a header value or a decoded name. */
const hasControl = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};
const quote = (s: string): string => `'${s.length > 64 ? `${s.slice(0, 64)}…` : s}'`;

/**
 * The base URL of a tool's in-process REST request. It is never sent anywhere — the `/api/v1` router
 * answers it in this process — and it is a constant: the request's own Host header is not consulted.
 */
const INTERNAL_BASE = "http://lkup.internal";

export function registerMcp(app: Hono, runtime: SyncRuntime, opts: McpOptions): void {
  const { guard, v1, version, ownOrigins } = opts;
  const serverInfo = { name: "lkup", title: "LineKeeper Up", version };
  const meta = { [META_SERVER_INFO]: serverInfo };
  /** A result as both eras get it: `resultType` and the server's identity beside the payload (§123.2, v2). */
  const complete = (result: Json): Json => {
    const own = isRecord(result._meta) ? result._meta : {};
    return { ...result, resultType: "complete", _meta: { ...own, ...meta } };
  };

  app.all(MCP_PATH, async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      return await handle(c);
    } catch (err) {
      // Method and path only: a thrown message could carry a piece of the request.
      console.error(
        `[lkup] unhandled error on ${c.req.method} ${c.req.path} (${err instanceof Error ? err.name : "thrown"})`,
      );
      return rpcError(c, 500, RPC.internal, "Internal error");
    }
  });

  async function handle(c: Context): Promise<Response> {
    // 1. POST only
    if (c.req.method !== "POST") {
      c.header("Allow", "POST");
      return rpcError(c, 405, RPC.invalidRequest, "Use POST.");
    }
    // 2. a restore swaps the database
    if (runtime.restoring) return apiError(c, 503, "restoring");
    // 3. a browser page of another origin: an Origin must be one of the server's OWN https origins (the
    //    names its certificate carries, with its port). The Host header is not consulted: it is the
    //    caller's to set, so a check against it cannot tell a rebound name from the server's own. This
    //    only keeps other web pages out; what protects the endpoint is TLS with a certificate that
    //    names only the plant's addresses, and a bearer token in a header only (no ambient credential).
    const origin = c.req.header("origin");
    if (origin !== undefined && !ownOrigins().has(origin)) {
      return rpcError(c, 403, RPC.invalidRequest, "Origin not allowed");
    }
    // 4. a body declared over the limit
    const declared = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > API_BODY_MAX) return apiError(c, 413, "too_large");
    // 5. the token: the same verify as /api/v1 (401 invalid_token, 429 too_many_attempts)
    const verified = guard.verify(c, "mcp");
    if (verified instanceof Response) return verified;
    const { token, ip } = verified;
    // 5b. every authenticated POST counts ONE request of the token and touches it (contracts §123.4):
    //     a notification, an envelope error, a tool call that never reaches REST — all of it costs the
    //     server a lookup, a body read and a parse. A tools/call also counts each REST call it makes.
    const limited = guard.count(token, c, "mcp", false);
    if (limited) return limited;
    runtime.apiTokens.touch(token.node_id);
    // 6. JSON only
    if (!/^application\/json\s*(;|$)/i.test((c.req.header("content-type") ?? "").trim())) {
      return rpcError(c, 415, RPC.invalidRequest, "The body must be application/json.");
    }
    // 7. the body: one JSON-RPC object
    const bytes = await readBodyCapped(c.req.raw.body, API_BODY_MAX);
    if (bytes === null) return apiError(c, 413, "too_large");
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return rpcError(c, 400, RPC.parse, "Parse error");
    }
    if (Array.isArray(body)) {
      return rpcError(c, 400, RPC.invalidRequest, "Batches are not supported.");
    }
    const readable =
      isRecord(body) &&
      (typeof body.id === "string" || (typeof body.id === "number" && Number.isInteger(body.id)))
        ? (body.id as RpcId)
        : undefined;
    if (
      !isRecord(body) ||
      body.jsonrpc !== "2.0" ||
      typeof body.method !== "string" ||
      ("params" in body && body.params !== undefined && !isRecord(body.params)) ||
      ("id" in body && readable === undefined) ||
      "result" in body ||
      "error" in body
    ) {
      return rpcError(c, 400, RPC.invalidRequest, "Not a JSON-RPC 2.0 request.", readable);
    }
    const method = body.method;
    const params: Json = isRecord(body.params) ? body.params : {};
    // 8. a notification: accepted, nothing done
    if (!("id" in body)) {
      return new Response(null, { status: 202, headers: { "Cache-Control": "no-store" } });
    }
    const id = readable as RpcId;

    // 9. the era of the request (§123.2), and for a modern one its headers
    const rawMeta = params._meta;
    const metaVersion = isRecord(rawMeta) ? rawMeta[META_VERSION] : undefined;
    let era: Era;
    let protocolVersion: string | undefined;
    if (metaVersion !== undefined) {
      if (typeof metaVersion !== "string") {
        return rpcError(c, 400, RPC.invalidParams, `${META_VERSION} must be a string.`, id);
      }
      if (isModern(metaVersion)) {
        const caps = (rawMeta as Json)[META_CAPABILITIES];
        if (!isRecord(caps)) {
          return rpcError(c, 400, RPC.invalidParams, `${META_CAPABILITIES} is required.`, id);
        }
        era = "modern";
      } else if (isLegacy(metaVersion)) {
        era = "legacy";
      } else {
        return rpcError(c, 400, RPC.unsupportedVersion, "Unsupported protocol version", id, {
          supported: MCP_VERSIONS,
          requested: metaVersion,
        });
      }
      protocolVersion = metaVersion;
    } else {
      era = "legacy";
      const header = c.req.header("mcp-protocol-version");
      if (method !== "initialize") {
        if (header !== undefined && isModern(header)) {
          return rpcError(
            c,
            400,
            RPC.invalidParams,
            `A ${header} request must carry ${META_VERSION} and ${META_CAPABILITIES} in params._meta.`,
            id,
          );
        }
        if (header !== undefined && !isLegacy(header)) {
          return rpcError(c, 400, RPC.invalidRequest, "Unsupported MCP-Protocol-Version", id, {
            supported: MCP_VERSIONS,
          });
        }
        protocolVersion = header ?? MCP_LEGACY_DEFAULT;
      }
    }
    if (era === "modern") {
      const refusal = checkHeaders(c, method, params, protocolVersion as string, id);
      if (refusal) return refusal;
    }

    // 10. (counted at step 5b)

    // 11. the dispatch
    const ok = (result: Json): Response => c.json({ jsonrpc: "2.0", id, result: complete(result) });
    const fail = (status: number, code: number, message: string): Response =>
      rpcError(c, status, code, message, id);
    /** A method this era does not have: -32601, HTTP 404 in the modern era and 200 in the legacy one (v3). */
    const unknown = (): Response =>
      fail(era === "modern" ? 404 : 200, RPC.methodNotFound, "Method not found");

    switch (method) {
      case "server/discover":
        if (metaVersion === undefined) {
          return fail(
            400,
            RPC.invalidParams,
            `server/discover needs ${META_VERSION} in params._meta.`,
          );
        }
        if (era === "legacy") return unknown();
        return ok({
          supportedVersions: MCP_VERSIONS,
          capabilities: { tools: {} },
          instructions: MCP_INSTRUCTIONS,
          ttlMs: MCP_TTL_MS,
          cacheScope: "public",
        });
      case "initialize": {
        if (era !== "legacy") return unknown();
        const asked = params.protocolVersion;
        if (typeof asked !== "string") {
          return fail(200, RPC.invalidParams, "initialize needs params.protocolVersion.");
        }
        return ok({
          protocolVersion: isLegacy(asked) ? asked : "2025-11-25",
          capabilities: { tools: {} },
          serverInfo,
          instructions: MCP_INSTRUCTIONS,
        });
      }
      case "ping":
        // removed in 2026-07-28, kept for the clients that still send it
        return era === "legacy" ? ok({}) : unknown();
      case "tools/list":
        if (params.cursor !== undefined) {
          return fail(200, RPC.invalidParams, "tools/list has one page: no cursor.");
        }
        return ok({
          tools: listMcpTools(assistantMayWrite(token) ? "write" : "read"),
          ttlMs: MCP_TTL_MS,
          cacheScope: "private",
        });
      case "tools/call": {
        if (typeof params.name !== "string") {
          return fail(200, RPC.invalidParams, "tools/call needs params.name.");
        }
        if (params.arguments !== undefined && !isRecord(params.arguments)) {
          return fail(200, RPC.invalidParams, "params.arguments must be an object.");
        }
        const outcome = await callMcpTool(
          {
            v1,
            token,
            authorization: c.req.header("authorization") ?? "",
            origin: INTERNAL_BASE,
            ip,
            runtime,
          },
          params.name,
          params.arguments ?? {},
        );
        if (!outcome.ok) return fail(200, outcome.code, outcome.message);
        return ok(outcome.result);
      }
      default:
        // resources/*, prompts/*, subscriptions/listen, completion/complete, logging/setLevel, tasks/*
        return unknown();
    }
  }

  /** The request-metadata headers of a modern request (Streamable HTTP «Request Metadata»); 400 -32020 on a mismatch. */
  function checkHeaders(
    c: Context,
    method: string,
    params: Json,
    protocolVersion: string,
    id: RpcId,
  ): Response | null {
    const mismatch = (message: string): Response =>
      rpcError(c, 400, RPC.headerMismatch, `Header mismatch: ${message}`, id);
    const version = c.req.header("mcp-protocol-version");
    if (version === undefined) return mismatch("MCP-Protocol-Version is missing.");
    if (hasControl(version)) return mismatch("MCP-Protocol-Version has a control character.");
    if (version !== protocolVersion) {
      return mismatch(`MCP-Protocol-Version ${quote(version)} does not match the request body.`);
    }
    const mcpMethod = c.req.header("mcp-method");
    if (mcpMethod === undefined) return mismatch("Mcp-Method is missing.");
    if (hasControl(mcpMethod)) return mismatch("Mcp-Method has a control character.");
    if (mcpMethod !== method) {
      return mismatch(`Mcp-Method ${quote(mcpMethod)} does not match the request body.`);
    }
    if (method === "tools/call") {
      const raw = c.req.header("mcp-name");
      if (raw === undefined) return mismatch("Mcp-Name is missing.");
      const name = decodeHeaderValue(raw);
      if (name === null) return mismatch("Mcp-Name has a malformed base64 value.");
      if (hasControl(name)) return mismatch("Mcp-Name has a control character.");
      if (name !== params.name) {
        return mismatch(`Mcp-Name ${quote(name)} does not match the request body.`);
      }
    }
    return null;
  }
}
