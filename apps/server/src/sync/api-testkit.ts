// Helpers of the REST API v1 tests (contracts §115): a record as an instance-signed write (the
// payload the engine's schemas want), a token and a call with it. The tests seed through
// `instanceOps` (bypassing the matrix on purpose: the world is the fixture, the API is what is
// tested) and read through `/api/v1`.

import { ulid } from "@lkup/schema";
import { expect } from "vitest";
import type { InstanceWrite } from "./runtime.ts";
import type { TestServer } from "./testkit.ts";

export const T0 = Date.UTC(2026, 9, 4, 15, 0, 0);
export const DAY = 86_400_000;

/** A `create` / `append` / `update` / `delete` as an instance-signed write at time `at`. */
export function rec(
  entity: string,
  payload: Record<string, unknown>,
  at: number,
  kind: InstanceWrite["kind"] = "create",
  id: string = ulid(at),
): InstanceWrite {
  const stamps =
    kind === "create"
      ? { created_at: at, updated_at: at }
      : kind === "update"
        ? { updated_at: at }
        : kind === "delete"
          ? { deleted_at: at }
          : { by: payload.by ?? ulid(1), at };
  return { entity, entity_id: id, kind, payload: { ...stamps, ...payload } };
}

/** Pushes writes as the instance and expects the engine to take every one. */
export async function seed(s: TestServer, writes: readonly InstanceWrite[]): Promise<void> {
  const res = await s.runtime.instanceOps(writes);
  expect(res.rejected, "seed refused").toEqual([]);
  s.clock.advance(1);
}

/**
 * A token for a person (made directly, as the admin route would); returns its secret and node id.
 * `assistantWrites` is the per-token switch of §123.12 (4): off unless the test says so.
 */
export async function tokenFor(
  s: TestServer,
  personId: string,
  scope: "read" | "write" | "calendar" = "read",
  days: number | null = 365,
  assistantWrites = false,
): Promise<{ secret: string; id: string }> {
  const made = await s.runtime.apiTokens.create({
    name: "test",
    personId,
    scope,
    days,
    by: personId,
    assistantWrites,
  });
  if (!made.ok) throw new Error(`token for ${personId}: ${made.error}`);
  return { secret: made.secret, id: made.row.node_id };
}

export interface ApiAnswer {
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
}

/** One call to `/api/v1…` with a bearer secret (none = no header). */
export async function api(
  s: TestServer,
  secret: string | null,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<ApiAnswer> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (secret !== null) headers.Authorization = `Bearer ${secret}`;
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await s.app.request(path.startsWith("/") ? path : `/api/v1/${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = { _text: text };
  }
  return { status: res.status, body, headers: res.headers };
}

/** Every record of a resource through the pages of `limit` (a cursor chain), as the API gives them. */
export async function listAll(
  s: TestServer,
  secret: string,
  path: string,
  params: Record<string, string> = {},
  limit = 100,
): Promise<{ data: Array<Record<string, unknown>>; pages: number; sync_token: string }> {
  const data: Array<Record<string, unknown>> = [];
  let cursor: string | null = null;
  let pages = 0;
  let syncToken = "";
  do {
    const q = new URLSearchParams({ ...params, limit: String(limit) });
    if (cursor) q.set("cursor", cursor);
    const a = await api(s, secret, `${path}?${q.toString()}`);
    expect(a.status, `${path}?${q.toString()} -> ${JSON.stringify(a.body)}`).toBe(200);
    data.push(...(a.body.data as Array<Record<string, unknown>>));
    cursor = a.body.next_cursor as string | null;
    syncToken = a.body.sync_token as string;
    pages += 1;
    expect(pages).toBeLessThan(10_000);
  } while (cursor);
  return { data, pages, sync_token: syncToken };
}
