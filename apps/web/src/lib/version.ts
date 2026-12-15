/**
 * The app's own version (phase 1 tails §7). `__LKUP_VERSION__` is a Vite `define` filled from the
 * repo `VERSION` file in `vite.config.ts`; the dev server, the production build and vitest (which
 * merges the same config) all see the same value. The server compares it with its
 * `min_client_version` and answers `426 client_too_old` to an app that is behind.
 */
export const CLIENT_VERSION: string = __LKUP_VERSION__;

/** `major.minor.patch` as numbers; a pre-release suffix is ignored. Null for anything else. */
export function parseSemver(value: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim());
  if (!m || m[1] === undefined || m[2] === undefined || m[3] === undefined) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** Numeric SemVer order: negative when `a < b`, zero when equal. Unparseable values sort last. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return pa ? -1 : pb ? 1 : 0;
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** True when this app is older than `min` (the server's `min_client_version`). */
export function clientOlderThan(min: string): boolean {
  return parseSemver(min) !== null && compareSemver(CLIENT_VERSION, min) < 0;
}
