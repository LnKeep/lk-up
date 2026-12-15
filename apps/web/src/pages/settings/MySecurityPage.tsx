// `/settings/my-security` — Sign-in security (contracts §121.12): the signed-in person's own
// two-step sign-in. Set it up (password → QR and key → the first code → ten recovery codes), see
// how many recovery codes are left, replace the authenticator, make new codes, turn it off — each
// change asks the password and, once there is a factor, a current code or a recovery code. Online
// only: the server checks every proof. With two-step sign-in on, the Passkeys block (contracts
// §121.10, §121.12) lists the person's passkeys and adds or removes one — or, where a passkey cannot
// be made (the iPhone app, passkeys off, another address, a browser without `getPublicKey`), says why.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, EmptyState, Field, Input, PageHeader, StatusBadge } from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { useLocation } from "react-router";
import {
  AuthenticatorSetup,
  ClockWarning,
  RecoveryCodes,
} from "../../components/SecondFactorParts.tsx";
import {
  type FactorChangeProof,
  type OwnPasskey,
  type OwnSecondFactor,
  useAdminApi,
} from "../../lib/admin.ts";
import { useOnline } from "../../lib/doc-open.ts";
import { attemptsLeft, retryMinutes } from "../../lib/second-factor.ts";
import { isNativeShell } from "../../lib/server.ts";
import {
  createPasskey,
  isPasskeyError,
  type PasskeyCreationOptions,
  passkeysSupported,
} from "../../lib/webauthn.ts";
import { deviceLabel, useSync } from "../../sync/context.tsx";
import { isSyncError } from "../../sync/transport.ts";
import { formatDateTime, useAdminErrorText } from "./shared.tsx";

/** At or under this many recovery codes the page warns. */
export const RECOVERY_WARN_AT = 2;

type Action = "setup" | "replace" | "codes" | "off" | "passkey_add" | "passkey_remove";

/** A passkey's longest name (the server refuses more, contracts §121.10). */
const PASSKEY_NAME_MAX = 60;

