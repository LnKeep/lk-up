// The request for access this device is waiting on (contracts §26): kept in localStorage so a
// reload of `/sign-in` keeps waiting, forgotten on Cancel and once the request is decided. It
// belongs to the node that asked: after a wipe (a new node key) a stored request is stale.

import type { AccessTicket } from "../sync/transport.ts";

const STORAGE_KEY = "lkup.access_request";

export interface PendingAccess extends AccessTicket {
  /** The node that asked; a request of another node (before a wipe) is ignored. */
  node_id: string;
  /** What the person typed, shown on the waiting screen. */
  name: string;
}

function isPendingAccess(value: unknown): value is PendingAccess {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.request_id === "string" &&
    typeof v.poll_token === "string" &&
    typeof v.expires_at === "number" &&
    typeof v.node_id === "string" &&
    typeof v.name === "string"
  );
}

/** The stored request of this node, or null (none, malformed, or another node's). */
export function readPendingAccess(nodeId: string): PendingAccess | null {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isPendingAccess(parsed) && parsed.node_id === nodeId ? parsed : null;
  } catch {
    return null;
  }
}

export function writePendingAccess(pending: PendingAccess): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(pending));
  } catch {
    // storage blocked: the page keeps waiting until it is closed
  }
}

export function clearPendingAccess(): void {
  try {
    globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}
