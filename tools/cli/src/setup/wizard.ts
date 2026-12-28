// `lkup setup` (contracts §197): the eight steps of the Mac and Windows assistants in the terminal,
// for a Linux PC without a desktop or an administrator who prefers the shell. Every step's state is
// derived from the server on every pass (`progress.ts`); the prompts show the current value as the
// default and Enter keeps it; `--check` only reports; Ctrl-C leaves what is done done. The server is
// reached through a `SetupClient` (the server binary's, or a fake in the tests); the service and the
// trust stores through `io.run`.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SetupRequest } from "../command.ts";
import { anchorHoldsCa, trustCommand } from "../commands/trust.ts";
import type { CliIo } from "../io.ts";
import type { SetupClient } from "./client.ts";
import { SetupApiError } from "./client.ts";
import {
  type AdminPerson,
  connectQrText,
  evaluate,
  FIRST_TASK_DESCRIPTION,
  FIRST_TASK_TITLE,
  firstWithRole,
  isFinished,
  livePhone,
  looksLikeEmail,
  MIN_PASSWORD_LENGTH,
  mainSite,
  normalizeInviteCode,
  type PlantInfo,
  passwordProblem,
  pickFirstTask,
  SEED_ORG_NAME,
  SEED_SITE_NAME,
  SETUP_STEPS,
  type ServerReadout,
  type SessionFacts,
  type SetupFacts,
  type SetupProgress,
  type SetupStep,
  setupFacts,
  stamp,
  stepNumber,
  stepTitle,
  type WorkOrderSummary,
  workOrderStatus,
} from "./progress.ts";
import { serviceLine, serviceState, startService } from "./service.ts";

/** The person pressed Ctrl-C or Ctrl-D at a prompt. */
class Cancelled extends Error {
  constructor() {
    super("cancelled");
  }
}

/** What one pass read from the server, for the step prompts. */
interface Pass {
  session: SessionFacts;
  people: AdminPerson[];
  plant: PlantInfo;
  workOrders: WorkOrderSummary[];
  server: ServerReadout;
  facts: SetupFacts;
  progress: SetupProgress;
}

function say(io: CliIo, line = ""): void {
  io.stdout.write(`${line}\n`);
}

function problem(io: CliIo, line: string): void {
  io.stderr.write(`lkup setup: ${line}\n`);
}

/** A failed call, in the words of the assistants (`setupErrorText`). */
export function errorText(err: unknown): string {
  if (!(err instanceof SetupApiError)) return err instanceof Error ? err.message : String(err);
  const [name, ...rest] = err.code.split(": ");
  const detail = rest.join(": ");
  switch (name) {
    case "transport":
      return "the server could not be reached; check the service and try again";
    case "password_too_short":
      return `the password needs at least ${MIN_PASSWORD_LENGTH} characters`;
    case "password_too_long":
      return "the password is too long";
    case "own_password":
      return "this administrator already has a password; change it in the web app under My security";
    case "invalid":
      return "the server did not accept that value";
    case "person_not_found":
      return "that person is gone from the server";
    case "no_site":
      return "the plant has no site yet";
    case "rejected":
      return detail === ""
        ? "the server refused the change"
        : `the server refused the change (${detail})`;
    case "restoring":
      return "the server is restoring a backup; try again in a minute";
    case "forbidden":
      return "only an administrator can change the setup";
    case "client_too_old":
      return "the server wants a newer lkup; update this binary";
    case "invite_invalid":
      return "the invite is not valid any more: it was used, expired or mistyped";
    default:
      return `the server answered with an error (${err.code})`;
  }
}

async function ask(io: CliIo, prompt: string, fallback = ""): Promise<string> {
  if (!io.readLine) throw new Cancelled();
  const shown = fallback === "" ? `${prompt}: ` : `${prompt} [${fallback}]: `;
  const answer = await io.readLine(shown);
  if (answer === null) throw new Cancelled();
  const value = answer.trim();
  return value === "" ? fallback : value;
}

/** How often a prompt that needs an answer is asked again before the setup gives up (a stuck terminal). */
const ATTEMPTS = 3;

