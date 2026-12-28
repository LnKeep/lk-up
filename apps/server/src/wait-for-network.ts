// `LKUP_WAIT_FOR_NETWORK` (docs/PHASE1_CONTRACTS.md §133): the server issues its TLS leaf from the
// LAN addresses it sees at start, so a service that starts with Windows (before Wi-Fi is up, about
// 20 s after boot) waits here for an address first. Off by default; the caller decides.

import { lanIPv4Addresses } from "./net.ts";

/** How often the address list is read while waiting. */
export const NETWORK_POLL_MS = 500;

export interface WaitForLanAddressOptions {
  /** How long to wait for an address, in seconds; 0 or less = read once and return. */
  seconds: number;
  log: (message: string) => void;
  /** The LAN address reader; default `lanIPv4Addresses` (non-loopback IPv4, link-local included). */
  read?: () => string[];
  sleep?: (ms: number) => Promise<void>;
  /** Milliseconds, any monotonic-enough clock; default `Date.now`. */
  now?: () => number;
}

/**
 * 169.254.0.0/16: what an adapter that has not got an address from DHCP yet shows. It is not an
 * address a phone can use, so it does not end the wait.
 */
export function isLinkLocal(address: string): boolean {
  return address.startsWith("169.254.");
}

function hasUsableAddress(addresses: string[]): boolean {
  return addresses.some((address) => !isLinkLocal(address));
}

/**
 * Reads the LAN addresses; when there is no usable one (link-local does not count), polls every
 * 500 ms for up to `seconds` and returns what `read` gives then, empty or not. Returns at once and
 * logs nothing when an address is already there.
 */
export async function waitForLanAddress(options: WaitForLanAddressOptions): Promise<string[]> {
  const { seconds, log } = options;
  const read = options.read ?? lanIPv4Addresses;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;

  let addresses = read();
  if (hasUsableAddress(addresses) || !(seconds > 0)) {
    return addresses;
  }

  log(`waiting up to ${seconds} s for a network address…`);
  const startedAt = now();
  const limitMs = seconds * 1000;
  for (;;) {
    const remainingMs = limitMs - (now() - startedAt);
    if (remainingMs <= 0) {
      break;
    }
    await sleep(Math.min(NETWORK_POLL_MS, remainingMs));
    addresses = read();
    if (hasUsableAddress(addresses)) {
      log(`network address found after ${((now() - startedAt) / 1000).toFixed(1)} s`);
      return addresses;
    }
  }
  log(`no network address after ${seconds} s, starting with what exists`);
  return addresses;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
