// `lkup setup` (contracts §197) — the client the server binary hands `runCli` (`CliOptions.setupClient`).
// The wizard itself is in tools/cli (`setup/wizard.ts`, pure, tested against a fake); this is the
// half that needs the server's neighbourhood: HTTPS to the running server verified against the data
// directory's `ca.crt` (Bun's `tls.ca`), the station node's Ed25519 key and bearer token kept in
// `$XDG_CONFIG_HOME/linekeeper-up/station-node.json` (0600), the first invite from `first-invite.txt`
// (root can read it), and the QR for the terminal (qrcode-generator, as the work order sheet).

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import {
  type AdminPerson,
  type CliIo,
  type HealthFacts,
  type NewPerson,
  type NewWorkOrder,
  type PairOutcome,
  type PlantInfo,
  type PlantPatch,
  type ServerReadout,
  type SessionFacts,
  SetupApiError,
  type SetupClient,
  type SetupRequest,
  type WorkOrderSummary,
} from "@lkup/cli";
import {
  exportPrivateKeyB64,
  generateKeyPair,
  importKeyPair,
  type KeyPair,
  nodeProofMessage,
  signBytes,
  ulid,
} from "@lkup/sync";
import qrcode from "qrcode-generator";
import { resolveCliDataDir } from "./backup/cli.ts";
import { FIRST_INVITE_FILE } from "./sync/runtime.ts";
import { resolveVersion } from "./version.ts";

export const STATION_FILE = "station-node.json";
const DEFAULT_URL = "https://127.0.0.1:8420";
/** What the server shows for this node (the Windows one is "Windows PC · <name>"). */
export const NODE_KIND = "station";

/** The station node on disk: the key, the token, the person, the first task. */
export interface StationNode {
  node_id: string;
  public_key: string;
  /** PKCS#8, base64. */
  private_key: string;
  token: string | null;
  person_id: string | null;
  paired_at: number | null;
  instance_id: string | null;
  setup_task_id: string | null;
}

/** `$XDG_CONFIG_HOME/linekeeper-up`, the signed-in person's own files (root's under /root with sudo). */
export function stationDir(env: CliIo["env"], home = homedir()): string {
  const base =
    env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME !== "" ? env.XDG_CONFIG_HOME : join(home, ".config");
  return join(base, "linekeeper-up");
}

export function loadStation(dir: string): StationNode | null {
  try {
    const parsed = JSON.parse(
      readFileSync(join(dir, STATION_FILE), "utf8"),
    ) as Partial<StationNode>;
    if (typeof parsed.node_id !== "string" || typeof parsed.private_key !== "string") return null;
    return {
      node_id: parsed.node_id,
      public_key: typeof parsed.public_key === "string" ? parsed.public_key : "",
      private_key: parsed.private_key,
      token: typeof parsed.token === "string" ? parsed.token : null,
      person_id: typeof parsed.person_id === "string" ? parsed.person_id : null,
      paired_at: typeof parsed.paired_at === "number" ? parsed.paired_at : null,
      instance_id: typeof parsed.instance_id === "string" ? parsed.instance_id : null,
      setup_task_id: typeof parsed.setup_task_id === "string" ? parsed.setup_task_id : null,
    };
  } catch {
    return null;
  }
}