/** A prompt that needs an answer: asked up to `ATTEMPTS` times, then it is a cancel. */
async function askRequired(io: CliIo, prompt: string, fallback = ""): Promise<string> {
  for (let i = 0; i < ATTEMPTS; i++) {
    const value = await ask(io, prompt, fallback);
    if (value !== "") return value;
    say(io, "An answer is needed here.");
  }
  throw new Cancelled();
}

/** A yes/no question; the default is what Enter means. */
async function confirm(io: CliIo, prompt: string, fallback = true): Promise<boolean> {
  const answer = (await ask(io, `${prompt} ${fallback ? "[Y/n]" : "[y/N]"}`, "")).toLowerCase();
  if (answer === "") return fallback;
  return answer === "y" || answer === "yes";
}

/** The eight states as `--check` prints them. */
export function reportLines(progress: SetupProgress, facts: SetupFacts): string[] {
  const detail = (step: SetupStep): string => {
    switch (step) {
      case "server":
        return facts.serverRunning ? "the server answers" : "the server does not answer";
      case "certificate":
        return facts.trustedInBrowsers === null
          ? "not checked"
          : facts.trustedInBrowsers
            ? "the system trust store holds the plant CA"
            : "the plant CA is not in the system trust store";
      case "admin":
        return facts.adminHasPassword && facts.adminEmail
          ? facts.adminEmail
          : facts.adminEmail
            ? `${facts.adminEmail}, no password`
            : "no email, no password";
      case "plant":
        return facts.orgName ?? "no plant";
      case "people":
        return `${facts.hasManager ? "a manager" : "no manager"}, ${facts.hasTechnician ? "a technician" : "no technician"}`;
      case "phones":
        return facts.technicianPhoneConnected
          ? "a technician's phone is connected"
          : "no technician's phone yet";
      case "first_task":
        return facts.firstTaskStatus === null
          ? "no first task"
          : `first task ${facts.firstTaskStatus}`;
      case "backup":
        return `${facts.hasSnapshot ? "a snapshot exists" : "no snapshot"}, ${facts.setupCompletedAt === null ? "not finished" : `finished ${stamp(facts.setupCompletedAt)}`}`;
    }
  };
  return SETUP_STEPS.map((step) => {
    const state = progress.states[step];
    const mark = state === "done" ? "done" : state === "todo" ? "todo" : "?   ";
    return `${stepNumber(step)}. ${stepTitle(step).padEnd(16)} ${mark}  ${detail(step)}`;
  });
}

/** Step 2's fact: the data directory's ca.crt is the one in the system anchor. */
function trustedInSystem(io: CliIo, dataDir: string): boolean | null {
  const ca = join(dataDir, "ca.crt");
  if (!existsSync(ca)) return null;
  try {
    return anchorHoldsCa(io, readFileSync(ca, "utf8"));
  } catch {
    return null;
  }
}

