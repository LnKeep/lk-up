// The second step of a password sign-in (contracts §121.5, §121.12): the page shows it instead of the
// sign-in form once `POST /api/sign-in` answered `{ step, factor_token }`. Four phases:
//
//   code      — «Enter the 6-digit code from your authenticator app.» (Verify; or Use a passkey)
//   recovery  — a recovery code: Sign in, or Sign in and set up a new phone (the lost-phone path)
//   setup     — a first set-up (the organization requires it) or a new phone: QR, key, first code
//   codes     — the ten recovery codes; Continue applies the session
//
// «Use a passkey» (contracts §121.10, §121.12) is offered in the first two phases only where it can work:
// see `passkeyUsable`. The factor token lives in this component's state only. A session the server hands out is applied
// by `finishSignIn` — for the set-up only after the person said the codes are saved.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, Input } from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { useOnline } from "../lib/doc-open.ts";
import { attemptsLeft } from "../lib/second-factor.ts";
import { isNativeShell } from "../lib/server.ts";
import { getPasskeyAssertion, isPasskeyError, passkeysSupported } from "../lib/webauthn.ts";
import { useSync } from "../sync/context.tsx";
import {
  type EnrollResult,
  type EnrollSetup,
  type FactorRequest,
  isSignInStep,
  isSyncError,
  type PairResult,
  type SignInStep,
  type SyncError,
} from "../sync/transport.ts";
import { AuthenticatorSetup, ClockWarning, RecoveryCodes } from "./SecondFactorParts.tsx";

type Phase = "code" | "recovery" | "setup" | "codes";

/** The lost-phone request: a recovery code, and instead of a session a set-up of a new phone. */
function replaceRequest(factorToken: string, recoveryCode: string): FactorRequest {
  return {
    factor_token: factorToken,
    recovery_code: recoveryCode,
    // biome-ignore lint/suspicious/noThenProperty: the wire field of the lost-phone path (contracts §121.5)
    then: "replace",
  };
}

/**
 * Whether «Use a passkey» shows (contracts §121.12): the person has a passkey that works now
 * (`passkey` among the methods), one of them is stored under the host this page is open at, the
 * browser can use one, and this is not the iPhone app (its page is `capacitor://localhost`, where
 * no passkey of a plant can work, §121.1).
 */
export function passkeyUsable(step: SignInStep, host: string): boolean {
  return (
    step.step === "second_factor" &&
    step.methods.includes("passkey") &&
    step.passkey_rp_ids.includes(host) &&
    !isNativeShell() &&
    passkeysSupported("sign_in")
  );
}

export interface SecondFactorStepProps {
  step: SignInStep;
  /** Back to the password form. */
  onBack: () => void;
  /** The half session is over (it took too long, or was replaced): the password form again, with this note. */
  onExpired: (message: string) => void;
  /** Wording for the generic failures of the sign-in (revoked device, no network, …). */
  describe: (e: unknown) => string;
}

