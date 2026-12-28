import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { Button, Field, Input, Lamp, Select } from "@lkup/ui";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  copyLine,
  FOLDER_EXAMPLE,
  folderToSave,
  refusalText,
  type TargetOutcome,
} from "./backup-folder.ts";
import { canForgetServer, type HealthState, lampState, statusText } from "./health.ts";
import { JustBootedContext } from "./live.ts";
import {
  certificateStatus,
  type OutcomeText,
  type ServiceState,
  type StartReport,
  type StopReport,
  serviceText,
  startOutcomeText,
  stopOutcomeText,
  type TrustReport,
  trustOutcomeText,
} from "./os-trust.ts";
import { stamp } from "./overview.ts";
import { formatConnectQr, plantQrOf, qrSvg } from "./plant-qr.ts";
import {
  type AdminPerson,
  type BackupsReadout,
  firstTaskDescription,
  firstTaskTitle,
  firstWithRole,
  inviteUsable,
  livePhone,
  looksLikeEmail,
  MIN_PASSWORD_LENGTH,
  mainSite,
  type PasswordProblem,
  passwordProblem,
  pickFirstTask,
  SEED_ORG_NAME,
  SEED_SITE_NAME,
  SETUP_STEPS,
  type SetupBundle,
  type SetupFacts,
  type SetupProgress,
  type SetupStep,
  setupErrorText,
  stepBefore,
  timeZoneOptions,
} from "./setup-progress.ts";

// The eight steps' panes (contracts §129, W3; the Mac's SetupSteps.swift). Every pane reads what the
// server said in the last refresh (`StepContext.bundle`) and writes through the shell's commands
// (src-tauri/src/setup.rs); after a write the window refreshes, and the step turns green only when
// the server's answer says so. Steps 1 and 2 are verified here, not performed.

export interface InviteIssued {
  code: string;
  expires_at: number;
}

/** What a pane needs from the Setup tab. */
export interface StepContext {
  bundle: SetupBundle;
  facts: SetupFacts;
  progress: SetupProgress;
  health: HealthState;
  /** The state of the systemd service `lkup`. */
  service: ServiceState;
  refresh: () => Promise<void>;
  go: (step: SetupStep) => void;
  next: () => void;
  back: () => void;
  openWebApp: () => void;
  showQr: () => void;
}

// ---- the words of every step ----

export function stepShortTitle(step: SetupStep): string {
  switch (step) {
    case "server":
      return t`Server`;
    case "certificate":
      return t`Certificate`;
    case "admin":
      return t`Administrator`;
    case "plant":
      return t`Plant`;
    case "people":
      return t`People`;
    case "phones":
      return t`Phone`;
    case "first_task":
      return t`First task`;
    case "backup":
      return t`Backup & finish`;
  }
}

export function stepTitle(step: SetupStep): string {
  switch (step) {
    case "server":
      return t`The server on this PC`;
    case "certificate":
      return t`Trust the certificate`;
    case "admin":
      return t`Your administrator account`;
    case "plant":
      return t`Name the plant`;
    case "people":
      return t`Add a manager and a technician`;
    case "phones":
      return t`Connect the technician's phone`;
    case "first_task":
      return t`The first task`;
    case "backup":
      return t`Backup and finish`;
  }
}

export function stepLead(step: SetupStep): string {
  switch (step) {
    case "server":
      return t`LineKeeper Up runs as a systemd service on this PC: it starts with the PC and keeps running after you close this window. Phones on the same Wi‑Fi connect to it.`;
    case "certificate":
      return t`The server uses its own certificate. Trusting it once keeps the browsers on this PC from warning when you open the web app.`;
    case "admin":
      return t`With an email and a password you can sign in to the web app from any computer on the plant network, without this PC.`;
    case "plant":
      return t`The organization is the company; the site is the plant your people belong to. More sites can be added later in the web app.`;
    case "people":
      return t`Two people to start: a manager who triages requests and assigns work, and a technician who does it on the phone. You can add more later in the web app.`;
    case "phones":
      return t`Install LineKeeper Up on the technician's phone and scan this code. It carries the server address, the certificate fingerprint and a one-time invite; the phone connects and signs in by itself.`;
    case "first_task":
      return t`A small work order for the technician. When it turns green here, the phone is connected, signed in and syncing — the whole path works.`;
    case "backup":
      return t`Make the first backup, check the list, and finish. Everything here can be changed later.`;
  }
}

function passwordProblemText(problem: PasswordProblem): string {
  switch (problem) {
    case "too_short":
      return t`The password needs at least ${MIN_PASSWORD_LENGTH} characters.`;
    case "too_long":
      return t`The password is too long.`;
    case "differs":
      return t`The two passwords differ.`;
  }
}

// ---- pieces the panes share ----

/** Busy flag and error text of one pane's writes. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(work: () => Promise<void>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      await work();
      return true;
    } catch (failure) {
      setError(setupErrorText(String(failure)));
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, setError, run };
}

/** A lamp and a line: the state of a thing in words. */
export function Line({
  tone,
  lit = true,
  children,
  detail,
}: {
  tone: "run" | "warn" | "stop";
  lit?: boolean;
  children: ReactNode;
  detail?: ReactNode;
}) {
  return (
    <div className="win-line">
      <Lamp state={tone} lit={lit} />
      <div>
        <p className="win-line__text">{children}</p>
        {detail ? <p className="win-line__detail">{detail}</p> : null}
      </div>
    </div>
  );
}