/** The hostname of a `https://<name>:<port>` address, or null when it is not one. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function MySecurityPage() {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const sync = useSync();
  const online = useOnline();
  const describeAdmin = useAdminErrorText();
  const [own, setOwn] = useState<OwnSecondFactor | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** The change whose proof is being asked for. */
  const [action, setAction] = useState<Action | null>(null);
  const [password, setPassword] = useState("");
  const [proof, setProof] = useState("");
  const [useRecovery, setUseRecovery] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** A set-up in progress: the secret and the link, waiting for the first code. */
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [setupCode, setSetupCode] = useState("");
  /** Recovery codes to show once (after a first set-up or «Make new recovery codes»). */
  const [codes, setCodes] = useState<string[] | null>(null);
  const [offset, setOffset] = useState(0);
  /** A replace was just confirmed: the old recovery codes are unchanged — say so (review SP5). */
  const [replaced, setReplaced] = useState(false);
  /** The passkey the open «Remove» dialog is about. */
  const [removing, setRemoving] = useState<OwnPasskey | null>(null);
  /** An add in progress: the proof is spent, the server's challenge waits for a name and the browser's prompt. */
  const [adding, setAdding] = useState<PasskeyCreationOptions | null>(null);
  const [passkeyName, setPasskeyName] = useState("");
  /** What the last passkey change was, said once above the list. */
  const [passkeyNote, setPasskeyNote] = useState<"added" | "removed" | null>(null);
  const ids = { password: useId(), proof: useId(), passkeyName: useId() };
  const route = useLocation();

  const load = useCallback(async () => {
    try {
      setOwn(await api.ownSecondFactor());
      setLoadError(null);
    } catch (e) {
      setLoadError(describeAdmin(e));
    }
  }, [api, describeAdmin]);

  useEffect(() => {
    if (sync.signedIn) void load();
  }, [load, sync.signedIn]);

  /** The words for a refused proof; anything else is the generic admin wording. */
  const describe = useCallback(
    (e: unknown): string => {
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
        case "second_factor_required":
          return t`Your organization requires two-step sign-in for your role, so it cannot be turned off.`;
        case "setup_expired":
          return t`The set-up took too long. Start again.`;
        case "no_password":
          return t`Set a password first: two-step sign-in protects a password sign-in.`;
        case "no_totp":
          return t`Set up two-step sign-in first: a passkey is always added on top of it.`;
        case "passkeys_off":
          return t`Passkeys are off on this server.`;
        case "passkey_wrong_address": {
          const url = typeof e.body?.passkey_url === "string" ? e.body.passkey_url : null;
          const host = window.location.hostname;
          return url === null
            ? t`Passkeys work at a different address than this page.`
            : t`Passkeys work at ${url}; this page is open at ${host}.`;
        }
        case "too_many_passkeys":
          return t`You have the most passkeys you can have (10). Remove one first.`;
        case "passkey_exists":
          return t`This device already holds a passkey for your account.`;
        case "passkey_invalid":
          return t`The passkey could not be checked. Try adding it again.`;
        case "passkey_unsupported":
          return t`This device makes passkeys that this server cannot use. Try another device or browser.`;
        case "passkey_not_found":
          return t`That passkey is already gone.`;
        default:
          return describeAdmin(e);
      }
    },
    [describeAdmin, t],
  );

  /** The words for a failure of the browser's own prompt (a closed prompt is not one). */
  const describePasskey = useCallback(
    (e: unknown): string => {
      if (isPasskeyError(e)) {
        switch (e.code) {
          case "security":
            return t`This browser does not trust this address, so it cannot make a passkey here.`;
          case "already_registered":
            return t`This device already holds a passkey for your account.`;
          case "unsupported":
            return t`This browser cannot add a passkey.`;
          default:
            return t`The passkey could not be made. Try again.`;
        }
      }
      return describe(e);
    },
    [describe, t],
  );

  function open(next: Action, passkey: OwnPasskey | null = null): void {
    setAction(next);
    setRemoving(passkey);
    setPasskeyNote(null);
    setPassword("");
    setProof("");
    // An authenticator that cannot be read answers no code: the proof is a recovery code.
    setUseRecovery(own?.state === "unreadable");
    setError(null);
  }

  function close(): void {
    setAction(null);
    setRemoving(null);
    setError(null);
  }

  function proofBody(): FactorChangeProof {
    const trimmed = proof.trim();
    if (action === "setup" || trimmed === "") return { password };
    return useRecovery ? { password, recovery_code: trimmed } : { password, code: trimmed };
  }

  async function submitProof(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || !action || password === "") return;
    setBusy(true);
    setError(null);
    try {
      const body = proofBody();
      if (action === "setup" || action === "replace") {
        const started = await api.startOwnSecondFactor(body);
        setSetup({ secret: started.secret, uri: started.otpauth_uri });
        setSetupCode("");
      } else if (action === "codes") {
        setCodes(await api.newOwnRecoveryCodes(body));
        setReplaced(false);
      } else if (action === "passkey_add") {
        // The proof is spent once the server issues a challenge: the name and the browser's prompt
        // come next, from a click of their own (a prompt needs a fresh gesture).
        setAdding(await api.passkeyOptions(body, window.location.hostname));
        setPasskeyName(deviceLabel().slice(0, PASSKEY_NAME_MAX));
      } else if (action === "passkey_remove") {
        if (removing) await api.removePasskey(removing.id, body);
        setPasskeyNote("removed");
      } else {
        await api.removeOwnSecondFactor(body);
        setReplaced(false);
      }
      setAction(null);
      setRemoving(null);
      await load();
    } catch (e) {
      setError(describe(e));
      // The page's idea of what works may be stale (switched off, moved): read it again.
      if (
        isSyncError(e) &&
        ["passkeys_off", "passkey_wrong_address", "passkey_not_found", "no_totp"].includes(e.code)
      ) {
        void load();
      }
      // A code the app showed is spent or wrong: the person types the next one.
      setProof("");
    } finally {
      setBusy(false);
    }
  }

  async function confirmSetup(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const res = await api.confirmOwnSecondFactor(setupCode);
      setOffset(res.clock_offset_s);
      setSetup(null);
      if (res.recovery_codes) setCodes(res.recovery_codes);
      setReplaced(res.recovery_codes === null);
      await load();
    } catch (e) {
      if (isSyncError(e, "setup_expired")) setSetup(null);
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  /** The browser's prompt for the challenge in hand, then the server stores what it made. */
  async function makePasskey(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const name = passkeyName.trim();
    if (busy || !adding || name === "") return;
    setBusy(true);
    setError(null);
    try {
      const made = await createPasskey(adding);
      // A closed prompt changes nothing: the challenge is still good, the person may try again.
      if (made.status === "cancelled") return;
      await api.addPasskey(name, made.value);
      setAdding(null);
      setPasskeyNote("added");
      await load();
    } catch (e) {
      // A refusal of the registration used the challenge up: the person starts again with a proof.
      if (isSyncError(e)) setAdding(null);
      setError(describePasskey(e));
      if (isSyncError(e)) void load();
    } finally {
      setBusy(false);
    }
  }

  const header = (
    <>
      <PageHeader
        title={t`Sign-in security`}
        description={t`Two-step sign-in, recovery codes, passkeys.`}
      />
    </>
  );

  if (loadError && own === null) {
    return (
      <>
        {header}
        <p className="ui-field__error settings__note" role="alert">
          {loadError}
        </p>
      </>
    );
  }
  if (own === null) {
    return (
      <>
        {header}
        <p className="ui-muted" role="status">
          <Trans>Loading…</Trans>
        </p>
      </>
    );
  }
  if (!own.eligible) {
    return (
      <>
        {header}
        <EmptyState
          title={<Trans>Nothing to protect here</Trans>}
          description={
            <Trans>
              You sign in with invites, not a password: there is nothing to protect here.
            </Trans>
          }
        />
      </>
    );
  }

  const stateLabel =
    own.state === "on"
      ? t({ message: "On", context: "two-step sign-in" })
      : own.state === "locked"
        ? t({ message: "Locked", context: "two-step sign-in" })
        : own.state === "unreadable"
          ? t({ message: "Set up again", context: "two-step sign-in" })
          : t({ message: "Off", context: "two-step sign-in" });
  const mayChange = online && !busy;

  // What may be said about adding a passkey here (contracts §121.12): the button, or why not. Passkeys
  // off comes first — there is no address to name — then the iPhone app, another address, the browser.
  const passkeyUrl = own.passkey_url;
  const passkeyHost = passkeyUrl === null ? null : hostOf(passkeyUrl);
  const pageHost = window.location.hostname.toLowerCase();
  const passkeyWhy: "off" | "in-app" | "elsewhere" | "browser" | null =
    passkeyUrl === null
      ? "off"
      : isNativeShell()
        ? "in-app"
        : passkeyHost !== pageHost
          ? "elsewhere"
          : passkeysSupported("add")
            ? null
            : "browser";
  const passkeysBlock = (
    <section
      className="settings__section"
      aria-labelledby="mysec-passkeys-title"
      data-testid="my-security-passkeys"
    >
      <h2 id="mysec-passkeys-title" className="settings__title">
        <Trans>Passkeys</Trans>
      </h2>
      <p>
        <Trans>
          A passkey is a second step kept on a device you own: your phone, a computer or a security
          key. It works on top of the code from your authenticator app, not instead of it.
        </Trans>
      </p>
      {passkeyNote ? (
        <p role="status" data-testid="passkey-note" data-note={passkeyNote}>
          {passkeyNote === "added" ? (
            <Trans>Passkey added.</Trans>
          ) : (
            <Trans>Passkey removed.</Trans>
          )}
        </p>
      ) : null}
      {own.passkeys.length === 0 ? (
        <p className="ui-muted" data-testid="passkey-none">
          <Trans>You have no passkeys yet.</Trans>
        </p>
      ) : (
        <ul className="sf-passkeys" data-testid="passkey-list">
          {own.passkeys.map((p) => (
            <li key={p.id} className="sf-passkeys__row" data-testid="passkey-row">
              <span>
                <strong>{p.name}</strong>
                <span className="ui-muted">
                  {" · "}
                  <Trans>Made {formatDateTime(p.created_at, i18n.locale)}</Trans>
                  {" · "}
                  {p.last_used_at === null ? (
                    <Trans>Never used</Trans>
                  ) : (
                    <Trans>Last used {formatDateTime(p.last_used_at, i18n.locale)}</Trans>
                  )}
                  {" · "}
                  <span className="ui-mono">{p.rp_id}</span>
                </span>
              </span>
              <Button
                size="sm"
                variant="danger"
                data-testid="passkey-remove"
                disabled={!mayChange}
                onClick={() => open("passkey_remove", p)}
              >
                <Trans>Remove</Trans>
              </Button>
            </li>
          ))}
        </ul>
      )}
      {adding ? (
        <form
          className="settings__form"
          data-testid="passkey-naming"
          onSubmit={(e) => void makePasskey(e)}
          noValidate
        >
          <Field label={t`Name of the passkey`} htmlFor={ids.passkeyName} error={error}>
            <Input
              id={ids.passkeyName}
              data-testid="passkey-name"
              maxLength={PASSKEY_NAME_MAX}
              autoComplete="off"
              value={passkeyName}
              onChange={(e) => setPasskeyName(e.target.value)}
              invalid={error !== null}
              disabled={busy}
            />
          </Field>
          <p className="settings__row-actions">
            <Button
              variant="primary"
              type="submit"
              data-testid="passkey-create"
              disabled={busy || !online || passkeyName.trim() === ""}
            >
              <Trans>Add</Trans>
            </Button>
            <Button
              onClick={() => {
                setAdding(null);
                setError(null);
              }}
              disabled={busy}
            >
              <Trans>Cancel</Trans>
            </Button>
          </p>
        </form>
      ) : passkeyWhy === null ? (
        <Button data-testid="passkey-add" disabled={!mayChange} onClick={() => open("passkey_add")}>
          <Trans>Add a passkey</Trans>
        </Button>
      ) : passkeyWhy === "in-app" ? (
        <p className="ui-muted" data-testid="passkey-in-app">
          <Trans>
            Passkeys work in a web browser at {passkeyUrl}, not in this app. Here you use the code
            from your authenticator app.
          </Trans>
        </p>
      ) : passkeyWhy === "off" ? (
        <p className="ui-muted" data-testid="passkey-off">
          <Trans>
            Passkeys are off on this server: they need a name for the server (not an IP address)
            that browsers trust. An administrator can set one under Settings → Security.
          </Trans>
        </p>
      ) : passkeyWhy === "elsewhere" ? (
        <p className="ui-muted" data-testid="passkey-elsewhere">
          <Trans>
            Passkeys work at {passkeyUrl}; this page is open at {pageHost}.
          </Trans>{" "}
          <a href={`${passkeyUrl}${route.pathname}`} data-testid="passkey-elsewhere-link">
            <Trans>Open this page there</Trans>
          </a>
        </p>
      ) : (
        <p className="ui-muted" data-testid="passkey-no-browser">
          <Trans>This browser cannot add a passkey.</Trans>
        </p>
      )}
    </section>
  );

  return (
    <>
      {header}
      {!online ? (
        <p className="ui-field__error settings__note" role="status">
          <Trans>Two-step sign-in needs the server.</Trans>
        </p>
      ) : null}
      {error && action === null && setup === null && adding === null ? (
        <p className="ui-field__error settings__note" role="alert">
          {error}
        </p>
      ) : null}

      {codes ? (
        <section className="settings__section" aria-labelledby="mysec-codes-title">
          <h2 id="mysec-codes-title" className="settings__title">
            <Trans>Your recovery codes</Trans>
          </h2>
          <ClockWarning offsetS={offset} />
          <RecoveryCodes
            codes={codes}
            continueLabel={t`Done`}
            onContinue={() => {
              setCodes(null);
              setOffset(0);
            }}
          />
        </section>
      ) : setup ? (
        <section className="settings__section" aria-labelledby="mysec-setup-title">
          <h2 id="mysec-setup-title" className="settings__title">
            <Trans>Set up two-step sign-in</Trans>
          </h2>
          <AuthenticatorSetup
            secret={setup.secret}
            otpauthUri={setup.uri}
            code={setupCode}
            onCode={setSetupCode}
            onConfirm={() => void confirmSetup()}
            busy={busy || !online}
            error={error}
          />
          <p>
            <button
              type="button"
              className="signin__link"
              onClick={() => {
                setSetup(null);
                setError(null);
              }}
              disabled={busy}
            >
              <Trans>Cancel</Trans>
            </button>
          </p>
        </section>
      ) : (
        <section
          className="settings__section"
          aria-labelledby="mysec-title"
          data-testid="my-security"
        >
          <h2 id="mysec-title" className="settings__title">
            <Trans>Two-step sign-in</Trans>
          </h2>
          {own.state === "locked" ? (
            <p className="sf-banner" role="alert" data-testid="my-security-locked">
              <Trans>
                Codes from your app are blocked after too many wrong tries. A recovery code unlocks
                them; so does an administrator.
              </Trans>
            </p>
          ) : null}
          {own.state === "unreadable" ? (
            <p className="sf-banner" role="alert" data-testid="my-security-unreadable">
              <Trans>
                Your authenticator has to be set up again. Replace it with one of your recovery
                codes, or ask an administrator to reset it.
              </Trans>
            </p>
          ) : null}
          <p className="account__row">
            <StatusBadge
              tone={own.state === "off" ? "neutral" : own.state === "on" ? "run" : "stop"}
            >
              <span data-testid="my-security-state" data-state={own.state}>
                {stateLabel}
              </span>
            </StatusBadge>
            {own.state !== "off" && own.enrolled_at !== null ? (
              <span className="ui-muted">
                <Trans>On since {formatDateTime(own.enrolled_at, i18n.locale)}</Trans>
              </span>
            ) : null}
          </p>
          {own.state === "off" ? (
            <>
              <p>
                <Trans>
                  After your password, you type a 6-digit code from an authenticator app on your
                  phone. Someone who learns your password still cannot sign in as you.
                </Trans>
              </p>
              {own.required ? (
                <p className="ui-muted">
                  <Trans>Your organization requires it for your role.</Trans>
                </p>
              ) : null}
              <Button
                variant="primary"
                data-testid="my-security-setup"
                disabled={!mayChange}
                onClick={() => open("setup")}
              >
                <Trans>Set up</Trans>
              </Button>
            </>
          ) : (
            <>
              {replaced ? (
                <p className="sf-banner" role="status" data-testid="my-security-codes-unchanged">
                  <Trans>
                    Your recovery codes are unchanged. Make new ones if the old phone held them.
                  </Trans>{" "}
                  <Button
                    size="sm"
                    disabled={!mayChange}
                    onClick={() => open("codes")}
                    data-testid="my-security-codes-unchanged-make"
                  >
                    <Trans>Make new recovery codes</Trans>
                  </Button>
                </p>
              ) : null}
              <p
                data-testid="my-security-codes-left"
                className={
                  own.recovery_codes_left <= RECOVERY_WARN_AT ? "ui-field__error" : undefined
                }
              >
                <Trans>Recovery codes left: {own.recovery_codes_left}</Trans>
                {own.recovery_codes_left <= RECOVERY_WARN_AT ? (
                  <>
                    {" "}
                    <Trans>Make new ones before they run out.</Trans>
                  </>
                ) : null}
              </p>
              <p className="settings__row-actions">
                <Button
                  data-testid="my-security-replace"
                  disabled={!mayChange}
                  onClick={() => open("replace")}
                >
                  <Trans>Replace authenticator</Trans>
                </Button>
                <Button
                  data-testid="my-security-codes"
                  disabled={!mayChange}
                  onClick={() => open("codes")}
                >
                  <Trans>Make new recovery codes</Trans>
                </Button>
                {own.required ? (
                  <span className="ui-muted" data-testid="my-security-required">
                    <Trans>Required by your organization</Trans>
                  </span>
                ) : (
                  <Button
                    variant="danger"
                    data-testid="my-security-off"
                    disabled={!mayChange}
                    onClick={() => open("off")}
                  >
                    <Trans>Turn off</Trans>
                  </Button>
                )}
              </p>
            </>
          )}
        </section>
      )}

      {!codes && !setup && own.state !== "off" ? passkeysBlock : null}

      {action ? (
        <Dialog
          title={
            action === "setup"
              ? t`Set up two-step sign-in`
              : action === "replace"
                ? t`Replace the authenticator`
                : action === "codes"
                  ? t`Make new recovery codes`
                  : action === "passkey_add"
                    ? t`Add a passkey`
                    : action === "passkey_remove"
                      ? t`Remove a passkey`
                      : t`Turn off two-step sign-in`
          }
          closeLabel={t`Cancel`}
          onClose={close}
          busy={busy}
          data-testid="my-security-dialog"
          actions={
            <>
              <Button
                variant={action === "off" || action === "passkey_remove" ? "danger" : "primary"}
                type="submit"
                form="my-security-form"
                disabled={busy || password === ""}
              >
                {action === "off" ? (
                  <Trans>Turn off</Trans>
                ) : action === "passkey_remove" ? (
                  <Trans>Remove</Trans>
                ) : (
                  <Trans>Continue</Trans>
                )}
              </Button>
              <Button onClick={close} disabled={busy}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <form
            id="my-security-form"
            className="settings__form"
            onSubmit={(e) => void submitProof(e)}
            noValidate
          >
            {action === "codes" ? (
              <p className="ui-muted">
                <Trans>The old recovery codes stop working.</Trans>
              </p>
            ) : null}
            {action === "passkey_remove" && removing ? (
              <p className="ui-muted">
                <Trans>Remove the passkey {removing.name}? It stops working at once.</Trans>
              </p>
            ) : null}
            <Field label={t`Your password`} htmlFor={ids.password}>
              <Input
                id={ids.password}
                type="password"
                data-testid="my-security-password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={busy}
              />
            </Field>
            {action !== "setup" ? (
              <Field
                label={useRecovery ? t`Recovery code` : t`Code from your authenticator`}
                htmlFor={ids.proof}
                error={error}
              >
                <Input
                  id={ids.proof}
                  className="ui-mono"
                  data-testid="my-security-proof"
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
            ) : error ? (
              <p className="ui-field__error" role="alert">
                {error}
              </p>
            ) : null}
            {action !== "setup" && own.state !== "unreadable" ? (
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
          </form>
        </Dialog>
      ) : null}
    </>
  );
}
