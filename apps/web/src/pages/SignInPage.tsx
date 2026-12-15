import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { canScan, parseConnectQr, ScannerError, scanQrText } from "@lkup/mobile";
import { Button, Field, Input, Lamp, Textarea } from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { SecondFactorStep } from "../components/SecondFactorStep.tsx";
import {
  clearPendingAccess,
  type PendingAccess,
  readPendingAccess,
  writePendingAccess,
} from "../lib/access-request.ts";
import { fetchSignInOptions, type SignInOptions } from "../lib/password-reset.ts";
import { getServerBase, isNativeShell } from "../lib/server.ts";
import { SsoCancelled } from "../lib/sso.ts";
import { ssoAppAvailable } from "../lib/sso-native.ts";
import { usePersonNames } from "../lib/work-orders.tsx";
import { SignOutAction } from "../shell/SignOutAction.tsx";
import { useSync } from "../sync/context.tsx";
import { isSyncError, type SignInStep, type SyncError } from "../sync/transport.ts";
import { ForgotPassword } from "./PasswordResetPage.tsx";
import { useSsoErrorText } from "./SsoReturnPage.tsx";

type Mode = "password" | "code";

/** How often a waiting device asks whether its request was decided (contracts §26). */
export const ACCESS_POLL_MS = 5000;
const ACCESS_NAME_MAX = 100;
const ACCESS_NOTE_MAX = 200;

const MODE_KEY = "lkup.signin_mode";

function readMode(): Mode | null {
  try {
    const stored = globalThis.localStorage?.getItem(MODE_KEY);
    return stored === "password" || stored === "code" ? stored : null;
  } catch {
    return null;
  }
}

function writeMode(mode: Mode): void {
  try {
    globalThis.localStorage?.setItem(MODE_KEY, mode);
  } catch {
    // storage blocked: the choice still applies for this page
  }
}

/**
 * `/sign-in` (plan 5.5, 5.8; contracts §2.1, §26 and "Password sign-in"). Three ways in, one
 * session: a login and a password (`POST /api/sign-in`, technician and up), a one-time invite code
 * (`POST /api/pair`), or — with neither — "Ask for access": the name goes to an administrator
 * (`POST /api/pair/request`) and the page waits, polling every 5 s while visible, until the
 * request is approved (signed in), rejected or expired. `?code=XXXX-XXXX` in the address — what
 * the macOS app's "Open web app" produces — pairs this browser by itself, without a keystroke.
 * Contracts §65.1: "Forgot password?" under the password field opens `ForgotPassword`.
 * Contracts §120.12: with single sign-on on, one block above the mode switch — "Sign in with
 * {name}" at the provider's redirect origin, a link to that origin elsewhere, nothing in the
 * native shell without the system sheet (contracts §120.14) or on a station.
 * Contracts §136.2: in the phone app the invite form has "Scan the invite QR" — the text goes to
 * `/connect` as from the Scan tab, which comes back here with the code. Contracts §136.3: a
 * `?code=` opened while this device is signed in asks first (Sign out, or Keep working) instead of
 * going home in silence; after the sign-out the same address uses the code by itself.
 */