function Footer({
  ctx,
  step,
  primary,
  submit = false,
  disabled = false,
  busy = false,
  secondary,
  onPrimary,
}: {
  ctx: StepContext;
  step: SetupStep;
  primary: ReactNode;
  submit?: boolean;
  disabled?: boolean;
  busy?: boolean;
  secondary?: ReactNode;
  onPrimary?: () => void;
}) {
  return (
    <div className="win-footer-row">
      {stepBefore(step) !== null && (
        <Button variant="secondary" onClick={ctx.back} disabled={busy}>
          <Trans>Back</Trans>
        </Button>
      )}
      <span className="win-spacer" />
      {secondary}
      <Button
        type={submit ? "submit" : "button"}
        variant="primary"
        disabled={disabled || busy}
        onClick={submit ? undefined : onPrimary}
      >
        {primary}
      </Button>
    </div>
  );
}

export function ErrorText({ text }: { text: string | null }) {
  return text === null ? null : (
    <p className="win-error" role="alert">
      {text}
    </p>
  );
}

/** What a command that asked the system for something came to: one line, calm, good or an error. */
export function OutcomeLine({ outcome }: { outcome: OutcomeText | null }) {
  return outcome === null ? null : (
    <p
      className="win-outcome"
      data-tone={outcome.tone}
      role={outcome.tone === "error" ? "alert" : "status"}
    >
      {outcome.text}
    </p>
  );
}

// ---- 1. Server ----

/**
 * The systemd service `lkup` in words, with "Start the service" while it is stopped: `systemctl start`
 * through pkexec, one prompt. Stopping it is `sudo systemctl stop lkup`. Shared by this step, the Overview and Settings.
 */
export function ServiceControl({
  service,
  lamp,
  allowStop = false,
}: {
  service: ServiceState;
  lamp: HealthState["lamp"];
  /** Settings offers "Stop the service" for a running one (the Mac's "Stop server"); step 1 and the Overview do not. */
  allowStop?: boolean;
}) {
  // The computer started a moment ago: a stopped service is about to start (App provides it).
  const text = serviceText(service, lamp, useContext(JustBootedContext));
  const [outcome, setOutcome] = useState<OutcomeText | null>(null);
  const [stopping, setStopping] = useState(false);
  const { busy, error, run } = useAction();

  async function start(): Promise<void> {
    setOutcome(null);
    setStopping(false);
    await run(async () => {
      setOutcome(startOutcomeText(await invoke<StartReport>("start_service")));
    });
  }

  async function stop(): Promise<void> {
    setOutcome(null);
    setStopping(true);
    await run(async () => {
      setOutcome(stopOutcomeText(await invoke<StopReport>("stop_service")));
    });
  }

  const showStart = text.canStart || (busy && !stopping);
  const showStop = allowStop && (text.canStop || (busy && stopping));
  return (
    <>
      <Line tone={text.tone} lit={text.lit} detail={text.detail}>
        {text.title}
      </Line>
      {/* The button stays while the command runs: the service state changes under it. */}
      {(showStart || showStop) && (
        <div className="win-actions">
          {showStart && (
            <Button variant="primary" onClick={() => void start()} disabled={busy}>
              {busy ? <Trans>Starting the service…</Trans> : <Trans>Start the service</Trans>}
            </Button>
          )}
          {showStop && (
            <Button variant="secondary" onClick={() => void stop()} disabled={busy}>
              {busy ? <Trans>Stopping the service…</Trans> : <Trans>Stop the service</Trans>}
            </Button>
          )}
        </div>
      )}
      {showStop && !busy && (
        <p className="win-muted">
          <Trans>
            Stopping the server stops the sync of every phone until it runs again. It starts by
            itself at the next boot. The system asks for your password once.
          </Trans>
        </p>
      )}
      {busy && (
        <p className="win-muted">
          <Trans>Waiting for the system prompt; this can take up to half a minute.</Trans>
        </p>
      )}
      <OutcomeLine outcome={outcome} />
      <ErrorText text={error} />
    </>
  );
}

/**
 * "Forget this server…" (contracts §134), shown only while the server answering is not the one this
 * app was set up with (`canForgetServer`). It asks first, in the window, in plain words; "Forget and
 * connect again" has the shell delete the pin and the pairing and check afresh (a first run), after
 * which the window asks for an administrator invite. The pin never moves without this click, or
 * without `--invite` from the installer.
 */
export function ForgetServer({ health }: { health: HealthState }) {
  const [confirming, setConfirming] = useState(false);
  const { busy, error, run } = useAction();
  if (!canForgetServer(health)) return null;

  async function forget(): Promise<void> {
    await run(async () => {
      await invoke("forget_server");
      setConfirming(false);
    });
  }

  if (!confirming) {
    return (
      <div className="win-actions">
        <Button variant="secondary" onClick={() => setConfirming(true)}>
          <Trans>Forget this server…</Trans>
        </Button>
      </div>
    );
  }
  return (
    <div className="win-prompt">
      <p className="win-prompt__text">
        <Trans>
          This app will forget the server it was set up with and trust the one that answers now. Do
          this only if you reinstalled LineKeeper Up on this PC on purpose. You will connect again
          as the administrator with an invite code.
        </Trans>
      </p>
      <div className="win-actions">
        <Button variant="danger" onClick={() => void forget()} disabled={busy}>
          <Trans>Forget and connect again</Trans>
        </Button>
        <Button variant="secondary" onClick={() => setConfirming(false)} disabled={busy}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
      <ErrorText text={error} />
    </div>
  );
}

