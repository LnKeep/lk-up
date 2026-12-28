// Contracts §200: the computer's addresses change while the server runs (another Wi-Fi, a new DHCP
// lease, a cable instead of Wi-Fi). The certificate, the address list and the plant QR are built from
// them, so the server looks again every few seconds and follows, without a restart. It polls: there
// is no address event that Bun gives on all three systems.

import { networkInterfaces } from "node:os";
import { type Interfaces, isVirtualInterface } from "./link-url.ts";
import { lanIPv4Addresses } from "./net.ts";
import { isLinkLocal } from "./wait-for-network.ts";

/** How often the interfaces are read. A change is followed at its second equal reading. */
export const NETWORK_WATCH_MS = 5_000;

export interface NetworkWatchOptions {
  /** The addresses the certificate was issued from at start (`lanIPv4Addresses`). */
  initial: readonly string[];
  /** Follows the change; until it settles nothing is read, and a rejection is tried again. */
  onChange: (addresses: string[]) => Promise<void>;
  log: (message: string) => void;
  read?: () => Interfaces;
  intervalMs?: number;
}

/** An address a phone could use on an adapter that is not a VPN or a container's switch. */
function onPlantNetwork(interfaces: Interfaces): boolean {
  return Object.entries(interfaces).some(
    ([name, list]) =>
      !isVirtualInterface(name) &&
      (list ?? []).some((i) => i.family === "IPv4" && !i.internal && !isLinkLocal(i.address)),
  );
}

/**
 * Reads the interfaces every `intervalMs` and calls `onChange` when the address set differs from the
 * one in use, twice in a row the same. While the network is away (no address on a real adapter) the
 * old set stays: coming back to the same network changes nothing. Returns the function that stops it.
 */
export function watchNetwork(options: NetworkWatchOptions): () => void {
  const read = options.read ?? networkInterfaces;
  let current = options.initial.join(" ");
  let candidate: string | null = null;
  let busy = false;

  const look = async (): Promise<void> => {
    if (busy) return;
    const interfaces = read();
    const addresses = lanIPv4Addresses(interfaces);
    const seen = addresses.join(" ");
    if (seen === current || !onPlantNetwork(interfaces)) {
      candidate = null;
      return;
    }
    if (seen !== candidate) {
      candidate = seen;
      return;
    }
    busy = true;
    try {
      await options.onChange(addresses);
      current = seen;
    } catch (err) {
      options.log(
        `warning: could not follow the network change (${
          err instanceof Error ? err.message : String(err)
        }); trying again`,
      );
    } finally {
      candidate = null;
      busy = false;
    }
  };

  const timer = setInterval(() => void look(), options.intervalMs ?? NETWORK_WATCH_MS);
  return () => clearInterval(timer);
}