export async function runSetupWizard(
  client: SetupClient,
  io: CliIo,
  request: SetupRequest,
): Promise<number> {
  const interactive = !request.check && io.readLine !== undefined;
  const linux = (io.platform ?? process.platform) === "linux";
  say(io, `LineKeeper Up setup — ${client.baseUrl} (data directory ${client.dataDir})`);

  // ---- the server, and the service behind it ----
  let health = await client.health();
  if (health === null) {
    say(
      io,
      `The server does not answer at ${client.baseUrl}: ${client.lastError() ?? "no answer"}.`,
    );
    if (linux) {
      const state = await serviceState(io);
      say(io, serviceLine(state));
      if (interactive && (state === "inactive" || state === "failed")) {
        if (await confirm(io, "Start the service now?").catch(() => false)) {
          const failed = await startService(io);
          if (failed !== null) problem(io, `could not start the service: ${failed}`);
          health = await waitForHealth(client, 30);
        }
      }
    }
    if (health === null) {
      problem(
        io,
        "the server must be running; see: sudo systemctl status lkup, journalctl -u lkup -n 50",
      );
      return 1;
    }
  }
  say(io, `Server ${health.version}, instance ${health.instance_id}, CA ${health.fingerprint}`);

  // ---- the session of this PC (an invite can be typed with --check too, when there is a terminal) ----
  if (!(await ensurePaired(client, io, request, io.readLine !== undefined))) return 1;

  // ---- the pass, and the report ----
  const pass = async (): Promise<Pass | null> => {
    const session = await client.session();
    if (session === null) return null;
    const [people, plant, workOrders, server] = await Promise.all([
      client.people(),
      client.plant(),
      client.workOrders(),
      client.server(),
    ]);
    const facts = setupFacts({
      serverRunning: true,
      trustedInBrowsers: trustedInSystem(io, client.dataDir),
      session,
      people,
      plant,
      workOrders,
      backups: server.backups,
      setupTaskId: client.rememberedTaskId(),
    });
    return { session, people, plant, workOrders, server, facts, progress: evaluate(facts) };
  };
  let current: Pass | null;
  try {
    current = await pass();
  } catch (err) {
    problem(io, `could not read the setup: ${errorText(err)}`);
    return 1;
  }
  if (current === null) {
    problem(
      io,
      "the server no longer accepts this PC's session; run again to pair with a new invite",
    );
    return 1;
  }
  if (!interactive) {
    say(io);
    for (const line of reportLines(current.progress, current.facts)) say(io, line);
    say(io);
    say(
      io,
      current.progress.complete
        ? "Every step is done."
        : `${current.progress.doneCount} of ${current.progress.total} done.${request.check ? "" : " Run lkup setup in a terminal to walk through the open steps."}`,
    );
    return current.progress.complete ? 0 : 1;
  }

  // ---- the steps ----
  const start = request.step ?? current.progress.firstIncomplete ?? "backup";
  const from = SETUP_STEPS.indexOf(start);
  try {
    for (const step of SETUP_STEPS.slice(from)) {
      say(io);
      say(io, `Step ${stepNumber(step)} of ${SETUP_STEPS.length} — ${stepTitle(step)}`);
      await runStep(step, client, io, current);
      const next = await pass();
      if (next === null) {
        problem(
          io,
          "the server no longer accepts this PC's session; run again to pair with a new invite",
        );
        return 1;
      }
      current = next;
    }
  } catch (err) {
    if (err instanceof Cancelled) {
      say(io);
      say(io, "Stopped. The steps done so far stay done; run lkup setup again to continue.");
      return 1;
    }
    problem(io, errorText(err));
    return 1;
  }
  say(io);
  for (const line of reportLines(current.progress, current.facts)) say(io, line);
  say(io);
  say(
    io,
    current.progress.complete
      ? "Your plant is set up. Open the web app signed in as the administrator, and post the plant QR where the phones are."
      : `${current.progress.doneCount} of ${current.progress.total} done; run lkup setup again for the rest.`,
  );
  return current.progress.complete ? 0 : 1;
}

async function waitForHealth(client: SetupClient, seconds: number) {
  for (let i = 0; i < seconds; i++) {
    const health = await client.health();
    if (health !== null) return health;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return null;
}

/** A session for this PC: the stored one, else the first invite, `--invite`, or one typed in. */
async function ensurePaired(
  client: SetupClient,
  io: CliIo,
  request: SetupRequest,
  canAsk: boolean,
): Promise<boolean> {
  if (client.paired()) {
    const session = await client.session();
    if (session !== null) {
      say(io, `This PC is paired as ${session.role} (node ${session.node_id}).`);
      return true;
    }
    say(io, "The server no longer accepts this PC's session: pairing again.");
  }
  let code = normalizeInviteCode(request.invite) ?? client.firstInvite();
  if (
    code !== null &&
    request.invite !== undefined &&
    normalizeInviteCode(request.invite) === null
  ) {
    problem(
      io,
      `--invite ${request.invite} is not an invite code (eight letters or digits, XXXX-XXXX)`,
    );
    return false;
  }
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (code === null) {
      if (!canAsk) {
        problem(
          io,
          `no invite: the first invite (${join(client.dataDir, "first-invite.txt")}) is not readable here; run as root, or pass --invite XXXX-XXXX from Settings → People`,
        );
        return false;
      }
      const typed = normalizeInviteCode(await ask(io, "Invite code (XXXX-XXXX)").catch(() => null));
      if (typed === null) {
        say(io, "That is not an invite code: eight letters or digits, as XXXX-XXXX.");
        continue;
      }
      code = typed;
    }
    const outcome = await client.pair(code);
    if (outcome.ok) {
      say(io, `Paired as ${outcome.role} (node ${outcome.node_id}, "${client.label}").`);
      return true;
    }
    problem(io, `pairing failed: ${errorText(new SetupApiError(outcome.error))}`);
    code = null;
    if (!canAsk) return false;
  }
  return false;
}

