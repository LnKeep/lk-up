// Where a webhook may post (contracts §116.15). Only administrators write the URL, and the main use
// is an ERP or a script on the plant's own network, so private and loopback addresses are allowed.
// What is refused is the server's own listener (an administrator must not turn a webhook into a
// loop against this very API) and link-local addresses (cloud metadata services and the like).
// There is no DNS resolution, pinning or second check at send time: a name that resolves to the
// server or to a link-local address passes, which the section names as the residual risk. TLS
// certificates are always verified (`webhooks.ts` never switches that off).

import { hostname, networkInterfaces } from "node:os";
import { WEBHOOK_URL_MAX } from "@lkup/schema";
import { DEFAULT_PORT } from "../config.ts";

export type WebhookUrlError =
  | "url_invalid"
  | "url_scheme"
  | "url_credentials"
  | "url_self"
  | "url_link_local";

/** The server's own HTTPS listener: its port and the names it answers to (the certificate's SAN). */
export interface SelfListener {
  port: number;
  hosts: readonly string[];
}

/** What a unit test (or an app without `serverInfo`) uses: the default port and no extra names. */
export const DEFAULT_SELF: SelfListener = { port: DEFAULT_PORT, hosts: [] };

/** A `SelfListener` from the app's `serverInfo` (`port`, `san` of the certificate). */
export function selfListenerOf(
  info: { port: number; san: ReadonlyArray<{ value: string }> } | undefined,
): SelfListener {
  return info ? { port: info.port, hosts: info.san.map((s) => s.value) } : DEFAULT_SELF;
}

export type WebhookUrlCheck = { ok: true; url: string } | { ok: false; error: WebhookUrlError };

/** The host as compared: lower case, IPv6 brackets and a trailing dot off, a zone id off. */
function bare(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  const zone = h.indexOf("%");
  if (zone >= 0) h = h.slice(0, zone);
  return h.endsWith(".") ? h.slice(0, -1) : h;
}

function ipv4(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1, 5).map(Number);
  if (parts.some((n) => n > 255)) return null;
  return parts as [number, number, number, number];
}

/** The eight 16-bit groups of an IPv6 literal (`::` expanded, a dotted tail read), or null. */
function ipv6(host: string): number[] | null {
  if (!host.includes(":")) return null;
  let text = host;
  const tail = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(text);
  if (tail?.[1]) {
    const v4 = ipv4(tail[1]);
    if (!v4) return null;
    text = `${text.slice(0, text.length - tail[1].length)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const read = (s: string): number[] | null => {
    if (s === "") return [];
    const out: number[] = [];
    for (const g of s.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };
  const head = read(halves[0] ?? "");
  const rest = halves.length === 2 ? read(halves[1] ?? "") : [];
  if (!head || !rest) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - rest.length;
  if (fill < 1) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...rest];
}

/** The IPv4 address an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) carries, else null. */
function mappedV4(groups: readonly number[]): [number, number, number, number] | null {
  const [a, b, c, d, e, f, g, h] = groups;
  if (a !== 0 || b !== 0 || c !== 0 || d !== 0 || e !== 0 || f !== 0xffff) return null;
  return [(g ?? 0) >> 8, (g ?? 0) & 255, (h ?? 0) >> 8, (h ?? 0) & 255];
}

/** 127.0.0.0/8 and 0.0.0.0. */
function loopbackV4(v4: readonly number[]): boolean {
  return v4[0] === 127 || (v4[0] === 0 && v4[1] === 0 && v4[2] === 0 && v4[3] === 0);
}

/** 169.254.0.0/16. */
function linkLocalV4(v4: readonly number[]): boolean {
  return v4[0] === 169 && v4[1] === 254;
}

type Kind = "loopback" | "link_local" | "other";

/** What an IP literal (either family) is, or null when `host` is a name. */
function classifyIp(host: string): Kind | null {
  const v4 = ipv4(host);
  if (v4) return loopbackV4(v4) ? "loopback" : linkLocalV4(v4) ? "link_local" : "other";
  const v6 = ipv6(host);
  if (!v6) return null;
  const mapped = mappedV4(v6);
  if (mapped) return loopbackV4(mapped) ? "loopback" : linkLocalV4(mapped) ? "link_local" : "other";
  if (v6.slice(0, 7).every((g) => g === 0) && (v6[7] === 0 || v6[7] === 1)) return "loopback";
  // fe80::/10
  if (((v6[0] ?? 0) & 0xffc0) === 0xfe80) return "link_local";
  return "other";
}

/** Names and addresses this machine answers to, other than loopback (compared bare, lower case). */
function machineHosts(): Set<string> {
  const out = new Set<string>();
  const name = bare(hostname());
  if (name !== "") {
    out.add(name);
    out.add(`${name}.local`);
  }
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) out.add(bare(a.address));
  }
  return out;
}

function sameAddress(a: string, b: string): boolean {
  if (a === b) return true;
  const ia = ipv6(a);
  const ib = ipv6(b);
  return ia !== null && ib !== null && ia.length === 8 && ia.every((g, i) => g === ib[i]);
}

/**
 * Whether `host:port` is this server's own listener: the listener's effective port and a host the
 * server answers to (loopback in any spelling, a name or address of its certificate, this machine's
 * name, `.local` name and interface addresses).
 */
function isSelf(host: string, port: number, self: SelfListener): boolean {
  if (port !== self.port) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (classifyIp(host) === "loopback") return true;
  const known = [...self.hosts.map(bare), ...machineHosts()];
  return known.some((k) => sameAddress(k, host));
}

/**
 * Checks a webhook's URL for create and for a PATCH of `url`. `http:` or `https:` with a host, at
 * most 2000 characters, no `user:password@`; the server's own listener and link-local addresses
 * are refused. On success `url` is the trimmed text as typed.
 */
export function checkWebhookUrl(raw: unknown, self: SelfListener = DEFAULT_SELF): WebhookUrlCheck {
  if (typeof raw !== "string") return { ok: false, error: "url_invalid" };
  const text = raw.trim();
  if (text === "" || text.length > WEBHOOK_URL_MAX) return { ok: false, error: "url_invalid" };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: "url_invalid" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "url_scheme" };
  }
  if (url.hostname === "") return { ok: false, error: "url_invalid" };
  if (url.username !== "" || url.password !== "") return { ok: false, error: "url_credentials" };
  const host = bare(url.hostname);
  const port = url.port !== "" ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (isSelf(host, port, self)) return { ok: false, error: "url_self" };
  if (classifyIp(host) === "link_local") return { ok: false, error: "url_link_local" };
  return { ok: true, url: text };
}

/** The origin of a URL for the audit trail and the logs (a Slack URL's path is its secret). */
export function originOf(raw: string): string {
  try {
    return new URL(raw).origin;
  } catch {
    return "";
  }
}