export function ServerStep({ ctx }: { ctx: StepContext }) {
  const text = statusText(ctx.health);
  return (
    <div className="win-step">
      <div className="win-card">
        <Line
          tone={lampState(ctx.health.lamp)}
          lit={ctx.health.lamp !== "grey"}
          detail={text.detail}
        >
          {text.title}
        </Line>
        <ForgetServer health={ctx.health} />
        <ServiceControl service={ctx.service} lamp={ctx.health.lamp} />
      </div>
      <p className="win-muted">
        <Trans>
          The server runs as the systemd service “lkup”, which starts with the PC. This app can
          start it when it is stopped; to stop it, run sudo systemctl stop lkup.
        </Trans>
      </p>
      <Footer ctx={ctx} step="server" primary={<Trans>Continue</Trans>} onPrimary={ctx.next} />
    </div>
  );
}

// ---- 2. Certificate ----

/**
 * The button that adds the server's certificate to this PC's stores, with the wait, the outcome and
 * the error under it: `lkup trust install` through pkexec, one prompt. Shared by this step, the Overview and
 * Settings; `canTrust` is `certificateStatus(...).canTrust`, `onDone` hears the report.
 */
export function TrustAction({
  canTrust,
  onDone,
  onBusy,
}: {
  canTrust: boolean;
  onDone: (report: TrustReport) => Promise<void> | void;
  /** Told when the command starts and ends: a step keeps its own buttons still meanwhile. */
  onBusy?: (busy: boolean) => void;
}) {
  const [outcome, setOutcome] = useState<OutcomeText | null>(null);
  const { busy, error, run } = useAction();

  useEffect(() => {
    onBusy?.(busy);
  }, [busy, onBusy]);

  async function trust(): Promise<void> {
    setOutcome(null);
    await run(async () => {
      const report = await invoke<TrustReport>("trust_in_os");
      setOutcome(trustOutcomeText(report));
      await onDone(report);
    });
  }

  return (
    <>
      {/* The button stays while the command runs: the answer is still on its way. */}
      {(canTrust || busy) && (
        <div className="win-actions">
          <Button variant="primary" onClick={() => void trust()} disabled={busy}>
            <Trans>Trust in this PC's browsers</Trans>
          </Button>
        </div>
      )}
      {busy && (
        <p className="win-muted">
          <Trans>Waiting for the system prompt; this can take up to a minute.</Trans>
        </p>
      )}
      <OutcomeLine outcome={outcome} />
      <ErrorText text={error} />
    </>
  );
}

export function CertificateStep({ ctx }: { ctx: StepContext }) {
  const status = certificateStatus(ctx.facts.trustedInBrowsers, ctx.health);
  const { pinned, fingerprint } = ctx.health;
  const same = pinned !== null && pinned === fingerprint;
  const differ = pinned !== null && fingerprint !== null && pinned !== fingerprint;
  const [trusting, setTrusting] = useState(false);

  return (
    <div className="win-step">
      <div className="win-card">
        <Line tone={status.tone} lit={status.lit} detail={status.detail}>
          {status.title}
        </Line>
        <TrustAction canTrust={status.canTrust} onDone={ctx.refresh} onBusy={setTrusting} />
      </div>
      <div className="win-card">
        <h3 className="win-card__title">
          <Trans>Fingerprints</Trans>
        </h3>
        <dl className="win-trust__fps">
          <dt>
            <Trans>Pinned by this assistant</Trans>
          </dt>
          <dd className="ui-mono">{pinned ?? "—"}</dd>
          <dt>
            <Trans>The server names</Trans>
          </dt>
          <dd className="ui-mono">{fingerprint ?? "—"}</dd>
        </dl>
        {same && (
          <p className="win-muted">
            <Trans>
              They match: this is the certificate the assistant pinned on its first run.
            </Trans>
          </p>
        )}
        {differ && (
          <p className="win-error" role="alert">
            <Trans>
              They differ: the server hands out another certificate than the pinned one. Do not
              trust it.
            </Trans>
          </p>
        )}
      </div>
      <p className="win-muted">
        <Trans>
          This assistant already trusts the server's certificate for its own requests: it pinned it
          on the first run. Whether the programs on this PC trust it is a separate question that the
          system store answers. The lkup-server package normally adds it there, with the Firefox
          policy and your Chrome database; the button does the same, once the two fingerprints above
          match, and the system asks for your password once.
        </Trans>
      </p>
      <Footer
        ctx={ctx}
        step="certificate"
        primary={<Trans>Continue</Trans>}
        busy={trusting}
        onPrimary={ctx.next}
      />
    </div>
  );
}

// ---- 3. Administrator ----