/** Written beside and renamed, 0600: a crash leaves the old file or none, never half of it. */
export function saveStation(dir: string, node: StationNode): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `${STATION_FILE}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(node, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, join(dir, STATION_FILE));
}

async function freshStation(): Promise<{ node: StationNode; keys: KeyPair }> {
  const keys = await generateKeyPair();
  return {
    keys,
    node: {
      node_id: ulid(Date.now()),
      public_key: keys.publicKeyB64,
      private_key: await exportPrivateKeyB64(keys.privateKey),
      token: null,
      person_id: null,
      paired_at: null,
      instance_id: null,
      setup_task_id: null,
    },
  };
}

/** The QR as text for a terminal: two module rows per line through the half-block characters. */
export function qrLines(text: string): string[] {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const quiet = 2;
  const size = n + quiet * 2;
  const dark = (row: number, col: number): boolean => {
    const r = row - quiet;
    const c = col - quiet;
    return r >= 0 && c >= 0 && r < n && c < n && qr.isDark(r, c);
  };
  const lines: string[] = [];
  for (let row = 0; row < size; row += 2) {
    let line = "";
    for (let col = 0; col < size; col++) {
      const top = dark(row, col);
      const bottom = row + 1 < size ? dark(row + 1, col) : false;
      // The quiet zone is light: light is drawn, dark is left blank, so a dark terminal works too.
      line += top && bottom ? " " : top ? "▄" : bottom ? "▀" : "█";
    }
    lines.push(line);
  }
  return lines;
}

/** Bun's fetch takes a per-request TLS override; standard RequestInit does not declare it. */
interface FetchInitWithTls extends RequestInit {
  tls?: { ca?: string; rejectUnauthorized?: boolean };
}

/** Which refusals retire the node id and key (the server never accepts them again). */
function retiresNode(error: string): boolean {
  return error === "node_revoked" || error === "node_forgotten" || error === "node_key_mismatch";
}

/** The `SetupClient` over a running server (`CliOptions.setupClient`), or an exit code when it cannot be built. */
export async function createSetupClient(
  request: SetupRequest,
  io: CliIo,
): Promise<SetupClient | number> {
  const dataDir = resolveCliDataDir(request.dataDir, io);
  const baseUrl = (request.url ?? DEFAULT_URL).replace(/\/+$/, "");
  const caPath = join(dataDir, "ca.crt");
  let caPem: string | null = null;
  try {
    caPem = readFileSync(caPath, "utf8");
  } catch {
    caPem = null;
  }
  if (caPem === null) {
    io.stderr.write(
      `lkup setup: cannot read ${caPath}: the server's certificate authority is needed to verify the connection (has the server run once there? run as root for /var/lib/lkup, or pass --data-dir).\n`,
    );
    return 1;
  }
  const dir = stationDir(io.env, io.env.HOME ?? homedir());
  let node = loadStation(dir);
  let keys: KeyPair | null = null;
  if (node === null) {
    const fresh = await freshStation();
    node = fresh.node;
    keys = fresh.keys;
    saveStation(dir, node);
  }
  const keysOf = async (): Promise<KeyPair> => {
    if (keys === null) {
      if (node === null) throw new Error("no node");
      keys = await importKeyPair(node.public_key, node.private_key);
    }
    return keys;
  };
  const fetchImpl = io.fetch ?? fetch;
  const version = resolveVersion();
  let lastError: string | null = null;

  const call = async <T>(
    method: string,
    path: string,
    body?: unknown,
    withToken = true,
  ): Promise<T> => {
    const headers: Record<string, string> = {
      "X-Lkup-Client": version,
      Accept: "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (withToken && node?.token) headers.Authorization = `Bearer ${node.token}`;
    const init: FetchInitWithTls = {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      tls: { ca: caPem ?? undefined },
    };
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, init);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      throw new SetupApiError(`transport: ${lastError}`);
    }
    if (!res.ok) {
      let code = `http_${res.status}`;
      try {
        const parsed = (await res.json()) as { error?: string; reason?: string };
        if (typeof parsed.error === "string") {
          code = parsed.reason ? `${parsed.error}: ${parsed.reason}` : parsed.error;
        }
      } catch {
        // no JSON body
      }
      throw new SetupApiError(code, res.status);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  };

  /** A refused token: drop it, and the key when the server retires the node (as the assistants). */
  const forget = async (code: string): Promise<void> => {
    if (node === null) return;
    const error = code.split(": ")[0] ?? code;
    if (retiresNode(error)) {
      const fresh = await freshStation();
      node = { ...fresh.node, setup_task_id: node.setup_task_id };
      keys = fresh.keys;
    } else {
      node = { ...node, token: null, person_id: null, paired_at: null };
    }
    saveStation(dir, node);
  };
  const admin = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    try {
      return await call<T>(method, path, body);
    } catch (err) {
      if (err instanceof SetupApiError && (err.status === 401 || err.status === 403)) {
        await forget(err.code);
      }
      throw err;
    }
  };

  const client: SetupClient = {
    dataDir,
    baseUrl,
    label: `Linux PC · ${hostname()}`,
    async health() {
      try {
        const body = await call<HealthFacts>("GET", "/api/health", undefined, false);
        lastError = null;
        return {
          version: body.version,
          instance_id: body.instance_id,
          fingerprint: body.fingerprint,
        };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        return null;
      }
    },
    lastError: () => lastError,
    firstInvite() {
      try {
        const code = readFileSync(join(dataDir, FIRST_INVITE_FILE), "utf8").trim();
        return code === "" ? null : code;
      } catch {
        return null;
      }
    },
    paired: () => node?.token !== null && node?.token !== undefined,
    async pair(code): Promise<PairOutcome> {
      if (node === null) throw new Error("no node");
      const pairKeys = await keysOf();
      const at = Date.now();
      try {
        // Format 2 of the proof names the server (contracts §128.3): ask it who it is first.
        const facts = await call<HealthFacts>("GET", "/api/health", undefined, false);
        const sig = await signBytes(
          pairKeys.privateKey,
          nodeProofMessage(facts.instance_id, node.node_id, at),
        );
        const res = await call<{
          token: string;
          person_id: string;
          role: string;
          node_id: string;
          instance_id: string;
        }>(
          "POST",
          "/api/pair",
          {
            code,
            node: {
              node_id: node.node_id,
              public_key: node.public_key,
              kind: NODE_KIND,
              label: client.label,
            },
            node_proof: { at, sig },
          },
          false,
        );
        node = {
          ...node,
          token: res.token,
          person_id: res.person_id,
          paired_at: at,
          instance_id: res.instance_id,
        };
        saveStation(dir, node);
        return { ok: true, person_id: res.person_id, role: res.role, node_id: res.node_id };
      } catch (err) {
        if (!(err instanceof SetupApiError)) throw err;
        if (err.status === 401 || err.status === 403) await forget(err.code);
        return { ok: false, error: err.code };
      }
    },
    async session() {
      if (!client.paired()) return null;
      try {
        const s = await call<SessionFacts>("GET", "/api/session");
        return {
          person_id: s.person_id,
          role: s.role,
          node_id: s.node_id,
          has_password: s.has_password === true,
        };
      } catch (err) {
        if (err instanceof SetupApiError && (err.status === 401 || err.status === 403)) {
          await forget(err.code);
          return null;
        }
        throw err;
      }
    },
    people: async () => (await admin<{ people: AdminPerson[] }>("GET", "/api/admin/people")).people,
    plant: () => admin<PlantInfo>("GET", "/api/admin/plant"),
    workOrders: async () =>
      (await admin<{ work_orders: WorkOrderSummary[] }>("GET", "/api/admin/work-orders"))
        .work_orders,
    server: () => admin<ServerReadout>("GET", "/api/admin/server"),
    updatePersonEmail: (personId, email) =>
      admin<void>("PATCH", `/api/admin/people/${personId}`, { email }),
    setPassword: (personId, password) =>
      admin<void>("POST", `/api/admin/people/${personId}/password`, { new_password: password }),
    updatePlant: (patch: PlantPatch) => admin<PlantInfo>("PATCH", "/api/admin/plant", patch),
    createPerson: async (person: NewPerson) =>
      (await admin<{ person_id: string }>("POST", "/api/admin/people", person)).person_id,
    createInvite: (personId) =>
      admin<{ code: string; expires_at: number }>("POST", "/api/admin/invites", {
        person_id: personId,
      }),
    createWorkOrder: (order: NewWorkOrder) =>
      admin<{ work_order_id: string; number: string | null }>("POST", "/api/admin/work-orders", {
        ...order,
        priority: "medium",
      }),
    snapshot: () => admin<{ file: string }>("POST", "/api/admin/snapshot"),
    rememberedTaskId: () => node?.setup_task_id ?? null,
    rememberTaskId(workOrderId) {
      if (node === null) return;
      node = { ...node, setup_task_id: workOrderId };
      saveStation(dir, node);
    },
    qrLines,
  };
  return client;
}

/** For the tests: the station file's path. */
export function stationPath(env: CliIo["env"], home: string): string {
  return join(stationDir(env, home), STATION_FILE);
}

export { existsSync as _exists };
