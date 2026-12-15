import { apiUrl } from "./server.ts";
import { clientOlderThan } from "./version.ts";

/** Shape of `GET /api/health` (phase 0 contract; phase 1 adds the journal readout, §2). */
export interface Health {
  version: string;
  schema_v: number;
  instance_id: string;
  epoch: string;
  /** `sha256:<base64>` over the CA certificate's SubjectPublicKeyInfo. */
  fingerprint: string;
  mode: "authority" | "replica" | "cloud" | string;
  seq_high?: number;
  journal_exported_seq?: number;
  journal_exported_at?: number | null;
  /** Tails §11: the server's log floor of the current epoch. */
  log_floor_seq?: number;
  /** Tails §7: the oldest app version the server still talks to. Absent on a 0.2.0 server. */
  min_client_version?: string;
}

/** The server wants a newer app (tails §7): what the "Update required" screen shows. */
export interface UpdateRequired {
  min_client_version: string;
}

/**
 * Compares the server's `min_client_version` with this app's version. A health response without
 * the key (a 0.2.0 server) is fine: the header the app sends is then simply ignored.
 */
export function updateRequiredFor(
  health: Pick<Health, "min_client_version">,
): UpdateRequired | null {
  const min = health.min_client_version;
  if (typeof min !== "string" || !clientOlderThan(min)) return null;
  return { min_client_version: min };
}

const updateListeners = new Set<(u: UpdateRequired) => void>();

/**
 * Subscribes to "the health poll found this app too old"; `SyncProvider` listens so the update
 * screen appears before the first sync call, whichever screen polled `/api/health`.
 */
export function onUpdateRequired(listener: (u: UpdateRequired) => void): () => void {
  updateListeners.add(listener);
  return () => {
    updateListeners.delete(listener);
  };
}

/**
 * Fetches the server health: same origin on the web (the dev server proxies `/api`), the server
 * chosen on `/connect` inside the Capacitor shells (`apiUrl`, contracts §6).
 */
export async function fetchHealth(signal?: AbortSignal): Promise<Health> {
  const res = await fetch(apiUrl("/api/health"), {
    signal,
    headers: { accept: "application/json" },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`GET /api/health failed: HTTP ${res.status}`);
  const body: unknown = await res.json();
  if (!body || typeof body !== "object" || typeof (body as Health).version !== "string") {
    throw new Error("GET /api/health returned an unexpected body");
  }
  const health = body as Health;
  const update = updateRequiredFor(health);
  if (update) for (const listener of updateListeners) listener(update);
  return health;
}

/** Short form of an instance id for the footer: the first eight characters of the ULID. */
export function shortInstanceId(id: string): string {
  return id.slice(0, 8);
}
