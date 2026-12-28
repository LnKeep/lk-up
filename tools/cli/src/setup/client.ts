// What `lkup setup` needs from the server (contracts §197): the seam between the wizard, which is
// pure and tested against a fake, and the server binary's client (`apps/server/src/setup-cli.ts`),
// which speaks HTTPS with the data directory's CA, keeps the station node's key and token, and draws
// the QR. The method names follow the admin API (contracts §18) and `apps/windows/src-tauri/src/api.rs`.

import type {
  AdminPerson,
  PlantInfo,
  ServerReadout,
  SessionFacts,
  WorkOrderSummary,
} from "./progress.ts";

/** An answer of the server that is not what was asked for: its error code, as the assistants show it. */
export class SetupApiError extends Error {
  constructor(
    public readonly code: string,
    public readonly status?: number,
  ) {
    super(status === undefined ? code : `${code} (HTTP ${status})`);
    this.name = "SetupApiError";
  }
}

export interface HealthFacts {
  version: string;
  instance_id: string;
  fingerprint: string;
}

export type PairOutcome =
  | { ok: true; person_id: string; role: string; node_id: string }
  | { ok: false; error: string };

export interface PlantPatch {
  org_name?: string;
  site_id?: string;
  site_name?: string;
  timezone?: string;
  /** `null` clears the stamp ("Run the setup again"); a number is Finish. */
  setup_completed_at?: number | null;
}

export interface NewPerson {
  name: string;
  role: "manager" | "technician";
  site_id?: string;
  email?: string;
}

export interface NewWorkOrder {
  title: string;
  description?: string;
  assignee_id: string;
  site_id?: string;
}

export interface SetupClient {
  /** The data directory of the server this PC runs (ca.crt, first-invite.txt). */
  readonly dataDir: string;
  /** `https://127.0.0.1:8420`, or what `--url` said. */
  readonly baseUrl: string;
  /** "Linux PC · <hostname>", what the server shows for this node. */
  readonly label: string;
  /** `GET /api/health`; null when the server does not answer (the detail is in `lastError`). */
  health(): Promise<HealthFacts | null>;
  /** Why the last call failed, for the terminal. */
  lastError(): string | null;
  /** The unused first invite of the data directory, when it can be read. */
  firstInvite(): string | null;
  /** The stored node has a token. */
  paired(): boolean;
  /** `POST /api/pair` as a station; the token is kept. */
  pair(code: string): Promise<PairOutcome>;
  /** `GET /api/session`; null when the server refuses the token (it is dropped). */
  session(): Promise<SessionFacts | null>;
  people(): Promise<AdminPerson[]>;
  plant(): Promise<PlantInfo>;
  workOrders(): Promise<WorkOrderSummary[]>;
  server(): Promise<ServerReadout>;
  updatePersonEmail(personId: string, email: string): Promise<void>;
  setPassword(personId: string, password: string): Promise<void>;
  updatePlant(patch: PlantPatch): Promise<PlantInfo>;
  createPerson(person: NewPerson): Promise<string>;
  createInvite(personId: string): Promise<{ code: string; expires_at: number }>;
  createWorkOrder(order: NewWorkOrder): Promise<{ work_order_id: string; number: string | null }>;
  snapshot(): Promise<{ file: string }>;
  /** The first task's id kept beside the node, so that step 7 follows that work order. */
  rememberedTaskId(): string | null;
  rememberTaskId(workOrderId: string): void;
  /** The QR as lines of text for the terminal. */
  qrLines(text: string): string[];
}