async function runStep(step: SetupStep, client: SetupClient, io: CliIo, pass: Pass): Promise<void> {
  switch (step) {
    case "server":
      return stepServer(client, io);
    case "certificate":
      return stepCertificate(client, io, pass);
    case "admin":
      return stepAdmin(client, io, pass);
    case "plant":
      return stepPlant(client, io, pass);
    case "people":
      return stepPeople(client, io, pass);
    case "phones":
      return stepPhones(client, io, pass);
    case "first_task":
      return stepFirstTask(client, io, pass);
    case "backup":
      return stepBackup(client, io, pass);
  }
}

// ---- 1. server ----

async function stepServer(client: SetupClient, io: CliIo): Promise<void> {
  const health = await client.health();
  if ((io.platform ?? process.platform) === "linux") say(io, serviceLine(await serviceState(io)));
  say(
    io,
    health === null
      ? "The server does not answer."
      : `The server answers: version ${health.version}. It runs as the systemd service "lkup", starts with the PC and is restarted after a failure.`,
  );
}

// ---- 2. certificate ----

async function stepCertificate(client: SetupClient, io: CliIo, pass: Pass): Promise<void> {
  if (pass.facts.trustedInBrowsers === true) {
    say(
      io,
      "Trusted: the system store holds the plant's certificate authority (curl, Python, the assistant).",
    );
  } else {
    say(
      io,
      "The server uses its own certificate authority. Adding it to this PC's system store keeps programs and the assistant from warning; Firefox reads the policy file, Chrome its own database.",
    );
    if (await confirm(io, "Add it to this PC's stores now? (needs root)")) {
      const code = await trustCommand.run(["install", "--data-dir", client.dataDir], io, {});
      if (code === 0) say(io, "Added. For Chrome run, as yourself: lkup trust install --user");
      else say(io, "Not added. Browsers can still install it from the server's /trust page.");
    }
  }
  say(
    io,
    "Other computers and phones: phones scan the plant QR; browsers use https://<address>:8420/trust.",
  );
}

// ---- 3. administrator ----

async function stepAdmin(client: SetupClient, io: CliIo, pass: Pass): Promise<void> {
  const me = pass.people.find((p) => p.person_id === pass.session.person_id) ?? null;
  say(
    io,
    "Your email and a password let you sign in to the web app from any computer on the plant network.",
  );
  let email = "";
  for (let i = 0; ; i++) {
    email = await ask(io, "Email", me?.email ?? "");
    if (looksLikeEmail(email)) break;
    if (i + 1 >= ATTEMPTS) throw new Cancelled();
    say(io, "Enter a valid email address; it is what you sign in with.");
  }
  if (email !== (me?.email ?? "")) {
    await client.updatePersonEmail(pass.session.person_id, email);
    say(io, `Email set to ${email}.`);
  }
  if (pass.facts.adminHasPassword) {
    say(io, "A password is set (change it in the web app under My security).");
    return;
  }
  if (!io.readSecret) {
    say(io, "No terminal for a password: set one in the web app under Settings → Security.");
    return;
  }
  for (;;) {
    const password = await io.readSecret(`Password (${MIN_PASSWORD_LENGTH} characters or more): `);
    if (password === null) throw new Cancelled();
    const repeat = await io.readSecret("Repeat the password: ");
    if (repeat === null) throw new Cancelled();
    const bad = passwordProblem(password, repeat);
    if (bad === null) {
      await client.setPassword(pass.session.person_id, password);
      say(io, "Password set.");
      return;
    }
    say(
      io,
      bad === "too_short"
        ? `The password needs at least ${MIN_PASSWORD_LENGTH} characters.`
        : bad === "too_long"
          ? "The password is too long."
          : "The two passwords differ.",
    );
  }
}