export function AdminStep({ ctx }: { ctx: StepContext }) {
  const admin =
    ctx.bundle.people?.find((p) => p.person_id === ctx.bundle.session?.person_id) ?? null;
  const hasPassword = ctx.facts.adminHasPassword;
  const [email, setEmail] = useState(admin?.email ?? "");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const { busy, error, setError, run } = useAction();

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    const login = email.trim();
    if (!looksLikeEmail(login)) {
      setError(t`Enter a valid email address; it is what you sign in with.`);
      return;
    }
    if (!hasPassword) {
      const problem = passwordProblem(password, repeat);
      if (problem !== null) {
        setError(passwordProblemText(problem));
        return;
      }
    }
    const emailChanged = login !== (admin?.email ?? "");
    const ok = await run(async () => {
      if (emailChanged || !hasPassword) {
        await invoke("save_admin", {
          email: emailChanged ? login : null,
          password: hasPassword ? null : password,
        });
      }
      await ctx.refresh();
    });
    if (ok) {
      setPassword("");
      setRepeat("");
      ctx.next();
    }
  }

  return (
    <form className="win-step" onSubmit={(event) => void submit(event)} noValidate>
      <div className="win-card">
        <Field
          label={<Trans>Email</Trans>}
          htmlFor="admin-email"
          hint={<Trans>It is your login, together with the password.</Trans>}
        >
          <Input
            id="admin-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@plant.example"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        {hasPassword ? (
          <Line tone="run" detail={<Trans>Change it in the web app under My security.</Trans>}>
            <Trans>A password is set.</Trans>
          </Line>
        ) : (
          <>
            <Field
              label={<Trans>Password</Trans>}
              htmlFor="admin-password"
              hint={<Trans>At least {MIN_PASSWORD_LENGTH} characters.</Trans>}
            >
              <Input
                id="admin-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
              />
            </Field>
            <Field label={<Trans>Repeat</Trans>} htmlFor="admin-repeat">
              <Input
                id="admin-repeat"
                type="password"
                value={repeat}
                onChange={(e) => setRepeat(e.target.value)}
                autoComplete="new-password"
              />
            </Field>
          </>
        )}
      </div>
      <ErrorText text={error} />
      <Footer ctx={ctx} step="admin" primary={<Trans>Continue</Trans>} submit busy={busy} />
    </form>
  );
}

// ---- 4. Plant ----

/** The time zones this webview knows; empty when it cannot list them. */
function knownTimeZones(): string[] {
  try {
    return Intl.supportedValuesOf("timeZone");
  } catch {
    return [];
  }
}

function pcTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function PlantStep({ ctx }: { ctx: StepContext }) {
  const site = mainSite(ctx.bundle.plant);
  const orgNow = ctx.bundle.plant?.org.name ?? "";
  const pcZone = pcTimeZone();
  const zones = useMemo(
    () => timeZoneOptions(knownTimeZones(), site?.timezone ?? "", pcZone, "UTC"),
    [site?.timezone, pcZone],
  );
  const [org, setOrg] = useState(orgNow === SEED_ORG_NAME ? "" : orgNow);
  const [siteName, setSiteName] = useState(
    site === null || site.name === SEED_SITE_NAME ? "" : site.name,
  );
  // Until the plant is named the server's zone is its default: offer this PC's.
  const [zone, setZone] = useState(
    ctx.progress.states.plant === "done" ? (site?.timezone ?? pcZone) : pcZone,
  );
  const { busy, error, setError, run } = useAction();

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    const orgValue = org.trim();
    const siteValue = siteName.trim();
    if (orgValue === "") {
      setError(t`Enter the organization's name.`);
      return;
    }
    if (siteValue === "") {
      setError(t`Enter the site's name.`);
      return;
    }
    const ok = await run(async () => {
      await invoke("save_plant", {
        org_name: orgValue,
        site_id: site?.id ?? null,
        site_name: siteValue,
        timezone: zone,
      });
      await ctx.refresh();
    });
    if (ok) ctx.next();
  }

  return (
    <form className="win-step" onSubmit={(event) => void submit(event)} noValidate>
      <div className="win-card">
        <Field label={<Trans>Organization</Trans>} htmlFor="plant-org">
          <Input
            id="plant-org"
            value={org}
            onChange={(e) => setOrg(e.target.value)}
            placeholder="Acme Plastics"
            autoComplete="off"
          />
        </Field>
        <Field label={<Trans>Site</Trans>} htmlFor="plant-site">
          <Input
            id="plant-site"
            value={siteName}
            onChange={(e) => setSiteName(e.target.value)}
            placeholder="Main plant"
            autoComplete="off"
          />
        </Field>
        <Field
          label={<Trans>Time zone</Trans>}
          htmlFor="plant-zone"
          hint={<Trans>Work orders and reports show times in the site's time zone.</Trans>}
        >
          <Select id="plant-zone" value={zone} onChange={(e) => setZone(e.target.value)}>
            {zones.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <ErrorText text={error} />
      <Footer ctx={ctx} step="plant" primary={<Trans>Continue</Trans>} submit busy={busy} />
    </form>
  );
}

// ---- 5. People ----

function PersonCard({
  title,
  note,
  existing,
  name,
  email,
  onName,
  onEmail,
  idPrefix,
}: {
  title: ReactNode;
  note: ReactNode;
  existing: AdminPerson | null;
  name: string;
  email: string;
  onName: (value: string) => void;
  onEmail: (value: string) => void;
  idPrefix: string;
}) {
  return (
    <div className="win-card">
      <h3 className="win-card__title">{title}</h3>
      {existing !== null ? (
        <Line tone="run" detail={existing.email ?? <Trans>no email</Trans>}>
          {existing.name}
        </Line>
      ) : (
        <>
          <Field label={<Trans>Name</Trans>} htmlFor={`${idPrefix}-name`}>
            <Input
              id={`${idPrefix}-name`}
              value={name}
              onChange={(e) => onName(e.target.value)}
              placeholder={t`First and last name`}
              autoComplete="off"
            />
          </Field>
          <Field
            label={<Trans>Email</Trans>}
            optional={<Trans>optional</Trans>}
            htmlFor={`${idPrefix}-email`}
          >
            <Input
              id={`${idPrefix}-email`}
              type="email"
              value={email}
              onChange={(e) => onEmail(e.target.value)}
              placeholder="name@plant.example"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
        </>
      )}
      <p className="win-muted">{note}</p>
    </div>
  );
}

export function PeopleStep({ ctx }: { ctx: StepContext }) {
  const people = ctx.bundle.people ?? [];
  const manager = firstWithRole(people, "manager");
  const technician = firstWithRole(people, "technician");
  const siteId = mainSite(ctx.bundle.plant)?.id ?? null;
  const [managerName, setManagerName] = useState("");
  const [managerEmail, setManagerEmail] = useState("");
  const [techName, setTechName] = useState("");
  const [techEmail, setTechEmail] = useState("");
  const { busy, error, setError, run } = useAction();

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    const missing: { role: string; name: string; email: string }[] = [];
    if (manager === null) {
      missing.push({ role: "manager", name: managerName.trim(), email: managerEmail.trim() });
    }
    if (technician === null) {
      missing.push({ role: "technician", name: techName.trim(), email: techEmail.trim() });
    }
    if (missing.length === 0) {
      ctx.next();
      return;
    }
    for (const person of missing) {
      if (person.name === "") {
        setError(
          person.role === "manager"
            ? t`Enter the manager's name, or skip for now.`
            : t`Enter the technician's name, or skip for now.`,
        );
        return;
      }
      if (person.email !== "" && !looksLikeEmail(person.email)) {
        setError(
          person.role === "manager"
            ? t`The manager's email does not look right.`
            : t`The technician's email does not look right.`,
        );
        return;
      }
    }
    const ok = await run(async () => {
      try {
        for (const person of missing) {
          await invoke("create_person", {
            name: person.name,
            role: person.role,
            site_id: siteId,
            email: person.email === "" ? null : person.email,
          });
        }
      } finally {
        // What was created stays created, also when the second call failed.
        await ctx.refresh();
      }
    });
    if (ok) ctx.next();
  }

  return (
    <form className="win-step" onSubmit={(event) => void submit(event)} noValidate>
      <PersonCard
        idPrefix="manager"
        title={<Trans>Manager</Trans>}
        note={
          <Trans>
            Triages requests, assigns work, keeps the asset list. Works in the web app with the
            email and a password, or on a phone.
          </Trans>
        }
        existing={manager}
        name={managerName}
        email={managerEmail}
        onName={setManagerName}
        onEmail={setManagerEmail}
      />
      <PersonCard
        idPrefix="technician"
        title={<Trans>Technician</Trans>}
        note={
          <Trans>
            Does the work orders on the phone. The email is optional; the phone signs in with an
            invite.
          </Trans>
        }
        existing={technician}
        name={techName}
        email={techEmail}
        onName={setTechName}
        onEmail={setTechEmail}
      />
      <ErrorText text={error} />
      <Footer
        ctx={ctx}
        step="people"
        primary={<Trans>Continue</Trans>}
        submit
        busy={busy}
        secondary={
          manager === null || technician === null ? (
            <Button variant="secondary" onClick={ctx.next} disabled={busy}>
              <Trans>Skip for now</Trans>
            </Button>
          ) : null
        }
      />
    </form>
  );
}

// ---- 6. Phone ----

/** Invites issued in this run, by person: coming back to the step shows the same code. */
const issuedInvites = new Map<string, InviteIssued>();

