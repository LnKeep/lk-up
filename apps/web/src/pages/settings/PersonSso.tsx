// The «Single sign-on» row of a person's Account section (contracts §120.13, §120.8). On one's own
// page: «Linked as {email}» with Unlink, or Link → a dialog that asks one's own proof (the password,
// and a code or a recovery code while a second factor exists, as Sign-in security asks it, §121.7)
// → the tab leaves for the provider; the return page brings it back here with «Linked.» (`SsoLinkedNotice`).
// On another person's page an administrator sees the link and can Unlink it (the admin route); linking
// someone else's account is never possible from here — they link themselves, or the first sign-in
// links them by the email an administrator wrote on their card (§120.7). The row is absent while there
// is no provider, or while the server cannot be asked.

import { Trans, useLingui } from "@lingui/react/macro";
import type { Role } from "@lkup/schema";
import { Button, Dialog, Field, Input, StatusBadge } from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { type OwnSecondFactor, type SsoLinkedBy, useAdminApi } from "../../lib/admin.ts";
import { useOnline } from "../../lib/doc-open.ts";
import { fetchSignInOptions } from "../../lib/password-reset.ts";
import { attemptsLeft, retryMinutes } from "../../lib/second-factor.ts";
import { isNativeShell } from "../../lib/server.ts";
import { useSync } from "../../sync/context.tsx";
import { isSyncError, type SsoLinkProof } from "../../sync/transport.ts";
import { useAdminErrorText } from "./shared.tsx";

/** What the row needs of the provider and of this person's link. */
interface Row {
  name: string;
  /** Where linking is done (the redirect origin) while the provider is on; null while it is off. */
  linkOrigin: string | null;
  /** The sign-in options say password sign-in is closed to everyone but administrators (§120.9). */
  required: boolean;
  identity: { id: string | null; email: string | null; linked_by: SsoLinkedBy } | null;
}

