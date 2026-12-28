// The eight steps of the setup and the rules that make each one green (contracts §197; the same rules
// as apps/windows/src/setup-progress.ts and the Mac's SetupProgress.swift, without lingui: the
// terminal speaks English). Pure functions from what the admin API reports to the state of every
// step; nothing is remembered as a flag, the state is derived from the server on every pass, so a
// half-done setup resumes where it stopped.

export const SETUP_STEPS = [
  "server",
  "certificate",
  "admin",
  "plant",
  "people",
  "phones",
  "first_task",
  "backup",
] as const;

export type SetupStep = (typeof SETUP_STEPS)[number];

export const SETUP_TOTAL = SETUP_STEPS.length;

export function isSetupStep(value: string): value is SetupStep {
  return (SETUP_STEPS as readonly string[]).includes(value);
}

/** 1-based number of a step ("Step 3 of 8"). */
export function stepNumber(step: SetupStep): number {
  return SETUP_STEPS.indexOf(step) + 1;
}

export function stepTitle(step: SetupStep): string {
  switch (step) {
    case "server":
      return "Server";
    case "certificate":
      return "Certificate";
    case "admin":
      return "Administrator";
    case "plant":
      return "Plant";
    case "people":
      return "People";
    case "phones":
      return "Phone";
    case "first_task":
      return "First task";
    case "backup":
      return "Backup & finish";
  }
}

/** `WO_STATUSES` of `@lkup/schema`; the phone moves the first task `open → in_progress → done`. */
export type WorkOrderStatus = "open" | "in_progress" | "on_hold" | "done" | "closed";

const WORK_ORDER_STATUSES: readonly string[] = ["open", "in_progress", "on_hold", "done", "closed"];

export function workOrderStatus(raw: string): WorkOrderStatus | null {
  return WORK_ORDER_STATUSES.includes(raw) ? (raw as WorkOrderStatus) : null;
}

export function isFinished(status: WorkOrderStatus | null): boolean {
  return status === "done" || status === "closed";
}

/** The names the server seeds on its first run; the plant step is done once the org name changed. */
export const SEED_ORG_NAME = "LineKeeper Up";
export const SEED_SITE_NAME = "Main site";

/** The first task, as the technician reads it on the phone (the same words as the assistants). */
export const FIRST_TASK_TITLE = "Check in from your phone";
export const FIRST_TASK_DESCRIPTION =
  "This is a test task from the setup on the plant PC. Press Start, then Done. That proves your phone is connected, signed in and syncing.";

export interface SetupFacts {
  serverRunning: boolean;
  /** The system trust store holds the plant CA; null while it could not be checked. */
  trustedInBrowsers: boolean | null;
  adminHasPassword: boolean;
  adminEmail: string | null;
  orgName: string | null;
  siteName: string | null;
  hasManager: boolean;
  hasTechnician: boolean;
  technicianPhoneConnected: boolean;
  firstTaskStatus: WorkOrderStatus | null;
  hasSnapshot: boolean;
  setupCompletedAt: number | null;
}

export type SetupStepState = "done" | "todo" | "unknown";

export interface SetupProgress {
  states: Record<SetupStep, SetupStepState>;
  doneCount: number;
  total: number;
  firstIncomplete: SetupStep | null;
  complete: boolean;
}

export function evaluate(f: SetupFacts): SetupProgress {
  const done = (flag: boolean): SetupStepState => (flag ? "done" : "todo");
  const email = f.adminEmail?.trim() ?? "";
  const org = f.orgName?.trim() ?? "";
  const states: Record<SetupStep, SetupStepState> = {
    server: done(f.serverRunning),
    certificate: f.trustedInBrowsers === null ? "unknown" : done(f.trustedInBrowsers),
    admin: done(f.adminHasPassword && email !== ""),
    plant: done(org !== "" && org !== SEED_ORG_NAME),
    people: done(f.hasManager && f.hasTechnician),
    phones: done(f.technicianPhoneConnected),
    first_task: done(isFinished(f.firstTaskStatus)),
    backup: done(f.hasSnapshot && f.setupCompletedAt !== null),
  };
  const doneCount = SETUP_STEPS.filter((s) => states[s] === "done").length;
  return {
    states,
    doneCount,
    total: SETUP_TOTAL,
    firstIncomplete: SETUP_STEPS.find((s) => states[s] === "todo") ?? null,
    complete: doneCount === SETUP_TOTAL,
  };
}

// ---- the admin API's answers (contracts §18, the shapes of apps/server/src/sync) ----

export interface AdminNode {
  node_id: string;
  kind: string;
  label: string | null;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
  forgotten_at: number | null;
}

export interface AdminPerson {
  person_id: string;
  name: string;
  email: string | null;
  role: string | null;
  site_ids: string[];
  created_at: number;
  has_password: boolean;
  has_pin: boolean;
  nodes: AdminNode[];
}

export interface PlantOrg {
  id: string;
  name: string;
  currency: string | null;
  setup_completed_at: number | null;
}

