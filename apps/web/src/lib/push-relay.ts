// What an administrator pastes into Settings → Notifications → Push relay (contracts §179.3, 7c): the
// shape checks the card makes before it asks the server, so that a slip is named in words without a
// round trip. The server (`apps/server/src/sync/push-relay.ts`: `checkRelayUrl`, `relayKeyId`) checks
// the same rules again and is the one that counts; these two are the web's copy of them.

/** `lkrelay_<kid>.<sig>`: `kid` 16 of `[a-z2-7]`, `sig` 43 characters of base64url (§179.1 (f)). */
const RELAY_KEY_RE = /^lkrelay_([a-z2-7]{16})\.[A-Za-z0-9_-]{43}$/;
const RELAY_URL_MAX = 2048;

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "[::1]" ||
    host === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/**
 * The relay's address: `https://…`, or `http://` to a loopback host only (a relay run on the same
 * machine); no credentials, query or fragment. `url` is the address as the server will keep it.
 */
export function checkRelayUrl(raw: string): { ok: true; url: string } | { ok: false } {
  const text = raw.trim();
  if (text === "" || text.length > RELAY_URL_MAX) return { ok: false };
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { ok: false };
  }
  if (
    u.hostname === "" ||
    u.username !== "" ||
    u.password !== "" ||
    u.search !== "" ||
    u.hash !== ""
  ) {
    return { ok: false };
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopbackHost(u.hostname))) {
    return { ok: false };
  }
  return { ok: true, url: `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}` };
}

/** The key's id when `key` (trimmed) has the format `lkrelay_<kid>.<sig>`, else null. */
export function relayKeyId(key: string): string | null {
  return RELAY_KEY_RE.exec(key.trim())?.[1] ?? null;
}
