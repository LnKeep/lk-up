import { t } from "@lingui/core/macro";

// The eight steps of the setup assistant and the rules that make each one green (contracts §129,
// "Shared, testable logic"): a port of `SetupProgress.swift` (apps/mac/LKUpKit), pure functions from
// what the admin API reports to the state of every step. Nothing here is remembered as a flag: the
// state is derived from the server on every refresh, so a half-done setup resumes where it stopped.
// Steps 1 and 2 are the installer's work and are verified, not performed: the lamp for step 1, the
// OS trust store for step 2 (the native roots; "unknown" while the server does not answer).

/** The steps in the order the window shows them (the Mac table: README → "Setup assistant"). */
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

/** 1-based number of a step, as the window and the tray say it ("Step 3 of 8"). */
export function stepNumber(step: SetupStep): number {
  return SETUP_STEPS.indexOf(step) + 1;
}

export function stepAfter(step: SetupStep): SetupStep | null {
  return SETUP_STEPS[SETUP_STEPS.indexOf(step) + 1] ?? null;
}

export function stepBefore(step: SetupStep): SetupStep | null {
  return SETUP_STEPS[SETUP_STEPS.indexOf(step) - 1] ?? null;
}

/** `WO_STATUSES` of `@lkup/schema`; the phone moves the first task `open → in_progress → done`. */
export type WorkOrderStatus = "open" | "in_progress" | "on_hold" | "done" | "closed";

const WORK_ORDER_STATUSES: readonly string[] = ["open", "in_progress", "on_hold", "done", "closed"];

/** The status when it is one this app knows; null for a word a newer server might use. */
export function workOrderStatus(raw: string): WorkOrderStatus | null {
  return WORK_ORDER_STATUSES.includes(raw) ? (raw as WorkOrderStatus) : null;
}

/** `done` or `closed`: the technician finished it. */
export function isFinished(status: WorkOrderStatus | null): boolean {
  return status === "done" || status === "closed";
}

/** The names the server seeds on its first run; the plant step is done once the org name changed. */
export const SEED_ORG_NAME = "LineKeeper Up";
export const SEED_SITE_NAME = "Main site";

/** What the server and this PC report, gathered on every refresh. */
export interface SetupFacts {
  /** The lamp is green: `/api/health` answers with the expected instance. */
  serverRunning: boolean;
  /** The OS trust store accepts the server (the native roots); null while it is not checked. */
  trustedInBrowsers: boolean | null;
  adminHasPassword: boolean;
  adminEmail: string | null;
  orgName: string | null;
  siteName: string | null;
  hasManager: boolean;
  hasTechnician: boolean;
  /** A technician has a live phone node. */
  technicianPhoneConnected: boolean;
  /** The first task's status, null while it does not exist (or the server's word is unknown). */
  firstTaskStatus: WorkOrderStatus | null;
  hasSnapshot: boolean;
  /** `org.setup_completed_at`: either wizard finished. */
  setupCompletedAt: number | null;
}

export const NO_FACTS: SetupFacts = {
  serverRunning: false,
  trustedInBrowsers: null,
  adminHasPassword: false,
  adminEmail: null,
  orgName: null,
  siteName: null,
  hasManager: false,
  hasTechnician: false,
  technicianPhoneConnected: false,
  firstTaskStatus: null,
  hasSnapshot: false,
  setupCompletedAt: null,
};

/** `unknown`: the app cannot verify the step now (step 2 while the server is silent); it is neither done nor a task. */
export type SetupStepState = "done" | "todo" | "unknown";

