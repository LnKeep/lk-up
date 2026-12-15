// How a device is reached by a notification (contracts §177.1 (d)): the pure reader behind the line
// in Settings → My notifications — «Phone: local push on <network> / internet push / none». It reads
// what the server knows (`streams` of `GET /api/session/notifications`, §174.5: which devices of the
// person hold the notification stream, and of which kind), the plant's Wi-Fi names the person's
// sites carry (`site.wifi_ssids`) and whether this device is registered with the push relay (the `push`
// field of the same answer, §179.2, through `channelRelayOf`). It reads nothing else, so the phone
// service (J.4 / J.5) and the relay (J.7) change the line only by being there to feed it.

import { siteWifiSsids } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";

/** One device of `streams` (§174.5): its node, and `service` (the phone's background service) or `app`. */
export interface ChannelStream {
  node_id: string;
  via: "app" | "service";
}

/** A site of the person: its name and the Wi-Fi networks it names. */
export interface ChannelSite {
  name: string;
  ssids: readonly string[];
}

/** J.7's registry entry for this device; the reader is told `null` when the server says nothing of it. */
export interface ChannelRelay {
  registered: boolean;
}

/** The `push` field of `GET /api/session/notifications` (§179.2) as the reader takes it. */
export interface ChannelPush {
  relay: "off" | "on" | "error";
  /** This device's registration, as long as it still holds. */
  device: object | null;
}

/**
 * What the push relay is for this device: `off` (no relay set), `error` (the relay refuses the server's
 * key), `registered` (the relay works and holds this device's token), `unregistered` (it works, this
 * device has no token with it), `unavailable` (this build of the app cannot register with Apple's push
 * service at all, §180.4 — only when the phone says so). `null`: the server sends no `push` (older than
 * §179) and the phone says nothing.
 */
export type PushState = "off" | "error" | "registered" | "unregistered" | "unavailable";

/**
 * The iPhone's own registration with APNs (`status().push`, §180.4); only `unavailable` changes the line:
 * it is a fact about this build, true whatever the server's relay is, and nothing the relay's setting can fix.
 */
export type DevicePushState = "pending" | "registered" | "unavailable" | "denied";

export function pushStateOf(
  push: ChannelPush | null | undefined,
  device?: DevicePushState | null,
): PushState | null {
  if (device === "unavailable") return "unavailable";
  if (!push) return null;
  if (push.relay === "off") return "off";
  if (push.relay === "error") return "error";
  return push.device !== null ? "registered" : "unregistered";
}

/**
 * The reader's `relay` argument (§179.6): `{ registered }` is true only while the relay works and
 * holds this device's token; `null` when the server sends no `push`.
 */
export function channelRelayOf(push: ChannelPush | null | undefined): ChannelRelay | null {
  const state = pushStateOf(push);
  return state === null ? null : { registered: state === "registered" };
}

export interface NotifyChannel {
  /**
   * `local`: this device holds a `service` stream (the phone's service is connected to the server on
   * the plant's network); `internet`: it is registered with the relay; `none`: neither.
   */
  kind: "local" | "internet" | "none";
  /** This device holds an `app` stream: the app is open in front. (The presence record has one `via`: a `service` stream wins.) */
  appOpen: boolean;
  /** The networks of the person's sites, in site-name order, each once; what a local push is «on». */
  ssids: string[];
}

/**
 * The Wi-Fi networks of the person's sites, in site-name order, each once (§177's order): what a local push
 * is «on», and what the iPhone's notification extension is told to match (§180.3).
 */
export function plantSsidsOf(sites: readonly ChannelSite[]): string[] {
  const ssids: string[] = [];
  for (const site of [...sites].sort((a, b) => a.name.localeCompare(b.name))) {
    for (const name of site.ssids) if (!ssids.includes(name)) ssids.push(name);
  }
  return ssids;
}

/**
 * The channel of the device `deviceId`. `streams` is the server's list (`null` / absent: an older
 * server, nothing is known), `sites` the person's sites, `relay` this device's relay registration
 * (`channelRelayOf`) or `null` (unknown).
 */
export function notifyChannelOf(
  streams: readonly ChannelStream[] | null | undefined,
  deviceId: string | null,
  sites: readonly ChannelSite[],
  relay: ChannelRelay | null,
): NotifyChannel {
  const mine = deviceId === null ? undefined : streams?.find((s) => s.node_id === deviceId);
  const ssids = plantSsidsOf(sites);
  const kind = mine?.via === "service" ? "local" : relay?.registered === true ? "internet" : "none";
  return { kind, appOpen: mine?.via === "app", ssids };
}

/** The replica's site rows as the reader takes them (a site without a name reads as an empty one). */
export function channelSitesOf(states: readonly EditableState[]): ChannelSite[] {
  return states.map((s) => ({
    name: typeof s.fields.name === "string" ? s.fields.name : "",
    ssids: siteWifiSsids(s.fields.wifi_ssids),
  }));
}