export function SecondFactorStep({ step, onBack, onExpired, describe }: SecondFactorStepProps) {
  const { t } = useLingui();
  const sync = useSync();
  const online = useOnline();
  const ids = { code: useId(), recovery: useId() };
  const [phase, setPhase] = useState<Phase>(() =>
    step.step === "enroll" ? "setup" : step.methods.includes("totp") ? "code" : "recovery",
  );
  const [code, setCode] = useState("");
  const [recovery, setRecovery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The person came by a recovery code to set up a new phone: the set-up says so. */
  const [replaced, setReplaced] = useState(false);
  const [setup, setSetup] = useState<EnrollSetup | null>(null);
  const [done, setDone] = useState<EnrollResult | null>(null);
  /** Said above the set-up when its secret was replaced (it was older than ten minutes). */
  const [notice, setNotice] = useState<string | null>(null);
  const token = step.factor_token;
  const asked = useRef(false);
  const passkeyHere = passkeyUsable(step, window.location.hostname);

  /** The factor-specific failures in words; anything else is the page's own wording. */
  const factorError = useCallback(
    (e: unknown): string | null => {
      if (!isSyncError(e)) return null;
      const left = attemptsLeft(e.body);
      switch (e.code) {
        case "wrong_code":
          return left === null
            ? t`That code is not right, or it was just used. Wait for the next code.`
            : t`That code is not right, or it was just used. Wait for the next code. (${left} tries left)`;
        case "wrong_recovery_code":
          return left === null
            ? t`That recovery code is not right, or it was already used.`
            : t`That recovery code is not right, or it was already used. (${left} tries left)`;
        case "passkey_failed":
          return left === null
            ? t`That passkey was not accepted.`
            : t`That passkey was not accepted. (${left} tries left)`;
        case "no_passkey_here":
          return t`None of your passkeys works at this address. Use a code instead.`;
        case "factor_locked":
          return passkeyHere
            ? t`Codes from the app are blocked after too many wrong tries. Use a recovery code or a passkey, or ask an administrator.`
            : t`Codes from the app are blocked after too many wrong tries. Use a recovery code, or ask an administrator.`;
        case "factor_unreadable":
          return passkeyHere
            ? t`Your authenticator has to be set up again. Use a recovery code or a passkey, or ask an administrator.`
            : t`Your authenticator has to be set up again. Use a recovery code, or ask an administrator.`;
        case "too_many_attempts":
          return t`Too many attempts. Wait ${retryMinutes(e)} minutes and try again.`;
        default:
          return null;
      }
    },
    [t, passkeyHere],
  );

  /** The browser's own failures of a passkey prompt in words (a closed prompt is not one). */
  const passkeyError = useCallback(
    (e: unknown): string | null => {
      if (!isPasskeyError(e)) return null;
      switch (e.code) {
        case "security":
          return t`This browser does not trust this address, so it cannot use a passkey here. Use a code instead.`;
        case "unsupported":
          return t`This browser cannot use a passkey. Use a code instead.`;
        default:
          return t`The passkey did not work. Try again, or use a code.`;
      }
    },
    [t],
  );

  /** A failed call: the half session is over, or the words for it, or the page's own wording. */
  const fail = useCallback(
    (e: unknown): void => {
      if (isSyncError(e) && (e.code === "factor_expired" || e.code === "enroll_not_allowed")) {
        onExpired(
          e.code === "factor_expired"
            ? t`The sign-in took too long. Enter your password again.`
            : t`Two-step sign-in was set up meanwhile. Enter your password again.`,
        );
        return;
      }
      if (isSyncError(e, "setup_expired")) {
        // A set-up older than ten minutes: a new secret on the same half session.
        setSetup(null);
        setCode("");
        asked.current = false;
        setNotice(t`The set-up took too long. Scan the new code and try again.`);
        return;
      }
      if (isSyncError(e, "factor_locked") || isSyncError(e, "factor_unreadable")) {
        setPhase("recovery");
      }
      setError(factorError(e) ?? passkeyError(e) ?? describe(e));
    },
    [factorError, passkeyError, describe, onExpired, t],
  );

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }

  /** What a factor answer is: the session (applied now) or the set-up step of the lost-phone path. */
  async function takeAnswer(res: PairResult | SignInStep): Promise<void> {
    if (isSignInStep(res)) {
      setReplaced(true);
      setPhase("setup");
      return;
    }
    await sync.finishSignIn(res);
  }

  function onVerify(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (busy || code.trim() === "") return;
    void run(async () => takeAnswer(await sync.signInFactor({ factor_token: token, code })));
  }

  /**
   * Options for this half session at this host → the browser's prompt → the factor route with the
   * answer. A prompt the person closes returns to the step quietly.
   */
  function signInWithPasskey(): void {
    if (busy) return;
    void run(async () => {
      const options = await sync.signInPasskeyOptions(token, window.location.hostname);
      const result = await getPasskeyAssertion(options);
      if (result.status === "cancelled") return;
      await takeAnswer(await sync.signInFactor({ factor_token: token, passkey: result.value }));
    });
  }

  const passkeyButton = passkeyHere ? (
    <Button
      block
      data-testid="sf-use-passkey"
      disabled={busy || !online}
      onClick={signInWithPasskey}
    >
      <Trans>Use a passkey</Trans>
    </Button>
  ) : null;

  function signInWithRecovery(replace: boolean): void {
    if (busy || recovery.trim() === "") return;
    void run(async () =>
      takeAnswer(
        await sync.signInFactor(
          replace
            ? replaceRequest(token, recovery)
            : { factor_token: token, recovery_code: recovery },
        ),
      ),
    );
  }

  // The set-up asks for its secret once, when it opens (a new phone: after the recovery code).
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked once per opening of the set-up
  useEffect(() => {
    if (phase !== "setup" || setup !== null || asked.current) return;
    asked.current = true;
    void run(async () => setSetup(await sync.signInEnroll(token)));
  }, [phase, setup]);

  function onConfirm(): void {
    void run(async () => {
      const res = await sync.signInEnrollConfirm(token, code);
      setDone(res);
      setPhase("codes");
    });
  }

  async function onContinue(): Promise<void> {
    if (!done) return;
    const { recovery_codes: _codes, clock_offset_s: _offset, ...session } = done;
    await run(() => sync.finishSignIn(session));
  }

  const title =
    phase === "setup" || phase === "codes" ? (
      <Trans>Set up two-step sign-in</Trans>
    ) : (
      <Trans>Two-step sign-in</Trans>
    );

  return (
    <section data-testid="sf-step" data-phase={phase}>
      <header className="signin__head">
        <h1 className="ui-headline">{title}</h1>
        <p className="signin__lead">
          {phase === "code" ? (
            <Trans>Enter the 6-digit code from your authenticator app.</Trans>
          ) : phase === "recovery" ? (
            <Trans>Enter one of your recovery codes. Each works once.</Trans>
          ) : phase === "setup" ? (
            replaced ? (
              <Trans>Set up the authenticator app on your new phone.</Trans>
            ) : (
              <Trans>Your organization requires a second step for your role.</Trans>
            )
          ) : (
            <Trans>Two-step sign-in is on. Save your recovery codes before you continue.</Trans>
          )}
        </p>
      </header>
      {!online ? (
        <p className="signin__note signin__note--stop" role="status">
          <Trans>Two-step sign-in needs the server.</Trans>
        </p>
      ) : null}

      {phase === "recovery" && step.step === "second_factor" && !step.methods.includes("totp") ? (
        <p
          className="signin__note signin__note--stop"
          role="status"
          data-testid={step.totp_state === "unreadable" ? "sf-unreadable" : "sf-blocked"}
        >
          {step.totp_state === "unreadable" ? (
            passkeyHere ? (
              <Trans>
                Your authenticator has to be set up again. Use a recovery code or a passkey, or ask
                an administrator.
              </Trans>
            ) : (
              <Trans>
                Your authenticator has to be set up again. Use a recovery code, or ask an
                administrator.
              </Trans>
            )
          ) : passkeyHere ? (
            <Trans>
              Codes from the app are blocked after too many wrong tries. Use a recovery code or a
              passkey, or ask an administrator.
            </Trans>
          ) : (
            <Trans>
              Codes from the app are blocked after too many wrong tries. Use a recovery code, or ask
              an administrator.
            </Trans>
          )}
        </p>
      ) : null}

      {phase === "code" ? (
        <form className="signin__form" onSubmit={onVerify} noValidate>
          <Field label={t`Code`} htmlFor={ids.code} error={error}>
            <Input
              id={ids.code}
              name="code"
              className="ui-mono"
              data-testid="sf-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              invalid={error !== null}
              disabled={busy}
            />
          </Field>
          <Button
            type="submit"
            variant="primary"
            block
            data-testid="sf-verify"
            disabled={busy || !online || code.trim() === ""}
          >
            {busy ? <Trans>Checking…</Trans> : <Trans>Verify</Trans>}
          </Button>
          {passkeyButton}
          {step.methods.includes("recovery_code") ? (
            <button
              type="button"
              className="signin__link"
              data-testid="sf-use-recovery"
              onClick={() => {
                setPhase("recovery");
                setError(null);
              }}
              disabled={busy}
            >
              <Trans>Use a recovery code</Trans>
            </button>
          ) : null}
        </form>
      ) : null}

      {phase === "recovery" ? (
        <div className="signin__form" data-testid="sf-recovery">
          <Field label={t`Recovery code`} htmlFor={ids.recovery} error={error}>
            <Input
              id={ids.recovery}
              name="recovery_code"
              className="ui-mono"
              data-testid="sf-recovery-code"
              autoCapitalize="characters"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              placeholder="XXXX-XXXX-XXXX"
              value={recovery}
              onChange={(e) => setRecovery(e.target.value)}
              invalid={error !== null}
              disabled={busy}
            />
          </Field>
          <Button
            variant="primary"
            block
            data-testid="sf-recovery-sign-in"
            disabled={busy || !online || recovery.trim() === ""}
            onClick={() => signInWithRecovery(false)}
          >
            <Trans>Sign in</Trans>
          </Button>
          <Button
            block
            data-testid="sf-recovery-replace"
            disabled={busy || !online || recovery.trim() === ""}
            onClick={() => signInWithRecovery(true)}
          >
            <Trans>Sign in and set up a new phone</Trans>
          </Button>
          {passkeyButton}
          {step.methods.includes("totp") ? (
            <button
              type="button"
              className="signin__link"
              onClick={() => {
                setPhase("code");
                setError(null);
              }}
              disabled={busy}
            >
              <Trans>Use a code from the app</Trans>
            </button>
          ) : null}
        </div>
      ) : null}

      {phase === "setup" && notice ? (
        <p className="signin__note" role="status" data-testid="sf-notice">
          {notice}
        </p>
      ) : null}
      {phase === "setup" ? (
        setup ? (
          <AuthenticatorSetup
            secret={setup.secret}
            otpauthUri={setup.otpauth_uri}
            code={code}
            onCode={setCode}
            onConfirm={onConfirm}
            busy={busy || !online}
            error={error}
          />
        ) : error ? (
          <p className="ui-field__error" role="alert">
            {error}
          </p>
        ) : (
          <p className="ui-muted" role="status">
            <Trans>Preparing the set-up…</Trans>
          </p>
        )
      ) : null}

      {phase === "codes" && done ? (
        <>
          <ClockWarning offsetS={done.clock_offset_s} />
          <RecoveryCodes
            codes={done.recovery_codes}
            continueLabel={t`Continue`}
            onContinue={() => void onContinue()}
            busy={busy}
          />
          {error ? (
            <p className="ui-field__error" role="alert">
              {error}
            </p>
          ) : null}
        </>
      ) : null}

      {phase !== "codes" ? (
        <>
          <p className="signin__note">
            <Trans>
              Lost your phone and your recovery codes? Ask an administrator to reset your two-step
              sign-in.
            </Trans>
          </p>
          <button
            type="button"
            className="signin__link"
            data-testid="sf-back"
            onClick={onBack}
            disabled={busy}
          >
            <Trans>Back</Trans>
          </button>
        </>
      ) : null}
    </section>
  );
}

/** Minutes to wait from a `429 too_many_attempts` body, at least one. */
function retryMinutes(e: SyncError): number {
  const s = Number(e.body?.retry_after_s);
  return Number.isFinite(s) && s > 0 ? Math.max(1, Math.ceil(s / 60)) : 5;
}
