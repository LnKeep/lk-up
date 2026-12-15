// Password reset by email (contracts §65.1). `ForgotPassword` is the sheet "Forgot password?" of
// `/sign-in` opens: with the server's email channel on, the person's email → «If this address
// belongs to an account, we've sent a link. It works for 30 minutes.» (the same words whatever the
// address); without it, «Ask your administrator to reset your password.» `/sign-in/reset?token=…`
// is the page the emailed link opens: the new password twice, then «Password changed. Sign in with
// it.» Both work without a session.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, Input } from "@lkup/ui";
import { type FormEvent, useEffect, useId, useState } from "react";
import { Link, useSearchParams } from "react-router";
import {
  fetchResetByEmail,
  ResetError,
  requestReset,
  resetPassword,
} from "../lib/password-reset.ts";

/** The policy every password endpoint enforces (plan 5.5). */
const MIN_PASSWORD_LENGTH = 8;

function useResetErrorText(): (e: unknown) => string {
  const { t } = useLingui();
  return (e) => {
    if (!(e instanceof ResetError) || e.code === "network") {
      return t`Could not reach the server. Check the connection and try again.`;
    }
    switch (e.code) {
      case "too_many_attempts": {
        const minutes = Math.max(1, Math.ceil((e.retryAfterS ?? 60) / 60));
        return t`Too many requests. Try again in ${minutes} min.`;
      }
      case "reset_link_invalid":
        return t`This link has expired or was already used. Ask for a new one on the sign-in page.`;
      case "password_too_short":
        return t`At least ${MIN_PASSWORD_LENGTH} characters.`;
      case "password_too_long":
        return t`The password is too long.`;
      default:
        return t`The server refused it (${e.code}).`;
    }
  };
}

type ForgotState = "loading" | "form" | "sent" | "ask_admin";

/** The "Forgot password?" sheet of the sign-in page. */
export function ForgotPassword({
  initialEmail,
  onBack,
}: {
  initialEmail: string;
  onBack: () => void;
}) {
  const { t } = useLingui();
  const errorText = useResetErrorText();
  const emailId = useId();
  const [state, setState] = useState<ForgotState>("loading");
  const [email, setEmail] = useState(initialEmail.includes("@") ? initialEmail : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the options are read once per opening
  useEffect(() => {
    let cancelled = false;
    fetchResetByEmail()
      .then((on) => {
        if (!cancelled) setState(on ? "form" : "ask_admin");
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setState("ask_admin");
        setError(errorText(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (!email.includes("@")) return setError(t`Enter the email address of your account.`);
    setBusy(true);
    setError(null);
    try {
      await requestReset(email);
      setState("sent");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="signin__form"
      data-testid="forgot-password"
      aria-label={t`Forgot password?`}
    >
      {state === "loading" ? (
        <p className="ui-muted" aria-live="polite">
          <Trans>Loading…</Trans>
        </p>
      ) : state === "ask_admin" ? (
        <p role="status" data-testid="forgot-ask-admin">
          <Trans>Ask your administrator to reset your password.</Trans>
        </p>
      ) : state === "sent" ? (
        <p role="status" data-testid="forgot-sent">
          <Trans>
            If this address belongs to an account, we've sent a link. It works for 30 minutes.
          </Trans>
        </p>
      ) : (
        <form onSubmit={(e) => void onSubmit(e)} noValidate className="signin__form">
          <Field
            label={t`Email`}
            htmlFor={emailId}
            hint={t`We send a link to set a new password to the email of your account.`}
            error={error}
          >
            <Input
              id={emailId}
              name="email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="email"
              spellCheck={false}
              invalid={error !== null}
              disabled={busy}
            />
          </Field>
          <Button type="submit" variant="primary" block disabled={busy || email.trim() === ""}>
            {busy ? <Trans>Sending…</Trans> : <Trans>Send link</Trans>}
          </Button>
        </form>
      )}
      {error && state !== "form" ? (
        <p className="signin__note signin__note--stop" role="alert">
          {error}
        </p>
      ) : null}
      <button type="button" className="signin__link" onClick={onBack} disabled={busy}>
        <Trans>Back to sign-in</Trans>
      </button>
    </section>
  );
}

/** `/sign-in/reset?token=…`: the new password from the emailed link. */
export function PasswordResetPage() {
  const { t } = useLingui();
  const errorText = useResetErrorText();
  const [params] = useSearchParams();
  const token = params.get("token")?.trim() ?? "";
  const ids = { password: useId(), again: useId() };
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [dead, setDead] = useState(token === "");

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (password.length < MIN_PASSWORD_LENGTH) {
      return setError(t`At least ${MIN_PASSWORD_LENGTH} characters.`);
    }
    if (password !== again) return setError(t`The two passwords are not the same.`);
    setBusy(true);
    setError(null);
    try {
      await resetPassword(token, password);
      setDone(true);
    } catch (e) {
      if (e instanceof ResetError && e.code === "reset_link_invalid") setDead(true);
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="signin" data-testid="password-reset">
      <header className="signin__head">
        <h1 className="ui-headline">
          <Trans>Choose a new password</Trans>
        </h1>
      </header>
      {done ? (
        <section className="signin__form" role="status" data-testid="password-reset-done">
          <p>
            <Trans>Password changed. Sign in with it.</Trans>
          </p>
          <Link to="/sign-in" className="ui-btn ui-btn--primary">
            {t`Sign in`}
          </Link>
        </section>
      ) : dead ? (
        <section className="signin__form" role="alert" data-testid="password-reset-dead">
          <p>
            <Trans>
              This link has expired or was already used. Ask for a new one on the sign-in page.
            </Trans>
          </p>
          <Link to="/sign-in" className="ui-btn ui-btn--secondary">
            {t`Back to sign-in`}
          </Link>
        </section>
      ) : (
        <form className="signin__form" onSubmit={(e) => void onSubmit(e)} noValidate>
          <Field
            label={t`New password`}
            htmlFor={ids.password}
            hint={t`At least ${MIN_PASSWORD_LENGTH} characters.`}
          >
            <Input
              id={ids.password}
              type="password"
              value={password}
              autoComplete="new-password"
              onChange={(e) => setPassword(e.target.value)}
              invalid={error !== null}
              disabled={busy}
            />
          </Field>
          <Field label={t`New password again`} htmlFor={ids.again} error={error}>
            <Input
              id={ids.again}
              type="password"
              value={again}
              autoComplete="new-password"
              onChange={(e) => setAgain(e.target.value)}
              invalid={error !== null}
              disabled={busy}
            />
          </Field>
          <Button
            type="submit"
            variant="primary"
            block
            disabled={busy || password === "" || again === ""}
          >
            {busy ? <Trans>Saving…</Trans> : <Trans>Set password</Trans>}
          </Button>
        </form>
      )}
    </div>
  );
}