export function SignInPage({ accessPollMs = ACCESS_POLL_MS }: { accessPollMs?: number } = {}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const urlCode = params.get("code")?.trim() ?? "";
  const [mode, setMode] = useState<Mode>(() =>
    urlCode ? "code" : (readMode() ?? (isNativeShell() ? "code" : "password")),
  );
  const [code, setCode] = useState(urlCode);
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The last attempt never reached the server (network, address or certificate), not a refusal. */
  const [unreachable, setUnreachable] = useState(false);
  /** Contracts §136.2: the phone's scanner is open for an invite QR. */
  const [scanning, setScanning] = useState(false);
  const serverBase = getServerBase() || t`no server chosen`;
  /** "Ask for access" (contracts §26): the form, then the request this device waits on. */
  const [asking, setAsking] = useState(false);
  const [askName, setAskName] = useState("");
  const [askNote, setAskNote] = useState("");
  const [pending, setPending] = useState<PendingAccess | null>(null);
  /** Contracts §65.1: the "Forgot password?" sheet is open. */
  const [forgot, setForgot] = useState(false);
  /** Contracts §121.5: the password was right and the person needs a second step (a half session). */
  const [factorStep, setFactorStep] = useState<SignInStep | null>(null);
  /** Why the last request ended without a session (declined, expired, gone). */
  const [outcome, setOutcome] = useState<string | null>(null);
  /** Contracts §120.12: what `GET /api/sign-in/options` says about single sign-on (null until read, or unreadable). */
  const [options, setOptions] = useState<SignInOptions | null>(null);
  /** The start of a flow is on its way (the tab is about to leave for the provider). */
  const [ssoStarting, setSsoStarting] = useState(false);
  const [ssoError, setSsoError] = useState<string | null>(null);
  // Contracts §120.14: the iPhone app's system sheet is there (the plugin says so); false until asked.
  const [appSheet, setAppSheet] = useState(false);
  const ssoErrorText = useSsoErrorText();
  /** The provider's name and whether its button is on this page, for `describe` (kept out of its dependencies). */
  const ssoHint = useRef<{ name: string; visible: boolean }>({ name: "", visible: false });
  /** Set by "Send request": the first poll of a fresh request waits one period. */
  const justAsked = useRef(false);
  const ids = {
    code: useId(),
    login: useId(),
    password: useId(),
    askName: useId(),
    askNote: useId(),
  };
  const autoTried = useRef<string | null>(null);
  // Contracts §136.3: an invite in the address met a session this device already had (`ready` and
  // `signedIn` flip together when a stored session is restored); the code is not tried until the
  // person signs out — a sign-in this page made itself has `autoTried` set.
  const inviteWhileSignedIn =
    sync.ready && sync.signedIn && urlCode !== "" && autoTried.current !== urlCode;
  const names = usePersonNames();
  const signedInName = sync.personId ? (names.get(sync.personId) ?? null) : null;

  useEffect(() => {
    if (!sync.signedIn || inviteWhileSignedIn) return;
    // Signed in any way: a request still waiting is moot (it expires on the server by itself).
    clearPendingAccess();
    navigate("/", { replace: true });
  }, [sync.signedIn, inviteWhileSignedIn, navigate]);

  // A reload keeps waiting: the request this node made is in localStorage.
  const nodeId = sync.node?.node_id ?? null;
  useEffect(() => {
    if (nodeId === null || sync.signedIn) return;
    const stored = readPendingAccess(nodeId);
    if (stored) setPending(stored);
  }, [nodeId, sync.signedIn]);

  const describe = useCallback(
    (e: unknown): string => {
      if (!isSyncError(e))
        return t`Could not reach the server. Check the connection and try again.`;
      switch (e.code) {
        case "invite_invalid":
          return t`This invite code is not valid. Check it with your administrator.`;
        case "invite_used":
          return t`This invite code was already used. Ask for a new one.`;
        case "invite_expired":
          return t`This invite code has expired. Ask for a new one.`;
        case "bad_credentials":
          return t`Wrong login or password.`;
        case "too_many_attempts":
          return t`Too many attempts. Wait ${retryMinutes(e)} minutes and try again.`;
        case "node_revoked":
          return t`This device's access was revoked. Sign in again; if that is refused too, ask your administrator.`;
        case "node_forgotten":
          return t`This device was removed by an administrator. Reload the page and sign in again.`;
        case "node_proof_invalid":
          // Contracts §128.3: the proof of the device's key was refused (most often a clock off by more than ten minutes).
          return t`This device could not prove its identity to the server. Check that its clock is right and try again; if it keeps failing, ask your administrator.`;
        case "node_known":
          return t`This device is already registered with this server. Sign in with your password or an invite code.`;
        case "request_not_found":
          return t`This request is no longer on the server. Ask again.`;
        case "sso_off":
          return t`Single sign-on is turned off.`;
        case "busy":
          return t`The server is busy. Try again in a minute.`;
        case "sso_required":
          // Contracts §120.12; where the button is not offered (the native shell) it would point nowhere.
          if (ssoHint.current.visible) {
            const name = ssoHint.current.name;
            return t`Your organization signs in with ${name}. Use “Sign in with ${name}”.`;
          }
          return t`Sign-in failed (${e.code}).`;
        default:
          return t`Sign-in failed (${e.code}).`;
      }
    },
    [t],
  );

  const run = useCallback(
    async (action: () => Promise<void>): Promise<void> => {
      setBusy(true);
      setError(null);
      setUnreachable(false);
      try {
        await action();
        // The effect above navigates once `signedIn` flips.
      } catch (e) {
        setError(describe(e));
        setUnreachable(!isSyncError(e));
      } finally {
        setBusy(false);
      }
    },
    [describe],
  );

  // The code from the address is used once, as soon as the local database is open; a failure
  // leaves it in the field with the reason, so the person can see what the link carried.
  useEffect(() => {
    if (!urlCode || !sync.ready || sync.signedIn || autoTried.current === urlCode) return;
    autoTried.current = urlCode;
    // The link comes from the macOS app's "Open web app"; the first-run setup lives in that app.
    void run(() => sync.signIn(urlCode)).finally(() => {
      setParams(
        (prev) => {
          prev.delete("code");
          return prev;
        },
        { replace: true },
      );
    });
  }, [urlCode, sync.ready, sync.signedIn, sync.signIn, setParams, run]);

  // Contracts §120.12: read once; a server without single sign-on, or one that does not answer,
  // leaves the page exactly as it was.
  useEffect(() => {
    let cancelled = false;
    fetchSignInOptions().then(
      (read) => {
        if (!cancelled) setOptions(read);
      },
      () => {
        // No options: no single sign-on block.
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!isNativeShell()) return;
    let cancelled = false;
    ssoAppAvailable().then((ok) => {
      if (!cancelled) setAppSheet(ok);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // A page restored from the back-forward cache after the provider is not "starting" any more.
  useEffect(() => {
    const onShow = (event: PageTransitionEvent): void => {
      if (event.persisted) setSsoStarting(false);
    };
    globalThis.addEventListener?.("pageshow", onShow);
    return () => globalThis.removeEventListener?.("pageshow", onShow);
  }, []);

  const sso = options?.sso ?? null;
  // Contracts §120.1 (c), §120.12, §120.14: not on a station; in the native shell only where the app
  // has the system sheet and the administrator allowed it (`app`). The redirect origin does not matter
  // there: the provider returns to the sheet.
  const native = isNativeShell();
  const ssoOffered = sso !== null && !sync.stationDevice && (!native || (appSheet && sso.app));
  const atRedirectOrigin =
    ssoOffered && (native || sso.redirect_origin === globalThis.location?.origin);
  const elsewhere = ssoOffered && !atRedirectOrigin ? ssoElsewhere(sso.redirect_origin) : null;
  const ssoRequired = options?.sso_required === true;
  // The names the messages of the block use (`{name}`, `{origin}`).
  const name = sso?.name ?? "";
  const origin = elsewhere?.origin ?? "";
  ssoHint.current = { name, visible: atRedirectOrigin || elsewhere !== null };

  function onSso(): void {
    if (busy || ssoStarting || !sso) return;
    setSsoStarting(true);
    setSsoError(null);
    // The tab leaves for the provider on success; it stays "starting" until it does.
    sync
      .startSso("sign_in", "/", { name })
      .then(() => {
        // The web flow leaves the tab; the app's ends here, signed in.
        if (native) setSsoStarting(false);
      })
      .catch((e: unknown) => {
        // A closed system sheet is not an error: back to the page, quietly.
        if (!(e instanceof SsoCancelled)) {
          setSsoError(isSyncError(e) ? ssoErrorText(e.code, name, false) : describe(e));
        }
        setSsoStarting(false);
      });
  }

  function choose(next: Mode): void {
    setMode(next);
    setError(null);
    writeMode(next);
  }

  /** Forgets the request on this device: back to the sign-in forms. */
  const endWaiting = useCallback((message: string | null) => {
    clearPendingAccess();
    setPending(null);
    setAsking(false);
    setOutcome(message);
  }, []);

  /**
   * Cancel (contracts §32): the request is withdrawn on the server, best effort, and forgotten
   * here at once. Offline, or when it was decided meanwhile, the server's copy expires by itself.
   */
  function cancelWaiting(): void {
    if (pending) {
      sync.cancelAccess(pending).catch(() => {
        // best effort: see above
      });
    }
    endWaiting(null);
  }

  // Contracts §26: poll every `accessPollMs` while the page is visible, at once when it becomes
  // visible again and right after a reload; one poll at a time.
  const pollAccess = sync.pollAccess;
  useEffect(() => {
    if (!pending || !sync.ready || sync.signedIn) return;
    let stopped = false;
    let inFlight = false;
    const hidden = () => globalThis.document?.visibilityState === "hidden";
    const tick = async (): Promise<void> => {
      if (stopped || inFlight || hidden()) return;
      inFlight = true;
      try {
        const status = await pollAccess(pending);
        if (stopped) return;
        switch (status) {
          case "approved":
            // Signed in: the effect above clears the request and goes home.
            break;
          case "rejected":
            endWaiting(t`An administrator declined this request. Ask them for an invite code.`);
            break;
          case "expired":
            endWaiting(t`Nobody approved the request in time. Ask again, or use an invite code.`);
            break;
          case "claimed":
            endWaiting(
              t`This request was already used to sign in. Sign in with your password or an invite code.`,
            );
            break;
          default:
            break;
        }
      } catch (e) {
        // Offline or a server hiccup: keep waiting. A refusal of the request itself ends it.
        if (!stopped && isSyncError(e) && e.status !== 429 && e.status < 500) {
          endWaiting(describe(e));
        }
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(() => void tick(), accessPollMs);
    const onVisibility = (): void => {
      if (!hidden()) void tick();
    };
    globalThis.document?.addEventListener("visibilitychange", onVisibility);
    // Right away when the page opens on a stored request; a fresh one waits one period.
    if (justAsked.current) justAsked.current = false;
    else void tick();
    return () => {
      stopped = true;
      clearInterval(timer);
      globalThis.document?.removeEventListener("visibilitychange", onVisibility);
    };
  }, [pending, sync.ready, sync.signedIn, pollAccess, accessPollMs, endWaiting, describe, t]);

  function onSubmitAsk(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const name = askName.trim();
    const node = sync.node;
    if (busy || name === "" || !node) return;
    setBusy(true);
    setError(null);
    setOutcome(null);
    sync
      .requestAccess(name, askNote)
      .then((ticket) => {
        const next: PendingAccess = { ...ticket, node_id: node.node_id, name };
        writePendingAccess(next);
        justAsked.current = true;
        setPending(next);
      })
      .catch((e: unknown) => setError(describe(e)))
      .finally(() => setBusy(false));
  }

  function onSubmitCode(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (busy || code.trim() === "") return;
    void run(() => sync.signIn(code));
  }

  /**
   * Contracts §136.2: the phone's scanner reads an invite or plant QR; the text takes the road of
   * every scanned QR — Connect checks the address and, with an invite, comes back here with it.
   */
  async function scanInvite(): Promise<void> {
    if (busy || scanning) return;
    setScanning(true);
    setError(null);
    try {
      const text = await scanQrText();
      if (text === null) return;
      const qr = parseConnectQr(text);
      if (!qr) {
        setError(t`That code is not a LineKeeper Up invite or plant QR.`);
        return;
      }
      navigate("/connect", { state: { connectQr: qr } });
    } catch (e) {
      if (e instanceof ScannerError) {
        switch (e.reason) {
          case "permission":
            setError(t`Allow the camera in the phone settings to scan the QR.`);
            return;
          case "module_installing":
            setError(t`The scanner module is being installed. Try again in a moment.`);
            return;
          default:
            setError(t`Scanning is not available on this device.`);
            return;
        }
      }
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setScanning(false);
    }
  }

  function onSubmitPassword(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (busy || login.trim() === "" || password === "") return;
    void run(async () => {
      const step = await sync.signInWithPassword(login, password);
      if (step) {
        // The password is no longer needed here; the second step has its own half session.
        setPassword("");
        setFactorStep(step);
      }
    });
  }

  const autoSigningIn = urlCode !== "" && busy;

  const expiresText = pending
    ? new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium", timeStyle: "short" }).format(
        pending.expires_at,
      )
    : "";

  return (
    <div className="signin">
      <header className="signin__head" hidden={factorStep !== null}>
        <h1 className="ui-headline">
          {pending ? (
            <Trans>Waiting for approval…</Trans>
          ) : asking ? (
            <Trans>Ask for access</Trans>
          ) : forgot ? (
            <Trans>Forgot password?</Trans>
          ) : (
            <Trans>Sign in</Trans>
          )}
        </h1>
        <p className="signin__lead">
          {inviteWhileSignedIn ? (
            <Trans>You opened an invite on a device that is already signed in.</Trans>
          ) : pending ? (
            <Trans>An administrator has to approve this device before you can sign in.</Trans>
          ) : asking ? (
            <Trans>
              Tell the administrator who you are. They approve this device under Settings → Devices.
            </Trans>
          ) : forgot ? (
            <Trans>Set a new password through a link sent to your email.</Trans>
          ) : mode === "password" ? (
            <Trans>Enter your email or name and your password.</Trans>
          ) : (
            <Trans>Enter the invite code you received from your administrator.</Trans>
          )}
        </p>
      </header>
      {sync.forgottenNotice ? (
        <p className="signin__notice" role="status" data-testid="forgotten-notice">
          {sync.forgottenNotice === "revoked" ? (
            <Trans>
              An administrator revoked this device's access, so it has started over. Sign in again.
            </Trans>
          ) : sync.forgottenNotice === "node_changed" ? (
            <Trans>
              This device's identity changed (its local storage was reset), so the server does not
              know it. Sign in again; changes waiting on this device are kept.
            </Trans>
          ) : sync.forgottenNotice === "server_forgotten" ? (
            <Trans>
              This device forgot the server it was signed in to, so it signed out. Sign in to the
              server you trust now; changes waiting on this device are kept.
            </Trans>
          ) : sync.forgottenNotice === "person_removed" ? (
            <>
              <Trans>
                An administrator removed you from this plant. This device signed you out and cleared
                its copy of the plant's data.
              </Trans>
              {sync.discardedCount > 0 ? (
                <>
                  {" "}
                  <Plural
                    value={sync.discardedCount}
                    one="# change made here had not reached the server and was discarded."
                    other="# changes made here had not reached the server and were discarded."
                  />
                </>
              ) : null}
            </>
          ) : (
            <Trans>This device was removed by an administrator. Its local data was erased.</Trans>
          )}
        </p>
      ) : null}
      {outcome ? (
        <p
          className="signin__notice signin__notice--stop"
          role="alert"
          data-testid="access-outcome"
        >
          {outcome}
        </p>
      ) : null}
      {inviteWhileSignedIn ? (
        <section className="signin__form" data-testid="signin-already">
          <p>
            {signedInName ? (
              <Trans>
                This device is already signed in as <strong>{signedInName}</strong>.
              </Trans>
            ) : (
              <Trans>This device is already signed in.</Trans>
            )}
          </p>
          <p className="signin__note">
            <Trans>
              The invite signs in someone else on this device. Sign out first and the invite is used
              by itself, or keep working as you are.
            </Trans>
          </p>
          <div className="signin__already-actions">
            <SignOutAction as="button" after={`${location.pathname}${location.search}`} />
            <Button onClick={() => navigate("/", { replace: true })} data-testid="signin-keep">
              <Trans>Keep working</Trans>
            </Button>
          </div>
        </section>
      ) : factorStep ? (
        <SecondFactorStep
          step={factorStep}
          describe={describe}
          onBack={() => {
            setFactorStep(null);
            setError(null);
          }}
          onExpired={(message) => {
            setFactorStep(null);
            setError(message);
          }}
        />
      ) : pending ? (
        <section className="signin__form signin__wait" data-testid="access-waiting">
          <p className="signin__wait-state" role="status">
            <Lamp state="warn" blink />
            <span>
              <Trans>Waiting for approval…</Trans>
            </span>
          </p>
          <p>
            <Trans>
              Your request was sent as <strong>{pending.name}</strong>. This page signs you in as
              soon as an administrator approves it.
            </Trans>
          </p>
          <p className="signin__note">
            <Trans>
              You can close this page and come back later: the request waits until {expiresText}.
            </Trans>
          </p>
          <Button onClick={cancelWaiting}>
            <Trans>Cancel</Trans>
          </Button>
        </section>
      ) : asking ? (
        <form className="signin__form" onSubmit={onSubmitAsk} noValidate data-testid="access-ask">
          <Field
            label={t`Your name`}
            htmlFor={ids.askName}
            hint={t`The name the administrator knows you by.`}
          >
            <Input
              id={ids.askName}
              name="name"
              value={askName}
              maxLength={ACCESS_NAME_MAX}
              onChange={(e) => setAskName(e.target.value)}
              autoComplete="name"
              invalid={error !== null}
              disabled={busy || !sync.ready}
            />
          </Field>
          <Field
            label={t`Note for the administrator`}
            htmlFor={ids.askNote}
            optional={t`optional`}
            error={error}
          >
            <Textarea
              id={ids.askNote}
              name="note"
              rows={2}
              value={askNote}
              maxLength={ACCESS_NOTE_MAX}
              onChange={(e) => setAskNote(e.target.value)}
              placeholder={t`Shift, team or why you need access`}
              disabled={busy || !sync.ready}
            />
          </Field>
          <Button
            type="submit"
            variant="primary"
            block
            disabled={busy || !sync.ready || askName.trim() === ""}
          >
            {busy ? <Trans>Sending…</Trans> : <Trans>Send request</Trans>}
          </Button>
          <button
            type="button"
            className="signin__link"
            onClick={() => {
              setAsking(false);
              setError(null);
            }}
            disabled={busy}
          >
            <Trans>Back to sign-in</Trans>
          </button>
        </form>
      ) : forgot ? (
        <ForgotPassword initialEmail={login} onBack={() => setForgot(false)} />
      ) : (
        <>
          {atRedirectOrigin && sso ? (
            <div className="signin__sso" data-testid="signin-sso-block">
              <Button
                variant={ssoRequired ? "primary" : "secondary"}
                block
                onClick={onSso}
                disabled={busy || ssoStarting || !sync.ready}
                data-testid="signin-sso"
              >
                {ssoStarting ? <Trans>Signing in…</Trans> : <Trans>Sign in with {name}</Trans>}
              </Button>
              {ssoError ? (
                <p className="signin__note signin__note--stop" role="alert">
                  {ssoError}
                </p>
              ) : null}
            </div>
          ) : elsewhere && sso ? (
            <div className="signin__sso" data-testid="signin-sso-block">
              <a className="signin__link" href={elsewhere.href} data-testid="signin-sso-elsewhere">
                <Trans>
                  Sign in with {name} at {origin}
                </Trans>
              </a>
            </div>
          ) : null}
          {atRedirectOrigin || elsewhere ? (
            <p className="signin__or" data-testid="signin-sso-or">
              <Trans>or</Trans>
            </p>
          ) : null}
          <fieldset className="signin__modes">
            <legend className="ui-visually-hidden">{t`Sign-in method`}</legend>
            <button
              type="button"
              className="signin__mode"
              aria-pressed={mode === "password"}
              onClick={() => choose("password")}
              disabled={busy}
            >
              <Trans>Password</Trans>
            </button>
            <button
              type="button"
              className="signin__mode"
              aria-pressed={mode === "code"}
              onClick={() => choose("code")}
              disabled={busy}
            >
              <Trans>Invite code</Trans>
            </button>
          </fieldset>
          {mode === "password" ? (
            <form className="signin__form" onSubmit={onSubmitPassword} noValidate>
              {ssoRequired ? (
                <p className="signin__note" data-testid="signin-sso-required">
                  <Trans>Only administrators sign in with a password here.</Trans>
                </p>
              ) : null}
              <Field label={t`Email or name`} htmlFor={ids.login}>
                <Input
                  id={ids.login}
                  name="login"
                  value={login}
                  onChange={(e) => setLogin(e.target.value)}
                  autoCapitalize="off"
                  autoCorrect="off"
                  autoComplete="username"
                  spellCheck={false}
                  invalid={error !== null}
                  disabled={busy || !sync.ready}
                />
              </Field>
              <Field label={t`Password`} htmlFor={ids.password} error={error}>
                <Input
                  id={ids.password}
                  name="password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                  invalid={error !== null}
                  disabled={busy || !sync.ready}
                />
              </Field>
              <button
                type="button"
                className="signin__link"
                onClick={() => {
                  setForgot(true);
                  setError(null);
                }}
                disabled={busy}
              >
                <Trans>Forgot password?</Trans>
              </button>
              <Button
                type="submit"
                variant="primary"
                block
                disabled={busy || !sync.ready || login.trim() === "" || password === ""}
              >
                {busy ? <Trans>Signing in…</Trans> : <Trans>Sign in</Trans>}
              </Button>
              <p className="signin__note">
                <Trans>
                  No password yet? Ask your administrator for an invite code, or set one under
                  Settings once you are in.
                </Trans>
              </p>
            </form>
          ) : (
            <form className="signin__form" onSubmit={onSubmitCode} noValidate>
              <Field label={t`Invite code`} htmlFor={ids.code} error={error}>
                <Input
                  id={ids.code}
                  name="code"
                  className="ui-mono"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  autoCapitalize="characters"
                  autoCorrect="off"
                  autoComplete="one-time-code"
                  spellCheck={false}
                  invalid={error !== null}
                  disabled={busy || !sync.ready}
                />
              </Field>
              <Button
                type="submit"
                variant="primary"
                block
                disabled={busy || !sync.ready || code.trim() === ""}
              >
                {autoSigningIn ? (
                  <Trans>Signing in with the link…</Trans>
                ) : busy ? (
                  <Trans>Signing in…</Trans>
                ) : (
                  <Trans>Sign in</Trans>
                )}
              </Button>
              {canScan() ? (
                <Button
                  type="button"
                  variant="secondary"
                  block
                  onClick={() => void scanInvite()}
                  disabled={busy || scanning || !sync.ready}
                  data-testid="signin-scan"
                >
                  {scanning ? <Trans>Scanning…</Trans> : <Trans>Scan the invite QR</Trans>}
                </Button>
              ) : null}
            </form>
          )}
          <p className="signin__note signin__ask">
            <Trans>No invite?</Trans>{" "}
            <button
              type="button"
              className="signin__link"
              onClick={() => {
                setAsking(true);
                setError(null);
                setOutcome(null);
              }}
              disabled={busy}
            >
              <Trans>Ask for access</Trans>
            </button>
          </p>
          {/* Contracts §90: a tablet an administrator made a station signs people in by PIN. */}
          <p className="signin__note">
            <Link to="/station" data-testid="signin-station">
              <Trans>This device is a station</Trans>
            </Link>
          </p>
        </>
      )}
      {sync.error ? (
        <p className="signin__note signin__note--stop" role="alert">
          <Trans>The local database could not be opened: {sync.error}</Trans>
        </p>
      ) : sync.storage && !sync.storage.persistent ? (
        <p className="signin__note" data-testid="storage-warning">
          <Trans>
            This browser cannot keep data between visits, so your work stays only while this tab is
            open. Use Chrome, Edge, Firefox or Safari outside private mode to work offline.
          </Trans>
        </p>
      ) : null}
      {isNativeShell() && unreachable ? (
        <p className="signin__note signin__note--stop" data-testid="signin-unreachable">
          <Trans>
            This phone tried <code className="ui-mono">{serverBase}</code>. Check that it is on the
            plant Wi-Fi, or scan the QR the server shows again: it sets the address and signs in.
          </Trans>{" "}
          <Link to="/connect">
            <Trans>Scan the QR again</Trans>
          </Link>
        </p>
      ) : isNativeShell() ? (
        <p className="signin__note">
          <Link to="/connect">
            <Trans>Choose or change the server</Trans>
          </Link>
        </p>
      ) : null}
    </div>
  );
}

/**
 * Where the link to the provider's own sign-in origin goes (contracts §120.12): `<origin>/sign-in`,
 * only for an https origin — the server's word is not enough to put any other scheme in a link.
 */
function ssoElsewhere(redirectOrigin: string): { origin: string; href: string } | null {
  try {
    const url = new URL(redirectOrigin);
    return url.protocol === "https:" ? { origin: url.origin, href: `${url.origin}/sign-in` } : null;
  } catch {
    return null;
  }
}

/** Minutes to wait from a `429 too_many_attempts` body, at least one. */
function retryMinutes(e: SyncError): number {
  const s = Number(e.body?.retry_after_s);
  return Number.isFinite(s) && s > 0 ? Math.max(1, Math.ceil(s / 60)) : 5;
}
