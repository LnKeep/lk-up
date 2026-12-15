// Client version gate (plan 5.2, 5.9; docs/PHASE1_CONTRACTS.md §7): clients older than
// MIN_CLIENT_VERSION are refused with 426 before any session check, so a phone whose sync
// protocol or client database contract is incompatible never talks to the log. Raise the
// constant by hand when such a contract changes; LKUP_MIN_CLIENT_VERSION overrides it at runtime.

import type { Context, Env, MiddlewareHandler } from "hono";

/** The oldest client the sync protocol and the client database contract still support. */
export const MIN_CLIENT_VERSION = "0.2.0";
/** What a request without the header (or `v`) is read as: the last release that sent none. */
export const IMPLIED_CLIENT_VERSION = "0.2.0";
export const CLIENT_VERSION_HEADER = "X-Lkup-Client";
/** Query parameter for `GET /sync/ws`, `GET /sync/sse` and blob views (no headers on sockets). */
export const CLIENT_VERSION_QUERY = "v";

export type SemverTuple = readonly [number, number, number];

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** `major.minor.patch` as numbers; pre-release and build metadata are ignored. Null when malformed. */
export function parseSemver(raw: string): SemverTuple | null {
  const m = SEMVER.exec(raw.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function isSemver(raw: string): boolean {
  return parseSemver(raw) !== null;
}

/** Negative when `a` is older than `b`, 0 when equal, positive when newer. Throws on a malformed input. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa) throw new TypeError(`not a SemVer version: "${a}"`);
  if (!pb) throw new TypeError(`not a SemVer version: "${b}"`);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export interface ClientVersionGateOptions {
  /** Also read `?v=`: sockets, `EventSource`, an `<iframe>` cannot set headers. */
  query?: boolean;
}

/**
 * The version a request declares: the header, `?v=` where allowed, else the implied version.
 * Null when the value is not SemVer.
 */
export function clientVersionOf(c: Context, opts: ClientVersionGateOptions = {}): string | null {
  const raw =
    c.req.header(CLIENT_VERSION_HEADER) ??
    (opts.query ? c.req.query(CLIENT_VERSION_QUERY) : undefined);
  const value = raw === undefined || raw.trim() === "" ? IMPLIED_CLIENT_VERSION : raw.trim();
  return isSemver(value) ? value : null;
}

/** `426 { error: "client_too_old", min_client_version, client_version }` for clients below `min`. */
export function clientVersionGate<E extends Env = Env>(
  min: string,
  opts: ClientVersionGateOptions = {},
): MiddlewareHandler<E> {
  if (!isSemver(min)) throw new TypeError(`min client version is not SemVer: "${min}"`);
  return async (c, next) => {
    const client = clientVersionOf(c, opts);
    if (client === null) {
      return c.json(
        { error: "invalid", detail: `${CLIENT_VERSION_HEADER} must be a SemVer version` },
        400,
      );
    }
    if (compareSemver(client, min) < 0) {
      return c.json(
        { error: "client_too_old", min_client_version: min, client_version: client },
        426,
      );
    }
    await next();
  };
}