export function PhonesStep({ ctx }: { ctx: StepContext }) {
  const technician = firstWithRole(ctx.bundle.people ?? [], "technician");
  const techId = technician?.person_id ?? null;
  const phone = technician === null ? null : livePhone(technician);
  const [invite, setInvite] = useState<InviteIssued | null>(() =>
    techId === null ? null : (issuedInvites.get(techId) ?? null),
  );
  const [error, setError] = useState<string | null>(null);
  const requested = useRef<string | null>(null);

  const issue = useCallback(async (personId: string): Promise<void> => {
    setError(null);
    try {
      const issued = await invoke<InviteIssued>("person_invite", { person_id: personId });
      issuedInvites.set(personId, issued);
      setInvite(issued);
    } catch (failure) {
      requested.current = null;
      setError(setupErrorText(String(failure)));
    }
  }, []);

  useEffect(() => {
    if (techId === null || requested.current === techId) return;
    requested.current = techId;
    const known = issuedInvites.get(techId);
    if (known && inviteUsable(known.expires_at, Date.now())) return;
    void issue(techId);
  }, [techId, issue]);

  const qr = ctx.bundle.server ? plantQrOf(ctx.bundle.server) : null;
  const qrText = qr !== null && invite !== null ? formatConnectQr(qr, invite.code) : null;
  const address = qr?.url ?? "";
  const personName = technician?.name ?? "";
  const validUntil = invite === null ? "" : stamp(invite.expires_at);

  return (
    <div className="win-step">
      {technician === null ? (
        <div className="win-card">
          <Line
            tone="warn"
            detail={<Trans>Add one in the previous step; the phone is theirs.</Trans>}
          >
            <Trans>No technician yet</Trans>
          </Line>
          <Button variant="secondary" onClick={() => ctx.go("people")}>
            <Trans>Back to People</Trans>
          </Button>
        </div>
      ) : (
        <div className="win-card win-phone">
          <div className="win-phone__qr">
            {qrText !== null ? (
              // biome-ignore lint/security/noDangerouslySetInnerHtml: the SVG is generated locally from the QR text
              <div className="win-qr__image" dangerouslySetInnerHTML={{ __html: qrSvg(qrText) }} />
            ) : (
              <div className="win-qr__image win-qr__image--empty" />
            )}
            {invite !== null && (
              <>
                <p className="win-phone__code ui-mono">{invite.code}</p>
                <p className="win-muted">
                  <Trans>Valid until {validUntil}</Trans>
                </p>
              </>
            )}
          </div>
          <div className="win-phone__text">
            <h3 className="win-card__title">
              <Trans>For {personName}</Trans>
            </h3>
            <ol className="win-steps-list">
              <li>
                <Trans>
                  On the phone, install LineKeeper Up from the App Store or Google Play.
                </Trans>
              </li>
              <li>
                <Trans>Open it, tap Scan plant QR and point the camera here.</Trans>
              </li>
              <li>
                <Trans>Check the fingerprint, tap Trust. The phone signs in by itself.</Trans>
              </li>
            </ol>
            {qr !== null && (
              <p className="win-muted">
                <Trans>
                  Typing instead: the address {address} and the code, on the Connect and Sign in
                  screens.
                </Trans>
              </p>
            )}
            {phone !== null ? (
              <Line tone="run" detail={phone.label}>
                <Trans>{personName}'s phone is connected</Trans>
              </Line>
            ) : (
              <Line tone="warn" lit={false}>
                <Trans>Waiting for the phone…</Trans>
              </Line>
            )}
            <Button variant="secondary" size="sm" onClick={() => void issue(technician.person_id)}>
              <Trans>New code</Trans>
            </Button>
          </div>
        </div>
      )}
      <p className="win-muted">
        <Trans>
          An invite works once and expires in 24 hours. The plant QR without a code is under Plant
          QR… — post it where the phones are.
        </Trans>
      </p>
      <ErrorText text={error} />
      <Footer ctx={ctx} step="phones" primary={<Trans>Continue</Trans>} onPrimary={ctx.next} />
    </div>
  );
}

// ---- 7. First task ----

export function FirstTaskStep({ ctx }: { ctx: StepContext }) {
  const people = ctx.bundle.people ?? [];
  const technician = firstWithRole(people, "technician");
  const siteId = mainSite(ctx.bundle.plant)?.id ?? null;
  const orders = ctx.bundle.work_orders ?? [];
  const taskTitle = firstTaskTitle();
  const technicianName = technician?.name ?? "";
  // The same task the progress follows: the remembered one, else the assistant's by its title.
  const task = pickFirstTask(orders, ctx.bundle.setup_task_id, taskTitle);
  const { busy, error, run } = useAction();

  async function create(): Promise<void> {
    if (technician === null) return;
    await run(async () => {
      await invoke("create_first_task", {
        title: taskTitle,
        description: firstTaskDescription(),
        assignee_id: technician.person_id,
        site_id: siteId,
      });
      await ctx.refresh();
    });
  }

  let status: ReactNode = null;
  if (task !== null) {
    switch (task.status) {
      case "done":
      case "closed":
        status = (
          <Line tone="run">
            <Trans>Done — the phone is connected, signed in and syncing</Trans>
          </Line>
        );
        break;
      case "in_progress":
        status = (
          <Line tone="warn">
            <Trans>In progress on the phone — press Done there</Trans>
          </Line>
        );
        break;
      case "on_hold":
        status = (
          <Line tone="warn">
            <Trans>On hold on the phone — press Start, then Done</Trans>
          </Line>
        );
        break;
      default:
        status = (
          <Line tone="warn" lit={false}>
            <Trans>Waiting: not opened on the phone yet</Trans>
          </Line>
        );
    }
  }

  return (
    <div className="win-step">
      {task !== null ? (
        <>
          <div className="win-card">
            <p className="win-task">
              <span className="ui-mono">{task.number ?? "WO"}</span> {task.title}
            </p>
            {technician !== null && (
              <p className="win-muted">
                <Trans>Assigned to {technicianName}</Trans>
              </p>
            )}
            {status}
          </div>
          {!ctx.facts.technicianPhoneConnected && (
            <Line
              tone="warn"
              detail={<Trans>Connect it in the previous step; the task waits here.</Trans>}
            >
              <Trans>The technician's phone is not connected yet</Trans>
            </Line>
          )}
          <div className="win-muted">
            <p>
              <Trans>On the phone:</Trans>
            </p>
            <ol className="win-steps-list">
              <li>
                <Trans>
                  Open Work orders (or Assigned to me on the home screen) and tap the task.
                </Trans>
              </li>
              <li>
                <Trans>Press Start, then Done.</Trans>
              </li>
              <li>
                <Trans>Watch this line turn green — usually within a few seconds.</Trans>
              </li>
            </ol>
          </div>
        </>
      ) : technician === null ? (
        <div className="win-card">
          <Line tone="warn" detail={<Trans>Add one in step 5; the first task is theirs.</Trans>}>
            <Trans>No technician yet</Trans>
          </Line>
          <Button variant="secondary" onClick={() => ctx.go("people")}>
            <Trans>Back to People</Trans>
          </Button>
        </div>
      ) : (
        <div className="win-card">
          <p className="win-muted">
            <Trans>
              The task is called “{taskTitle}” and goes to {technicianName}.
            </Trans>
          </p>
          <Button variant="primary" onClick={() => void create()} disabled={busy}>
            <Trans>Create the first task</Trans>
          </Button>
        </div>
      )}
      <ErrorText text={error} />
      <Footer ctx={ctx} step="first_task" primary={<Trans>Continue</Trans>} onPrimary={ctx.next} />
    </div>
  );
}