// ---- 4. plant ----

function knownTimeZones(): string[] {
  try {
    return Intl.supportedValuesOf("timeZone");
  } catch {
    return [];
  }
}

async function stepPlant(client: SetupClient, io: CliIo, pass: Pass): Promise<void> {
  const site = mainSite(pass.plant);
  const orgNow = pass.plant.org.name;
  say(
    io,
    "The organization is the company; the site is the plant your people belong to (more sites later, in the web app).",
  );
  // The seeded organization name is no default: the step is done only once it changed. The site's
  // seeded name is fine to keep.
  const org = await askRequired(io, "Organization", orgNow === SEED_ORG_NAME ? "" : orgNow);
  const siteName = await askRequired(io, "Site", site?.name ?? SEED_SITE_NAME);
  const pcZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zones = knownTimeZones();
  let zone = "";
  for (let i = 0; ; i++) {
    zone = await ask(
      io,
      "Time zone (IANA)",
      site?.timezone && site.timezone !== "UTC" ? site.timezone : pcZone,
    );
    if (zones.length === 0 || zones.includes(zone)) break;
    if (i + 1 >= ATTEMPTS) throw new Cancelled();
    say(io, `Unknown time zone "${zone}"; an example: ${pcZone}.`);
  }
  const patch = {
    ...(org !== orgNow ? { org_name: org } : {}),
    ...(site !== null ? { site_id: site.id } : {}),
    ...(siteName !== (site?.name ?? "") ? { site_name: siteName } : {}),
    ...(zone !== (site?.timezone ?? "") ? { timezone: zone } : {}),
  };
  if (Object.keys(patch).length > 0) await client.updatePlant(patch);
  say(io, `Plant: ${org}, site ${siteName}, time zone ${zone}.`);
}

// ---- 5. people ----

async function stepPeople(client: SetupClient, io: CliIo, pass: Pass): Promise<void> {
  const siteId = mainSite(pass.plant)?.id;
  say(
    io,
    "Two people to start: a manager who triages requests and assigns work, and a technician who does it on the phone. Enter an empty name to skip one.",
  );
  for (const role of ["manager", "technician"] as const) {
    const existing = firstWithRole(pass.people, role);
    if (existing !== null) {
      say(
        io,
        `${role === "manager" ? "Manager" : "Technician"}: ${existing.name}${existing.email ? ` (${existing.email})` : ""}`,
      );
      continue;
    }
    const name = await ask(io, `${role === "manager" ? "Manager" : "Technician"} name`);
    if (name === "") {
      say(io, `No ${role} for now.`);
      continue;
    }
    let email = "";
    for (let i = 0; ; i++) {
      email = await ask(io, `${role === "manager" ? "Manager" : "Technician"} email (optional)`);
      if (email === "" || looksLikeEmail(email)) break;
      if (i + 1 >= ATTEMPTS) throw new Cancelled();
      say(io, "That does not look like an email address; leave it empty to skip.");
    }
    await client.createPerson({
      name,
      role,
      ...(siteId !== undefined ? { site_id: siteId } : {}),
      ...(email !== "" ? { email } : {}),
    });
    say(io, `${role === "manager" ? "Manager" : "Technician"} ${name} added.`);
  }
}

// ---- 6. phone ----