/** An https origin the page may put in a link (the server's word alone is not enough for a scheme). */
function httpsOrigin(origin: string | null): string | null {
  if (origin === null) return null;
  try {
    const url = new URL(origin);
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

export function PersonSso({
  personId,
  personName,
  isSelf,
  role,
  hasPassword,
  removed,
}: {
  personId: string;
  /** For the words of the Unlink confirm. */
  personName: string;
  isSelf: boolean;
  role: Role | null;
  /** From the Account section's flags; null until they are read. */
  hasPassword: boolean | null;
  removed: boolean;
}) {
  const { t } = useLingui();
  const api = useAdminApi();
  const online = useOnline();
  const describe = useAdminErrorText();
  const [row, setRow] = useState<Row | null>(null);
  const [linking, setLinking] = useState(false);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      if (isSelf) {
        const [own, options] = await Promise.all([
          api.ownSso(),
          // Public, and only while the provider is on: it says where linking is done.
          fetchSignInOptions().catch(() => null),
        ]);
        setRow(
          own.provider === null
            ? null
            : {
                name: own.provider.name,
                linkOrigin: options?.sso?.redirect_origin ?? null,
                required: options?.sso_required === true,
                identity: own.identity ? { id: null, ...own.identity } : null,
              },
        );
      } else {
        const sso = await api.getSso();
        const found = sso.identities.find((i) => i.person_id === personId) ?? null;
        setRow(
          sso.provider === null
            ? null
            : {
                name: sso.provider.name,
                linkOrigin: null,
                required: false,
                identity: found
                  ? { id: found.id, email: found.email, linked_by: found.linked_by }
                  : null,
              },
        );
      }
    } catch {
      // A server without single sign-on, a station session, no connection: the row is not shown.
      setRow(null);
    }
  }, [api, isSelf, personId]);

  useEffect(() => {
    if (online) void load();
  }, [online, load]);

  if (row === null) return null;
  const name = row.name;

  async function unlink(): Promise<void> {
    if (busy || row === null) return;
    setBusy(true);
    setError(null);
    try {
      if (isSelf) await api.unlinkOwnSso();
      else if (row.identity?.id) await api.unlinkSsoIdentity(row.identity.id);
      await load();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  // Linking is done in a browser at the redirect origin; elsewhere the person is pointed there.
  const here = globalThis.location?.origin ?? "";
  const origin = httpsOrigin(row.linkOrigin);
  const atOrigin = row.linkOrigin !== null && row.linkOrigin === here;
  const elsewhere = isSelf && !atOrigin && origin !== null ? origin : null;
  const mayLink = isSelf && !removed && !isNativeShell() && row.identity === null;
  const noPassword = isSelf && hasPassword === false;
  const email = row.identity?.email ?? null;
  // Contracts §120.7: a link made by address stops signing in the person once they are an administrator.
  const staleByEmail = row.identity?.linked_by === "email" && role === "admin";

  return (
    <>
      <dt className="account__term">
        <Trans>Single sign-on</Trans>
      </dt>
      <dd className="account__row" data-testid="person-sso">
        {row.identity ? (
          <StatusBadge tone="run">
            {email ? t`Linked as ${email}` : t`Linked to ${name}`}
          </StatusBadge>
        ) : (
          <StatusBadge tone="neutral">{t`Not linked`}</StatusBadge>
        )}
        {row.identity && !removed ? (
          <span className="settings__row-actions">
            <Button
              size="sm"
              variant="danger"
              disabled={busy}
              onClick={() => {
                setError(null);
                setConfirmUnlink(true);
              }}
              data-testid="person-sso-unlink"
            >
              <Trans>Unlink</Trans>
            </Button>
          </span>
        ) : null}
        {mayLink && !noPassword && atOrigin ? (
          <span className="settings__row-actions">
            <Button
              size="sm"
              disabled={busy || hasPassword === null}
              onClick={() => {
                setError(null);
                setLinking(true);
              }}
              data-testid="person-sso-link"
            >
              <Trans>Link my {name} account</Trans>
            </Button>
          </span>
        ) : null}
        {mayLink && !noPassword && elsewhere !== null ? (
          <a
            className="signin__link"
            href={`${elsewhere}/settings/people/${encodeURIComponent(personId)}`}
            data-testid="person-sso-elsewhere"
          >
            <Trans>
              Link my {name} account at {elsewhere}
            </Trans>
          </a>
        ) : null}
        {mayLink && noPassword ? (
          <span className="ui-muted" data-testid="person-sso-no-password">
            {role === "admin"
              ? t`Set a password first: an administrator is never linked by email.`
              : t`Set a password first, or ask your administrator to put your company address on your card.`}
          </span>
        ) : null}
        {!isSelf && !row.identity && role === "admin" && !removed ? (
          <span className="ui-muted">
            <Trans>
              An administrator is never linked by email: they link their own account on their own
              page.
            </Trans>
          </span>
        ) : null}
        {staleByEmail ? (
          <span className="ui-muted" data-testid="person-sso-stale">
            <Trans>
              This link was made by email before the person became an administrator, so it no longer
              signs them in. Unlink it; an administrator links their own account on their own page.
            </Trans>
          </span>
        ) : null}
        {error ? (
          <span className="ui-field__error" role="alert">
            {error}
          </span>
        ) : null}
      </dd>
      {confirmUnlink ? (
        <UnlinkDialog
          isSelf={isSelf}
          person={personName}
          providerName={name}
          onCancel={() => setConfirmUnlink(false)}
          onConfirm={() => {
            setConfirmUnlink(false);
            void unlink();
          }}
        />
      ) : null}
      {linking ? (
        <LinkDialog
          name={name}
          personId={personId}
          role={role}
          required={row.required}
          onClose={() => setLinking(false)}
          onRefused={() => void load()}
        />
      ) : null}
    </>
  );
}

/**
 * The confirm of Unlink, as Settings → Sign-in asks it (the same words for another person): one's
 * own link says what it means for oneself — Unlink does not sign anybody out, but the button goes.
 */
function UnlinkDialog({
  isSelf,
  person,
  providerName,
  onCancel,
  onConfirm,
}: {
  isSelf: boolean;
  person: string;
  providerName: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useLingui();
  return (
    <Dialog
      title={isSelf ? t`Unlink your ${providerName} account?` : t`Unlink ${person}?`}
      closeLabel={t`Cancel`}
      onClose={onCancel}
      data-testid="person-sso-unlink-dialog"
      actions={
        <>
          <Button variant="danger" onClick={onConfirm} data-testid="person-sso-unlink-confirm">
            <Trans>Unlink</Trans>
          </Button>
          <Button onClick={onCancel}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <p>
        {isSelf ? (
          <Trans>
            You will no longer sign in with {providerName} until you link again. Your password and
            the devices that are signed in stay as they are.
          </Trans>
        ) : (
          <Trans>
            {person} can no longer sign in with {providerName} until they are linked again. Their
            password and the devices that are signed in stay as they are.
          </Trans>
        )}
      </p>
    </Dialog>
  );
}

/**
 * Contracts §120.8 (owner 2026-10-04): linking one's own account asks the proof first — the
 * password, and a code or a recovery code while the person has a second factor in any state. The
 * proof goes with the start only; the tab then leaves for the provider (`startSso`) and returns to
 * this person's page. The words for a refused proof are those of Sign-in security (§121.12).
 */
function LinkDialog({
  name,
  personId,
  role,
  required,
  onClose,
  onRefused,
}: {
  name: string;
  personId: string;
  role: Role | null;
  /** Password sign-in is closed to everyone but administrators: nobody else is told to sign in again. */
  required: boolean;
  onClose: () => void;
  /** The answer shows the page is out of date (`already_linked`): read the row again. */
  onRefused: () => void;
}) {
  const { t } = useLingui();
  const api = useAdminApi();
  const sync = useSync();
  const describeAdmin = useAdminErrorText();
  const ids = { password: useId(), proof: useId() };
  const [factor, setFactor] = useState<OwnSecondFactor | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [proof, setProof] = useState("");
  const [useRecovery, setUseRecovery] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    api.ownSecondFactor().then(
      (own) => {
        if (!live) return;
        setFactor(own);
        // An authenticator that cannot be read answers no code: the proof is a recovery code.
        setUseRecovery(own.state === "unreadable");
      },
      (e: unknown) => {
        if (live) setLoadError(describeAdmin(e));
      },
    );
    return () => {
      live = false;
    };
  }, [api, describeAdmin]);

  const needFactor = factor !== null && factor.state !== "off";

  const describe = (e: unknown): string => {
    if (!isSyncError(e)) return describeAdmin(e);
    const left = attemptsLeft(e.body);
    switch (e.code) {
      case "bad_credentials":
        return t`That is not your password.`;
      case "wrong_code":
        return left === null
          ? t`That code is not right, or it was just used. Wait for the next code.`
          : t`That code is not right, or it was just used. Wait for the next code. (${left} tries left)`;
      case "wrong_recovery_code":
        return t`That recovery code is not right, or it was already used.`;
      case "factor_locked":
        return t`Codes from the app are blocked after too many wrong tries. Use a recovery code instead.`;
      case "factor_unreadable":
        return t`Your authenticator has to be set up again. Use a recovery code instead.`;
      case "too_many_attempts":
        return t`Too many attempts. Wait ${retryMinutes(e)} minutes and try again.`;
      case "no_password":
        return role === "admin"
          ? t`Set a password first: an administrator is never linked by email.`
          : t`Set a password first, or ask your administrator to put your company address on your card.`;
      case "password_too_new":
        // Under «required» a person who is not an administrator cannot sign in with a password: they
        // are never told to sign out (they could not get back in); their address links them (§120.7).
        return required && role !== "admin"
          ? t`Your password was set or changed after you signed in here. Ask your administrator to put your company address on your card: then “Sign in with ${name}” links you.`
          : t`Your password was set or changed after you signed in here. Sign out and sign in again with it, then link your account.`;
      case "already_linked":
        return t`You already have a linked account. Unlink it first.`;
      case "sso_off":
        return t`Single sign-on is turned off.`;
      case "sso_wrong_origin": {
        const where = typeof e.body?.redirect_origin === "string" ? e.body.redirect_origin : "";
        return t`Linking is done at ${where}. Open LineKeeper Up there and try again.`;
      }
      case "busy":
      case "restoring":
        return t`The server is busy. Try again in a minute.`;
      default:
        return describeAdmin(e);
    }
  };

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || factor === null || password === "") return;
    const trimmed = proof.trim();
    if (needFactor && trimmed === "") return;
    const body: SsoLinkProof = !needFactor
      ? { password }
      : useRecovery
        ? { password, recovery_code: trimmed }
        : { password, code: trimmed };
    setBusy(true);
    setError(null);
    try {
      // On success the tab leaves for the provider and comes back to this person's page.
      await sync.startSso("link", `/settings/people/${personId}`, { name, proof: body });
    } catch (e) {
      setError(describe(e));
      // A code the app showed is spent or wrong: the person types the next one.
      setProof("");
      if (isSyncError(e, "already_linked")) onRefused();
      setBusy(false);
    }
  }

  const ready = factor !== null;
  return (
    <Dialog
      title={t`Link my ${name} account`}
      closeLabel={t`Cancel`}
      onClose={onClose}
      busy={busy}
      data-testid="person-sso-dialog"
      actions={
        <>
          <Button
            variant="primary"
            type="submit"
            form="person-sso-form"
            disabled={busy || !ready || password === "" || (needFactor && proof.trim() === "")}
            data-testid="person-sso-continue"
          >
            <Trans>Continue</Trans>
          </Button>
          <Button onClick={onClose} disabled={busy}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <form
        id="person-sso-form"
        className="settings__form"
        onSubmit={(e) => void submit(e)}
        noValidate
      >
        <p className="ui-muted">
          <Trans>
            Prove it is you with your password and, if you use two-step sign-in, a code. Then you
            are sent to {name} to sign in, and come back here.
          </Trans>
        </p>
        {loadError ? (
          <p className="ui-field__error" role="alert">
            {loadError}
          </p>
        ) : null}
        <Field label={t`Your password`} htmlFor={ids.password}>
          <Input
            id={ids.password}
            type="password"
            data-testid="person-sso-password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy || !ready}
          />
        </Field>
        {needFactor ? (
          <Field
            label={useRecovery ? t`Recovery code` : t`Code from your authenticator`}
            htmlFor={ids.proof}
          >
            <Input
              id={ids.proof}
              className="ui-mono"
              data-testid="person-sso-proof"
              inputMode={useRecovery ? undefined : "numeric"}
              autoComplete="one-time-code"
              autoCapitalize={useRecovery ? "characters" : "off"}
              autoCorrect="off"
              spellCheck={false}
              value={proof}
              onChange={(e) => setProof(e.target.value)}
              invalid={error !== null}
              disabled={busy}
            />
          </Field>
        ) : null}
        {needFactor && factor?.state !== "unreadable" ? (
          <button
            type="button"
            className="signin__link"
            onClick={() => {
              setUseRecovery(!useRecovery);
              setProof("");
              setError(null);
            }}
            disabled={busy}
          >
            {useRecovery ? (
              <Trans>Use a code from the app</Trans>
            ) : (
              <Trans>Use a recovery code instead</Trans>
            )}
          </button>
        ) : null}
        {error ? (
          <p className="ui-field__error" role="alert" data-testid="person-sso-error">
            {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
