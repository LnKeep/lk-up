// Contracts §121.16 test 5, second half: the factor token is no session anywhere. The list of routes
// is derived from the app itself (`createApp(...).routes`, which includes the sub-apps mounted by
// `app.route`), never written by hand: for every route under `/api/`, `/sync/` and `/blobs/`, a
// request carrying the half session's handle — as a bearer token and as `?token=` — gets the same
// answer as the same request with a random token of the same format, and never a success that
// needs a session.

import { ulid } from "@lkup/schema";
import { afterEach, describe, expect, it } from "vitest";
import {
  call,
  codeAt,
  enrolDirect,
  factorToken,
  newDevice,
  releaseServers,
  type SfWorld,
  sfWorld,
  signIn,
} from "./second-factor-testkit.ts";

afterEach(releaseServers);

const FIXED_ID = ulid(1_700_000_000_000);
const PREFIXES = ["/api/", "/sync/", "/blobs/"];

/**
 * Routes that answer the same to every caller by design (no session needed), so a success there
 * proves nothing about the token. A named exception is a line here, with the reason.
 */
const PUBLIC_BY_DESIGN: Array<{ method: string; path: RegExp; why: string }> = [];

/** GET and HEAD carry no body; every other method gets an empty object. */
const bodyFor = (method: string): unknown =>
  method === "GET" || method === "HEAD" ? undefined : {};

interface Probe {
  method: string;
  path: string;
  /** The route as registered, for messages. */
  route: string;
}

/** `/x/:id/y/:rest{.+}` → `/x/<id>/y/<id>`; `*` → a segment. */
function filled(path: string): string {
  return path
    .replace(/:[A-Za-z_]+(\{[^}]*\})?\??/g, FIXED_ID)
    .replace(/\*/g, "x")
    .replace(/\/{2,}/g, "/");
}

function probes(w: SfWorld): Probe[] {
  const seen = new Set<string>();
  const out: Probe[] = [];
  for (const route of w.app.routes) {
    if (route.method === "ALL") continue;
    if (!PREFIXES.some((p) => route.path.startsWith(p))) continue;
    const key = `${route.method} ${route.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method: route.method, path: filled(route.path), route: key });
  }
  return out;
}

function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

describe("the factor token is no session (contracts §121.5, §121.14)", () => {
  it("every route of the app answers the half session's handle exactly as a random token", async () => {
    const w = await sfWorld();
    enrolDirect(w, w.mona.person_id);
    w.s.runtime.secondFactor.setPolicy("everyone");
    // two handles: the factor step of Mona, the set-up step of Tom
    const handles = [
      factorToken(await signIn(w, w.mona, await newDevice())),
      factorToken(await signIn(w, w.tom, await newDevice())),
    ];
    const list = probes(w);
    // the list really contains the mounted sub-apps
    const routes = new Set(list.map((p) => p.route));
    for (const known of [
      "POST /api/sign-in",
      "POST /api/sign-in/factor",
      "GET /api/session",
      "POST /sync/push",
      "GET /sync/pull",
      "GET /sync/sse",
      "PUT /blobs/:sha/chunks/:index",
      "GET /api/admin/people",
      "GET /api/admin/audit",
      "GET /api/v1/work-orders",
    ]) {
      expect(routes.has(known), `${known} is in app.routes`).toBe(true);
    }
    expect(list.length).toBeGreaterThan(150);

    const withToken = (p: Probe, token: string, how: "bearer" | "query") =>
      call(
        w,
        p.method,
        how === "query" ? `${p.path}?token=${token}` : p.path,
        bodyFor(p.method),
        how === "bearer" ? { token } : {},
      );

    const mismatches: string[] = [];
    for (const handle of handles) {
      for (const p of list) {
        for (const how of ["bearer", "query"] as const) {
          const real = await withToken(p, handle, how);
          const random = await withToken(p, randomToken(), how);
          const none =
            how === "bearer" ? await call(w, p.method, p.path, bodyFor(p.method)) : random;
          if (real.status !== random.status) {
            mismatches.push(
              `${p.route} (${how}): factor token ${real.status}, random ${random.status}`,
            );
          }
          const exempt = PUBLIC_BY_DESIGN.some((e) => e.method === p.method && e.path.test(p.path));
          if (
            !exempt &&
            real.status >= 200 &&
            real.status < 300 &&
            !(none.status >= 200 && none.status < 300)
          ) {
            mismatches.push(
              `${p.route} (${how}): the factor token earned a ${real.status} that no token does`,
            );
          }
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("the handle works nowhere else but its own routes, where it is the body's factor_token", async () => {
    const w = await sfWorld();
    const { secret } = enrolDirect(w, w.mona.person_id);
    const handle = factorToken(await signIn(w, w.mona, await newDevice()));
    for (const [method, path] of [
      ["GET", "/api/session"],
      ["GET", "/sync/bootstrap"],
      ["GET", "/sync/pull?since=0&cursor=0"],
      ["POST", "/sync/push"],
      ["GET", "/api/admin/people"],
      ["GET", "/api/v1/work-orders"],
    ] as const) {
      const res = await call(w, method, path, method === "POST" ? { ops: [] } : undefined, {
        token: handle,
      });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
    // and it is still good for the factor step after all that
    const ok = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: handle,
      code: codeAt(w, secret, 1),
    });
    expect(ok.status).toBe(200);
  });
});
