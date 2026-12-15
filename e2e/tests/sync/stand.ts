// The stand: one Playwright request context against the sync server (self-signed TLS, so
// `ignoreHTTPSErrors`), typed JSON calls with a bearer token, and the "is the server there yet"
// probe every scenario uses to skip itself while track A's endpoints are not on main.

import { existsSync, readFileSync } from "node:fs";
import { type APIRequestContext, type APIResponse, request, test } from "@playwright/test";
import { ADMIN_FILE, CLIENT_VERSION, SYNC_URL } from "./env.ts";
import type { ErrorResponse, HealthResponse } from "./types.ts";

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

export interface CallOptions {
  token?: string;
  /** JSON body (objects) or raw bytes (`Buffer`); raw bodies need `contentType`. */
  body?: unknown;
  contentType?: string;
  /** Extra request headers (e.g. `X-Lkup-Unsynced`, contracts §10). */
  headers?: Record<string, string>;
}

export interface Reply<T> {
  status: number;
  /** Parsed JSON when the response was JSON, otherwise `undefined`. */
  body: T | undefined;
  response: APIResponse;
}

/** A non-2xx reply the caller did not expect. `code` is `error` or `code` from the JSON body. */
export class StandError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly body: unknown;
  constructor(what: string, status: number, body: unknown) {
    const code = codeOf(body);
    super(`${what} -> ${status}${code ? ` ${code}` : ""}`);
    this.name = "StandError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export function codeOf(body: unknown): string | undefined {
  if (body && typeof body === "object") {
    const b = body as Partial<ErrorResponse> & { code?: string };
    return b.code ?? b.error;
  }
  return undefined;
}

/** What `setup.ts` writes for the scenarios: the admin node with its keys and session. */
export interface SavedNode {
  url: string;
  instance_id: string;
  person_id: string;
  role: string;
  site_ids: string[];
  node_id: string;
  token: string;
  public_key: string;
  private_key: string;
}

export class Stand {
  readonly url: string;
  readonly api: APIRequestContext;

  private constructor(url: string, api: APIRequestContext) {
    this.url = url;
    this.api = api;
  }

  static async open(url = SYNC_URL): Promise<Stand> {
    const api = await request.newContext({ baseURL: url, ignoreHTTPSErrors: true });
    return new Stand(url, api);
  }

  async close(): Promise<void> {
    await this.api.dispose();
  }

  /** `GET /api/health`, or null when nothing answers (preview mode, server not started). */
  async health(): Promise<HealthResponse | null> {
    try {
      const r = await this.call<HealthResponse>("GET", "/api/health");
      return r.status === 200 ? (r.body ?? null) : null;
    } catch {
      return null;
    }
  }

  /**
   * Why the scenarios cannot run, or null when they can: no server, or a server whose
   * `/api/pair` is still the phase-0 stub (`404 not_found` for every `/api/*`).
   */
  async unavailableReason(): Promise<string | null> {
    const health = await this.health();
    if (!health) return `no server at ${this.url} (preview mode or not started)`;
    const probe = await this.call<ErrorResponse>("POST", "/api/pair", { body: {} });
    if (probe.status === 404) return "server without /api/pair yet (track A not merged)";
    return null;
  }

  async available(): Promise<boolean> {
    return (await this.unavailableReason()) === null;
  }

  /** The admin node saved by the setup project, or null when it did not run. */
  savedAdmin(): SavedNode | null {
    if (!existsSync(ADMIN_FILE)) return null;
    const saved = JSON.parse(readFileSync(ADMIN_FILE, "utf8")) as SavedNode;
    return saved.url === this.url ? saved : null;
  }

  /** Typed request; never throws on HTTP status, only on transport failure. */
  async call<T>(method: Method, path: string, opts: CallOptions = {}): Promise<Reply<T>> {
    // Every request declares the client version (contracts §7); harmless on /api/health.
    const headers: Record<string, string> = { "X-Lkup-Client": CLIENT_VERSION, ...opts.headers };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.contentType) headers["Content-Type"] = opts.contentType;
    const data = opts.body === undefined ? undefined : opts.body;
    const response = await this.api.fetch(path, {
      method,
      headers,
      data: data as string | Buffer | Record<string, unknown> | undefined,
      maxRedirects: 0,
    });
    const status = response.status();
    const type = response.headers()["content-type"] ?? "";
    let body: T | undefined;
    if (method !== "HEAD" && type.includes("application/json")) {
      body = (await response.json()) as T;
    }
    return { status, body, response };
  }

  /** Like `call`, but a non-2xx status throws `StandError`. */
  async expect<T>(method: Method, path: string, opts: CallOptions = {}): Promise<T> {
    const r = await this.call<T>(method, path, opts);
    if (r.status < 200 || r.status >= 300)
      throw new StandError(`${method} ${path}`, r.status, r.body);
    return r.body as T;
  }
}

/**
 * Opens the stand for a scenario file, or skips the whole file with the reason: the server is not
 * there, `/api/pair` is still a stub, or the setup project did not pair the admin.
 */
export async function standOrSkip(): Promise<Stand> {
  const stand = await Stand.open();
  const reason = await stand.unavailableReason();
  if (reason !== null) {
    await stand.close();
    test.skip(true, reason);
  }
  if (stand.savedAdmin() === null) {
    await stand.close();
    test.skip(true, "admin node not paired (sync-setup project skipped or failed)");
  }
  return stand;
}
