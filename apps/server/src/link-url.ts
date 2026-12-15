// The address links in messages point at (contracts §32): what the administrator chose in
// Settings → Organization (`org.settings.link_url`), else an automatic choice among the addresses
// of the plant QR (`serverAddresses()`): the first private IPv4 (10/8, 172.16/12, 192.168/16) that
// is not on a VPN or virtual interface, else the first address. A phone on the plant's Wi-Fi opens
// such a link; a Tailscale, Docker or Hyper-V address it usually cannot reach.

import type { networkInterfaces } from "node:os";
import { linkUrlSetting } from "@lkup/schema";

export type Interfaces = ReturnType<typeof networkInterfaces>;

/**
 * Interfaces whose addresses are not the plant network: VPN tunnels (`utun*`, `tailscale*`,
 * WireGuard `wg*`, `tun*`/`tap*`, ZeroTier) and virtual switches of containers and hypervisors
 * (`docker*`, `veth*`, `br-*`, `virbr*`, `bridge*`, Hyper-V `vEthernet (…)`, VMware, VirtualBox).
 */
const VIRTUAL_INTERFACE =
  /^(utun|tailscale|docker|veth|vethernet|bridge|br-|virbr|vmnet|vboxnet|virtualbox|vmware|zerotier|zt|wg|tun|tap)/i;

export function isVirtualInterface(name: string): boolean {
  return VIRTUAL_INTERFACE.test(name.trim());
}

function ipv4Octets(ip: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  return octets.every((o) => o <= 255) ? octets : null;
}

/** 10/8, 172.16/12 or 192.168/16. */
export function isPrivateIPv4(ip: string): boolean {
  const o = ipv4Octets(ip);
  if (!o) return false;
  const [a = 0, b = 0] = o;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** 100.64/10, the shared range Tailscale and carrier NAT hand out. */
export function isSharedIPv4(ip: string): boolean {
  const o = ipv4Octets(ip);
  if (!o) return false;
  const [a = 0, b = 0] = o;
  return a === 100 && b >= 64 && b <= 127;
}

/** `https://host:port/` → `https://host:port` (the form `settings.link_url` is kept in). */
function trimSlash(address: string): string {
  return address.replace(/\/+$/, "");
}

function hostOf(address: string): string | null {
  try {
    return new URL(address).hostname;
  } catch {
    return null;
  }
}

/**
 * The automatic address for links: among `addresses` (in the plant QR's order), the first private
 * IPv4 that sits on at least one interface that is not a VPN or virtual one; else the first
 * address; null when there is none.
 */
export function automaticLinkUrl(
  addresses: readonly string[],
  interfaces: Interfaces,
): string | null {
  const onInterfaces = new Map<string, string[]>();
  for (const [name, list] of Object.entries(interfaces)) {
    for (const info of list ?? []) {
      if (info.family !== "IPv4" || info.internal) continue;
      onInterfaces.set(info.address, [...(onInterfaces.get(info.address) ?? []), name]);
    }
  }
  const preferred = addresses.find((address) => {
    const host = hostOf(address);
    if (host === null || !isPrivateIPv4(host) || isSharedIPv4(host)) return false;
    return (onInterfaces.get(host) ?? []).some((name) => !isVirtualInterface(name));
  });
  const chosen = preferred ?? addresses[0];
  return chosen === undefined ? null : trimSlash(chosen);
}

/** What links use (contracts §32): the org's `settings.link_url` when set, else `automatic`. */
export function linkUrlInUse(orgSettings: unknown, automatic: string | null): string | null {
  return linkUrlSetting(orgSettings) ?? automatic;
}
