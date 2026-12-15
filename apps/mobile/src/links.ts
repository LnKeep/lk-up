import { App } from "@capacitor/app";
import { Capacitor, type PluginListenerHandle } from "@capacitor/core";
import { type ConnectQr, parseConnectQr } from "./connect";

/**
 * Links opened from outside the app (plan 5.8): the phone's own camera reads a QR and hands the
 * link to the app, which then acts as if the in-app scanner had read it.
 *
 * - The plant or invite QR, `lkup://connect?...`: the app connects (and, with `invite=`, signs in).
 *   The scheme is declared in `Info.plist` (`CFBundleURLTypes`) and `AndroidManifest.xml`;
 *   `SceneDelegate` forwards it to Capacitor.
 * - A printed label, `https://qr.linekeeper.net/<kind>/<ulid>?s=<instance_id>` — `a` a machine
 *   (`apps/web/src/lib/asset-qr.ts`, the format is frozen), `l` a location, `p` a part — reaches
 *   the app as a universal link (iOS: `applinks:` in `App.entitlements`) or an Android app link
 *   (the `autoVerify` intent filter), both verified against the host's
 *   `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json`. The label page's
 *   "Open in the app" button sends the same label as `lkup://<kind>/<ulid>?s=…` for a phone that
 *   has the app but landed in the browser; it is normalised to the https form here, so the web side
 *   parses one form only (`apps/web/src/lib/asset-open.ts`).
 *
 * The link that launched the app is read once through `getLaunchUrl`, later ones arrive as
 * `appUrlOpen`. Any other link is ignored.
 */

/** The host of printed labels; the same string as `ASSET_QR_BASE` in `apps/web/src/lib/asset-qr.ts`. */
export const LABEL_LINK_HOST = "qr.linekeeper.net";

export type AppLink =
  | { kind: "connect"; qr: ConnectQr }
  /** A label in its https form; `apps/web` resolves it through the replica. */
  | { kind: "label"; url: string };

/** What a link handed to the app means, or null when it is none of ours. */
export function parseAppLink(url: string): AppLink | null {
  const value = url.trim();
  if (value === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol === "https:" || parsed.protocol === "http:") {
    return parsed.hostname.toLowerCase() === LABEL_LINK_HOST ? { kind: "label", url: value } : null;
  }
  if (parsed.protocol !== "lkup:") return null;
  // `URL` treats an unknown scheme as non-special: with `lkup://x/...` the host is `x`, with
  // `lkup:x/...` it is the first path segment.
  let host = parsed.host.toLowerCase();
  let rest = parsed.pathname;
  if (host === "") {
    const [first = "", ...more] = parsed.pathname.replace(/^\/+/, "").split("/");
    host = first.toLowerCase();
    rest = `/${more.join("/")}`;
  }
  if (host === "connect") {
    const qr = parseConnectQr(value);
    return qr ? { kind: "connect", qr } : null;
  }
  const id = /^\/([^/]+)\/?$/.exec(rest)?.[1];
  if (!/^[a-z]$/.test(host) || !id) return null;
  return { kind: "label", url: `https://${LABEL_LINK_HOST}/${host}/${id}${parsed.search}` };
}

/**
 * Delivers every link the app is opened with, parsed. Returns the unsubscribe function; a no-op
 * on the web.
 */
export function onAppLink(listener: (link: AppLink) => void): () => void {
  if (!Capacitor.isNativePlatform()) return () => {};
  let stopped = false;
  let handle: PluginListenerHandle | null = null;
  const deliver = (url: string | undefined) => {
    if (stopped || !url) return;
    const link = parseAppLink(url);
    if (link) listener(link);
  };
  void App.getLaunchUrl()
    .then((launch) => deliver(launch?.url))
    .catch(() => {});
  void App.addListener("appUrlOpen", (event) => deliver(event.url))
    .then((h) => {
      if (stopped) void h.remove();
      else handle = h;
    })
    .catch(() => {});
  return () => {
    stopped = true;
    void handle?.remove();
  };
}

/** A `lkup://connect?...` link as a connect QR, or null for any other link (labels included). */
export function parseConnectLink(url: string): ConnectQr | null {
  const link = parseAppLink(url);
  return link?.kind === "connect" ? link.qr : null;
}
