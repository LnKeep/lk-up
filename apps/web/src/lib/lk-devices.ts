// Connecting a LineKeeper On device from the phone app (contracts §146.1; STATUS → Next H.2). The
// device shows a QR of its own page, `http://<ip>:5000/lkup-connect#n=<one-time code>` (LK On
// `EQUIPMENT_SERVICE_PLAN.md` §3 M1); the app reads it and opens that page in the phone's browser
// with the link made here and a label of the asset added to the fragment:
//   <the QR's origin>/lkup-connect#n=<n>&link=<lkup://device?…>&asset=<code name>
// The page reads the three keys with `URLSearchParams` and clears the address at once. Everything
// travels in the fragment: it never reaches a server or a log. The page is a plain-http page on the
// plant's network, so only a device-looking address is followed: the link holds the device's key.

import type { LkDeviceInfo } from "./admin.ts";

/** The path of the device's connect page; nothing else is a device QR. */
export const DEVICE_PAGE_PATH = "/lkup-connect";

/** What the device's QR says: where its page is and the one-time code (`secrets.token_urlsafe`). */
export interface DeviceQr {
  /** `http://192.168.1.44:5000`: scheme, host and port, nothing else. */
  origin: string;
  /** `192.168.1.44:5000`, for the person to compare with the device's screen. */
  host: string;
  nonce: string;
}

const NONCE = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * An address that is on a plant's own network: a private IPv4 (10/8, 172.16/12, 192.168/16) or an
 * mDNS name (`<hostname>.local`), the two forms the device builds. `new URL` has already turned
 * any other spelling of an address (octal, hex, short) into dotted decimal.
 */
export function isLanHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host.endsWith(".local"))
    return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9-]+)*\.local$/.test(host);
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!octets) return false;
  const [a = 0, b = 0, c = 0, d = 0] = octets.slice(1).map(Number);
  if ([a, b, c, d].some((n) => n > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * The text a scanner read as the device's QR, or null when it is anything else: an http(s) address
 * with no login in it, on the plant's network (`isLanHost`), the path `/lkup-connect`, and a
 * fragment carrying `n=`. Other keys in the QR (`link`, `asset`) are not carried on.
 */
export function parseDeviceQr(text: string): DeviceQr | null {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.pathname !== DEVICE_PAGE_PATH || !isLanHost(url.hostname)) return null;
  const nonce = new URLSearchParams(url.hash.replace(/^#/, "")).get("n");
  if (nonce === null || !NONCE.test(nonce)) return null;
  return { origin: url.origin, host: url.host, nonce };
}

/** «A-12 Press 3»: the asset as the person knows it, shown on the device's page (not trusted there). */
export function assetLabel(asset: { code: string | null; name: string }): string {
  return asset.code ? `${asset.code} ${asset.name}` : asset.name;
}

/**
 * The address the phone's browser opens: the QR's own origin and code, then the link (`connect`,
 * which holds the device's key) and the asset's label, each encoded as one value.
 */
export function deviceOpenUrl(qr: DeviceQr, connect: string, label: string): string {
  return (
    `${qr.origin}${DEVICE_PAGE_PATH}#n=${encodeURIComponent(qr.nonce)}` +
    `&link=${encodeURIComponent(connect)}&asset=${encodeURIComponent(label)}`
  );
}

/** Where a link stands: made and waiting for its device, in use, or revoked. */
export type LkDeviceState = "waiting" | "connected" | "revoked";

export function lkDeviceState(
  device: Pick<LkDeviceInfo, "bound_at" | "revoked_at">,
): LkDeviceState {
  if (device.revoked_at !== null) return "revoked";
  return device.bound_at === null ? "waiting" : "connected";
}