// ---- 8. Backup and finish ----

/**
 * The folder the server copies its backups into (contracts §134). While one is set: the folder, how
 * the last copy went, "Change…" and "Stop automatic copies". While none is (and under "Change…"): a
 * field that takes a typed or pasted path (a mounted network folder is a normal case), "Choose
 * folder…" beside it, and Save. The server checks the folder as the service account and says why it
 * refuses one; the refusal is shown as a sentence. Shared by this step and the Overview; `onChanged`
 * re-reads the server after a save or a stop.
 */
export function BackupFolder({
  backups,
  onChanged,
}: {
  backups: BackupsReadout | null;
  onChanged: () => Promise<void>;
}) {
  const target = backups?.target ?? null;
  const copy = copyLine(backups);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const { busy, error, setError, run } = useAction();
  const fieldId = useId();
  const showForm = target === null || editing;
  const folder = folderToSave(text);
  const example = FOLDER_EXAMPLE;

  /** The system's folder window; what it returns fills the field, which stays editable. */
  async function choose(): Promise<void> {
    setError(null);
    try {
      const picked = await open({
        directory: true,
        multiple: false,
        title: t`Choose the folder for automatic copies`,
      });
      if (typeof picked === "string") setText(picked);
    } catch (failure) {
      const reason = String(failure);
      setError(t`The folder window could not be opened (${reason}).`);
    }
  }

  /** `path` is the trimmed folder to start the copies in, null to stop them. */
  async function send(path: string | null): Promise<void> {
    await run(async () => {
      const outcome = await invoke<TargetOutcome>("set_backup_target", { path });
      if (outcome.status === "refused") {
        setError(refusalText(outcome.reason, outcome.detail));
        return;
      }
      setEditing(false);
      if (path === null) setText("");
      await onChanged();
    });
  }

  function submit(event: FormEvent): void {
    event.preventDefault();
    if (folder !== null) void send(folder);
  }

  return (
    <>
      {target !== null ? (
        <>
          <dl className="win-kv">
            <dt>
              <Trans>Folder</Trans>
            </dt>
            <dd>
              <span className="win-path ui-mono">{target}</span>
            </dd>
          </dl>
          {copy !== null && (
            <Line tone={copy.tone} detail={copy.detail}>
              {copy.text}
            </Line>
          )}
        </>
      ) : (
        <Line tone="warn" lit={false}>
          <Trans>No folder for automatic copies</Trans>
        </Line>
      )}
      {showForm ? (
        <form onSubmit={submit} noValidate>
          <Field
            label={<Trans>Folder for the copies</Trans>}
            htmlFor={fieldId}
            hint={
              <Trans>
                Type or paste the full path, for example {example}. The server runs as its own
                account, so use a folder that account can write to. A network folder works once it
                is mounted.
              </Trans>
            }
          >
            <div className="win-folder">
              <Input
                id={fieldId}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setError(null);
                }}
                placeholder={example}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
              />
              <Button variant="secondary" onClick={() => void choose()} disabled={busy}>
                <Trans>Choose folder…</Trans>
              </Button>
            </div>
          </Field>
          <div className="win-actions">
            <Button type="submit" variant="primary" disabled={busy || folder === null}>
              <Trans>Save</Trans>
            </Button>
            {target !== null && (
              <Button
                variant="secondary"
                onClick={() => {
                  setEditing(false);
                  setError(null);
                }}
                disabled={busy}
              >
                <Trans>Cancel</Trans>
              </Button>
            )}
          </div>
        </form>
      ) : (
        <div className="win-actions">
          <Button
            variant="secondary"
            onClick={() => {
              setText(target ?? "");
              setError(null);
              setEditing(true);
            }}
            disabled={busy}
          >
            <Trans>Change…</Trans>
          </Button>
          <Button variant="secondary" onClick={() => void send(null)} disabled={busy}>
            <Trans>Stop automatic copies</Trans>
          </Button>
        </div>
      )}
      <ErrorText text={error} />
    </>
  );
}