async function stepPhones(client: SetupClient, io: CliIo, pass: Pass): Promise<void> {
  const technician = firstWithRole(pass.people, "technician");
  if (technician === null) {
    say(io, "No technician yet: add one in step 5; the phone is theirs.");
    return;
  }
  if (livePhone(technician) !== null) {
    say(io, `${technician.name}'s phone is connected.`);
    return;
  }
  const invite = await client.createInvite(technician.person_id);
  const address = pass.server.addresses[0] ?? client.baseUrl;
  const text = connectQrText(
    address,
    pass.server.fingerprint,
    pass.server.instance_id,
    invite.code,
  );
  say(
    io,
    `Install LineKeeper Up on ${technician.name}'s phone, tap "Scan plant QR" and point the camera here:`,
  );
  say(io);
  for (const line of client.qrLines(text)) say(io, `   ${line}`);
  say(io);
  say(
    io,
    `Typing instead: the address ${address} on the Connect screen, the code ${invite.code} on the Sign in screen (valid until ${stamp(invite.expires_at)}, one use).`,
  );
  for (;;) {
    const answer = (
      await ask(io, "Press Enter once the phone shows the plant, or s to skip", "")
    ).toLowerCase();
    if (answer === "s" || answer === "skip") return;
    const people = await client.people();
    const again = firstWithRole(people, "technician");
    if (again !== null && livePhone(again) !== null) {
      say(io, `${again.name}'s phone is connected.`);
      return;
    }
    say(io, "Not connected yet.");
  }
}

// ---- 7. first task ----

async function stepFirstTask(client: SetupClient, io: CliIo, pass: Pass): Promise<void> {
  const technician = firstWithRole(pass.people, "technician");
  if (technician === null) {
    say(io, "No technician yet: add one in step 5; the first task is theirs.");
    return;
  }
  let task = pickFirstTask(pass.workOrders, client.rememberedTaskId());
  if (task === null) {
    const created = await client.createWorkOrder({
      title: FIRST_TASK_TITLE,
      description: FIRST_TASK_DESCRIPTION,
      assignee_id: technician.person_id,
      ...(mainSite(pass.plant)?.id ? { site_id: mainSite(pass.plant)?.id } : {}),
    });
    client.rememberTaskId(created.work_order_id);
    say(
      io,
      `Created ${created.number ?? "the work order"} "${FIRST_TASK_TITLE}" for ${technician.name}.`,
    );
    task =
      (await client.workOrders()).find((o) => o.work_order_id === created.work_order_id) ?? null;
  }
  if (task !== null && isFinished(workOrderStatus(task.status))) {
    say(io, "Done: the phone is connected, signed in and syncing.");
    return;
  }
  say(io, `On the phone: open Work orders, tap "${FIRST_TASK_TITLE}", press Start, then Done.`);
  for (;;) {
    const answer = (await ask(io, "Press Enter to check, or s to skip", "")).toLowerCase();
    if (answer === "s" || answer === "skip") return;
    const orders = await client.workOrders();
    const now = pickFirstTask(orders, client.rememberedTaskId());
    const status = now === null ? null : workOrderStatus(now.status);
    if (isFinished(status)) {
      say(io, "Done: the phone is connected, signed in and syncing.");
      return;
    }
    say(
      io,
      status === null ? "The task is not there yet." : `The task is ${status.replace("_", " ")}.`,
    );
  }
}

// ---- 8. backup and finish ----

async function stepBackup(client: SetupClient, io: CliIo, pass: Pass): Promise<void> {
  const backups = pass.server.backups;
  if (backups?.last_snapshot_at != null) {
    say(
      io,
      `The newest snapshot is from ${stamp(backups.last_snapshot_at)}${pass.server.snapshot_dir ? ` (${pass.server.snapshot_dir})` : ""}.`,
    );
  } else {
    const snapshot = await client.snapshot();
    say(io, `Snapshot written: ${snapshot.file}. The server also takes one every night.`);
  }
  say(
    io,
    backups?.target
      ? `Automatic copies go to ${backups.target}.`
      : "No folder for automatic copies yet: choose one on another disk or a share in the web app, Settings → Server → Backup copies.",
  );
  if (pass.facts.setupCompletedAt !== null) {
    say(io, `The setup was finished ${stamp(pass.facts.setupCompletedAt)}.`);
    return;
  }
  if (await confirm(io, "Finish the setup now? (the open steps stay reachable)")) {
    await client.updatePlant({ setup_completed_at: Date.now() });
    say(io, "Finished.");
  }
}