export interface PlantSite {
  id: string;
  name: string;
  code: string | null;
  timezone: string;
  locale: string;
  currency: string;
}

export interface PlantInfo {
  org: PlantOrg;
  sites: PlantSite[];
}

export interface WorkOrderSummary {
  work_order_id: string;
  number: string | null;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  type: string;
  site_id: string;
  assignee_id: string | null;
  created_at: number | null;
  updated_at: number | null;
  closed_at: number | null;
}

export interface SessionFacts {
  person_id: string;
  role: string;
  node_id: string;
  has_password: boolean;
}

export interface BackupsReadout {
  last_snapshot_at: number | null;
  next_snapshot_at: number | null;
  target: string | null;
  last_copy_at: number | null;
  last_copy_error: string | null;
}

export interface ServerReadout {
  addresses: string[];
  instance_id: string;
  fingerprint: string;
  version: string | null;
  snapshot_dir: string | null;
  backups: BackupsReadout | null;
  data_dir: string | null;
}

/** The oldest site: where the people and the first task go. */
export function mainSite(plant: PlantInfo | null): PlantSite | null {
  return plant?.sites[0] ?? null;
}

/** A live (not revoked, not forgotten) phone bound to this person. */
export function livePhone(person: AdminPerson): AdminNode | null {
  return person.nodes.find((n) => n.kind === "phone" && !n.revoked_at && !n.forgotten_at) ?? null;
}

export function firstWithRole(people: readonly AdminPerson[], role: string): AdminPerson | null {
  return people.find((p) => p.role === role) ?? null;
}

/** The remembered task, else the oldest work order with the setup's title (the list is newest first). */
export function pickFirstTask(
  orders: readonly WorkOrderSummary[],
  rememberedId: string | null,
  title: string = FIRST_TASK_TITLE,
): WorkOrderSummary | null {
  if (rememberedId !== null) {
    const remembered = orders.find((o) => o.work_order_id === rememberedId);
    if (remembered) return remembered;
  }
  return orders.findLast((o) => o.title === title) ?? null;
}

export interface SetupInputs {
  serverRunning: boolean;
  trustedInBrowsers: boolean | null;
  session: SessionFacts | null;
  people: readonly AdminPerson[] | null;
  plant: PlantInfo | null;
  workOrders: readonly WorkOrderSummary[] | null;
  backups: Pick<BackupsReadout, "last_snapshot_at"> | null;
  setupTaskId: string | null;
}

/** The facts of the eight rules from one pass; an answer that is not there leaves its facts empty. */
export function setupFacts(inputs: SetupInputs): SetupFacts {
  const people = inputs.people ?? [];
  const admin = people.find((p) => p.person_id === inputs.session?.person_id) ?? null;
  const task = pickFirstTask(inputs.workOrders ?? [], inputs.setupTaskId);
  return {
    serverRunning: inputs.serverRunning,
    trustedInBrowsers: inputs.trustedInBrowsers,
    adminHasPassword: inputs.session?.has_password ?? admin?.has_password ?? false,
    adminEmail: admin?.email ?? null,
    orgName: inputs.plant?.org.name ?? null,
    siteName: mainSite(inputs.plant)?.name ?? null,
    hasManager: firstWithRole(people, "manager") !== null,
    hasTechnician: firstWithRole(people, "technician") !== null,
    technicianPhoneConnected: people.some((p) => p.role === "technician" && livePhone(p) !== null),
    firstTaskStatus: task ? workOrderStatus(task.status) : null,
    hasSnapshot: inputs.backups?.last_snapshot_at != null,
    setupCompletedAt: inputs.plant?.org.setup_completed_at ?? null,
  };
}

// ---- the prompts' own checks ----

export function looksLikeEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 200;

export type PasswordProblem = "too_short" | "too_long" | "differs";

export function passwordProblem(password: string, repeat: string): PasswordProblem | null {
  if (password.length < MIN_PASSWORD_LENGTH) return "too_short";
  if (password.length > MAX_PASSWORD_LENGTH) return "too_long";
  if (password !== repeat) return "differs";
  return null;
}

/** An invite code: eight base32 characters, written `XXXX-XXXX` (contracts §2.1), or null. */
export function normalizeInviteCode(text: string | null | undefined): string | null {
  const compact = (text ?? "").replace(/[\s-]+/g, "").toUpperCase();
  if (!/^[A-Z2-7]{8}$/.test(compact)) return null;
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

/** The plant QR text (`apps/mobile/src/connect.ts`): the address, the CA fingerprint, the instance; an invite when given. */
export function connectQrText(
  url: string,
  fingerprint: string,
  instanceId: string,
  invite?: string,
): string {
  const params = new URLSearchParams({
    url: url.replace(/\/+$/, ""),
    fp: fingerprint,
    id: instanceId,
  });
  if (invite !== undefined) params.set("invite", invite);
  return `lkup://connect?${params.toString()}`;
}

/** A time stamp for the terminal: local time, to the minute. */
export function stamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