export function BackupStep({ ctx }: { ctx: StepContext }) {
  const backups = ctx.bundle.server?.backups ?? null;
  const snapshotDir = ctx.bundle.server?.snapshot_dir ?? null;
  const finishedAt = ctx.facts.setupCompletedAt;
  const finishedText = finishedAt === null ? "" : stamp(finishedAt);
  const snapshotAt = backups?.last_snapshot_at ?? null;
  const snapshotText = snapshotAt === null ? "" : stamp(snapshotAt);
  const { busy, error, run } = useAction();

  async function backupNow(): Promise<void> {
    await run(async () => {
      await invoke("backup_now");
      await ctx.refresh();
    });
  }

  async function finish(): Promise<void> {
    await run(async () => {
      // The step needs a snapshot and the stamp together: make the snapshot if none exists.
      if (!ctx.facts.hasSnapshot) await invoke("backup_now");
      await invoke("finish_setup");
      await ctx.refresh();
    });
  }

  async function runAgain(): Promise<void> {
    await run(async () => {
      await invoke("reopen_setup");
      await ctx.refresh();
    });
  }

  if (finishedAt !== null) {
    return (
      <div className="win-step">
        <div className="win-card">
          <Line tone="run" detail={<Trans>Finished {finishedText}</Trans>}>
            <Trans>Your plant is set up</Trans>
          </Line>
        </div>
        <div className="win-card">
          <h3 className="win-card__title">
            <Trans>What next</Trans>
          </h3>
          <ul className="win-steps-list">
            <li>
              <Trans>
                Open web app signs you in as the administrator: assets, requests, work orders and
                people live there.
              </Trans>
            </li>
            <li>
              <Trans>
                Plant QR prints the poster for the shop floor; phones connect with it, people sign
                in with an invite.
              </Trans>
            </li>
          </ul>
        </div>
        <div className="win-actions">
          <Button variant="primary" onClick={ctx.openWebApp}>
            <Trans>Open web app (signed in)</Trans>
          </Button>
          <Button variant="secondary" onClick={ctx.showQr}>
            <Trans>Plant QR…</Trans>
          </Button>
          <span className="win-spacer" />
          <Button variant="secondary" size="sm" onClick={() => void runAgain()} disabled={busy}>
            <Trans>Run the setup again</Trans>
          </Button>
        </div>
        <ErrorText text={error} />
      </div>
    );
  }

  return (
    <div className="win-step">
      <div className="win-card">
        <h3 className="win-card__title">
          <Trans>Backup</Trans>
        </h3>
        {snapshotAt !== null ? (
          <Line tone="run" detail={snapshotDir}>
            <Trans>The newest snapshot is from {snapshotText}</Trans>
          </Line>
        ) : (
          <Line tone="warn" detail={snapshotDir}>
            <Trans>No backup yet</Trans>
          </Line>
        )}
        <div className="win-actions">
          <Button variant="secondary" onClick={() => void backupNow()} disabled={busy}>
            <Trans>Backup now</Trans>
          </Button>
        </div>
        <p className="win-muted">
          <Trans>
            Snapshots are complete copies of the database, kept on this PC; the server also takes
            one every night.
          </Trans>
        </p>
      </div>
      <div className="win-card">
        <h3 className="win-card__title">
          <Trans>Automatic copies</Trans>
        </h3>
        <BackupFolder backups={backups} onChanged={ctx.refresh} />
        <p className="win-muted">
          <Trans>
            A copy away from this PC survives a broken disk. Choose a folder on another disk or a
            network share.
          </Trans>
        </p>
      </div>
      <div className="win-card">
        <h3 className="win-card__title">
          <Trans>Checklist</Trans>
        </h3>
        <ul className="win-checklist">
          {SETUP_STEPS.map((step) => (
            <li key={step}>
              <Lamp
                state={ctx.progress.states[step] === "done" ? "run" : "warn"}
                lit={ctx.progress.states[step] === "done"}
              />
              <span>{stepShortTitle(step)}</span>
              {ctx.progress.states[step] === "todo" && step !== "backup" && (
                <Button variant="secondary" size="sm" onClick={() => ctx.go(step)}>
                  <Trans>Go</Trans>
                </Button>
              )}
            </li>
          ))}
        </ul>
        <p className="win-muted">
          <Trans>
            Finish marks the setup as complete; the steps that are still open stay reachable here.
          </Trans>
        </p>
      </div>
      <ErrorText text={error} />
      <Footer
        ctx={ctx}
        step="backup"
        primary={<Trans>Finish</Trans>}
        busy={busy}
        onPrimary={() => void finish()}
      />
    </div>
  );
}

/** The step that belongs to `step`, for the Setup tab. */
export function StepPane({ step, ctx }: { step: SetupStep; ctx: StepContext }) {
  switch (step) {
    case "server":
      return <ServerStep ctx={ctx} />;
    case "certificate":
      return <CertificateStep ctx={ctx} />;
    case "admin":
      return <AdminStep ctx={ctx} />;
    case "plant":
      return <PlantStep ctx={ctx} />;
    case "people":
      return <PeopleStep ctx={ctx} />;
    case "phones":
      return <PhonesStep ctx={ctx} />;
    case "first_task":
      return <FirstTaskStep ctx={ctx} />;
    case "backup":
      return <BackupStep ctx={ctx} />;
  }
}