/** The evaluated checklist: the state of every step, how many are done, where to resume. */
export interface SetupProgress {
  states: Record<SetupStep, SetupStepState>;
  doneCount: number;
  total: number;
  /**
   * The first step that is `todo`, in window order; null when none is. A step that is `unknown` is
   * skipped: the assistant has nothing to ask for there (the Mac has no such state).
   */
  firstIncomplete: SetupStep | null;
  /** Every step done. */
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
    // A snapshot alone is not the finished setup, and the stamp alone is not a backup.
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

// ---- the admin API's answers (contracts §18, the shapes of `apps/server/src/sync`) ----

export interface AdminNode {
  node_id: string;
  kind: string;
  label: string | null;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
  forgotten_at: number | null;
}

/** One row of `GET /api/admin/people` (contracts §16: `email`, `has_password` are flags only). */
export interface AdminPerson {
  person_id: string;
  name: string;
  email: string | null;
  /** The highest live role; null for a person without a membership. */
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

/** `GET /api/admin/plant`: the live org and the live sites, oldest first. */
export interface PlantInfo {
  org: PlantOrg;
  sites: PlantSite[];
}

/** One row of `GET /api/admin/work-orders`, newest first. */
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

/** What `GET /api/session` says about the person this PC is paired as. */
export interface SessionFacts {
  person_id: string;
  role: string;
  has_password: boolean;
}

/** `backups` of `GET /api/admin/server` (contracts §31). */
export interface BackupsReadout {
  last_snapshot_at: number | null;
  next_snapshot_at: number | null;
  target: string | null;
  last_copy_at: number | null;
  last_copy_error: string | null;
}

/** What `backup_now` returns: the snapshot the server just wrote. */
export interface Snapshot {
  file: string;
  seq_high: number;
  epoch: string;
}

/** The part of `GET /api/admin/server` the steps use (src-tauri `ServerReadout`). */
export interface ServerReadout {
  /** `https://<host>:<port>/`, the LAN IPv4 first, loopback last. */
  addresses: string[];
  instance_id: string;
  fingerprint: string;
  version: string | null;
  snapshot_dir: string | null;
  backups: BackupsReadout | null;
  /** Where the server keeps its data, as the server names it (a path on the server PC), else null. */
  data_dir: string | null;
}

/** What the Setup tab reports upward on every change: the tray's line and the Overview's card follow it. */
export interface SetupReport {
  done: number;
  total: number;
  finished: boolean;
  /** The first step still open, null when none is. */
  firstIncomplete: SetupStep | null;
}

/** What the `setup_facts` command returns: one refresh's reads (src-tauri `SetupBundle`). */
export interface SetupBundle {
  /** False before a session exists: everything but `setup_task_id` and `trusted_in_os` is then null. */
  paired: boolean;
  session: SessionFacts | null;
  people: AdminPerson[] | null;
  plant: PlantInfo | null;
  work_orders: WorkOrderSummary[] | null;
  server: ServerReadout | null;
  setup_task_id: string | null;
  /**
   * the system trust store (native roots) accepts the server: true; a TLS certificate error: false;
   * the server did not answer or was not checked: null. Present before the pairing too.
   */
  trusted_in_os: boolean | null;
}

/** The title of the first task; the technician reads it on the phone. */
export function firstTaskTitle(): string {
  return t`Check in from your phone`;
}

export function firstTaskDescription(): string {
  return t`This is a test task from the setup on the plant PC. Press Start, then Done. That proves your phone is connected, signed in and syncing.`;
}

/** The time zones to offer: the engine's list plus the ones that must be there, each once, sorted. */
export function timeZoneOptions(known: readonly string[], ...required: string[]): string[] {
  return [...new Set([...known, ...required.filter((zone) => zone !== "")])].sort();
}

/** The oldest site: where the assistant's people and the first task go. */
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

/** The remembered task, else the oldest work order with the assistant's title (the list is newest first). */
export function pickFirstTask(
  orders: readonly WorkOrderSummary[],
  rememberedId: string | null,
  title: string,
): WorkOrderSummary | null {
  if (rememberedId !== null) {
    const remembered = orders.find((o) => o.work_order_id === rememberedId);
    if (remembered) return remembered;
  }
  return orders.findLast((o) => o.title === title) ?? null;
}

/** Everything one refresh reads: the answers of the admin API and what the window knows itself. */
export interface SetupInputs {
  serverRunning: boolean;
  trustedInBrowsers: boolean | null;
  session: SessionFacts | null;
  people: readonly AdminPerson[] | null;
  plant: PlantInfo | null;
  workOrders: readonly WorkOrderSummary[] | null;
  backups: Pick<BackupsReadout, "last_snapshot_at"> | null;
  /** The first task's id kept in `settings.json` (`setup_task_id`). */
  setupTaskId: string | null;
  /** The title the first task is created with: the fallback when the id is not known. */
  firstTaskTitle: string;
}

/** The facts of the eight rules from one refresh; an answer that is not there leaves its facts empty. */
export function setupFacts(inputs: SetupInputs): SetupFacts {
  const people = inputs.people ?? [];
  const admin = people.find((p) => p.person_id === inputs.session?.person_id) ?? null;
  const task = pickFirstTask(inputs.workOrders ?? [], inputs.setupTaskId, inputs.firstTaskTitle);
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

// ---- the forms' own checks ----

/** `POST /api/sign-in` logins: something@something.tld without spaces (the Mac's `looksLikeEmail`). */
export function looksLikeEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 200;

export type PasswordProblem = "too_short" | "too_long" | "differs";

/** What is wrong with a new password and its repeat; null when both are fine (the server's policy). */
export function passwordProblem(password: string, repeat: string): PasswordProblem | null {
  if (password.length < MIN_PASSWORD_LENGTH) return "too_short";
  if (password.length > MAX_PASSWORD_LENGTH) return "too_long";
  if (password !== repeat) return "differs";
  return null;
}

/** An invite issued earlier is worth showing again while it has more than a minute left. */
export function inviteUsable(expiresAt: number, now: number): boolean {
  return expiresAt - now > 60_000;
}

/** An error code from the shell (`ApiError::code`: `error` or `error: reason`, `transport: …`) in words. */
export function setupErrorText(code: string): string {
  const [name, ...rest] = code.split(": ");
  const detail = rest.join(": ");
  switch (name) {
    case "transport":
      return t`The server could not be reached. Check the lamp and try again.`;
    case "password_too_short":
      return t`The password needs at least ${MIN_PASSWORD_LENGTH} characters.`;
    case "password_too_long":
      return t`The password is too long.`;
    case "own_password":
      return t`This administrator already has a password. Change it in the web app under My security.`;
    case "invalid":
      return t`The server did not accept that value. Check the fields and try again.`;
    case "person_not_found":
      return t`That person is gone from the server. Reload the step and try again.`;
    case "no_site":
      return t`The plant has no site yet.`;
    case "rejected":
      return detail === ""
        ? t`The server refused the change.`
        : t`The server refused the change (${detail}).`;
    case "restoring":
      return t`The server is restoring a backup. Try again in a minute.`;
    case "forbidden":
      return t`Only an administrator can change the setup.`;
    case "client_too_old":
      return t`The server wants a newer Assistant. Update the Assistant and try again.`;
    case "not paired":
      return t`This PC is not paired with the server yet.`;
    case "port_invalid":
      return t`The port must be a whole number from 1 to 65535.`;
    case "not_applicable":
      return t`There is nothing to forget: the server is the one this app was set up with.`;
    case "forget_failed":
      return detail === ""
        ? t`The old server could not be forgotten.`
        : t`The old server could not be forgotten (${detail}).`;
    case "not_authorized":
      return t`Nothing changed: the system did not ask for a password or did not accept it. This happens when no password prompt can be shown to this app, for example when the Assistant was not started from the desktop. Quit the Assistant, start it again from the applications menu and try again.`;
    case "autostart_locked":
      return t`Not available in a development build.`;
    case "autostart_failed":
      return detail === ""
        ? t`The desktop did not let this app change whether it starts at sign-in.`
        : t`The desktop did not let this app change whether it starts at sign-in (${detail}).`;
    default:
      return t`The server answered with an error (${code}).`;
  }
}
