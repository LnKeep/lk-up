// Settings → Security, top block (admins; contracts §121.12): **Required for** (the organization's
// policy for two-step sign-in), and the people table — who has it, who is locked, who still has
// recovery codes, how many passkeys — with **Reset** for a person who lost the phone and the codes.
// **Passkey address** (contracts §121.8, §121.10) is the one name passkeys work at: Off, or a name of
// the server's certificate.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, Field, Input, Select, StatusBadge } from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { Link } from "react-router";
import {
  type OwnSecondFactor,
  type ResetSecondFactorBody,
  type SecondFactorOverview,
  type SecondFactorPerson,
  type SecondFactorPolicy,
  type SecondFactorState,
  useAdminApi,
} from "../../lib/admin.ts";
import { attemptsLeft, retryMinutes } from "../../lib/second-factor.ts";
import { useSync } from "../../sync/context.tsx";
import { isSyncError } from "../../sync/transport.ts";
import { AdminTable, formatDateTime, useAdminErrorText, useRoleLabels } from "./shared.tsx";

/** «On / Off / Locked / Needs a reset» as the people table and the person page say it. */
export function useSecondFactorStateLabel(): (state: SecondFactorState) => string {
  const { t } = useLingui();
  return (state) =>
    state === "on"
      ? t({ message: "On", context: "two-step sign-in" })
      : state === "locked"
        ? t({ message: "Locked", context: "two-step sign-in" })
        : state === "unreadable"
          ? t({ message: "Needs a reset", context: "two-step sign-in" })
          : t({ message: "Off", context: "two-step sign-in" });
}

/**
 * The confirm dialog of a reset (also the person page's): what stops working, the acting
 * administrator's own proof (their password and, once they have a factor, a code or a recovery
 * code; none for an administrator who signs in by invite — review SP2) and the box «Sign this
 * person out on every device», ticked (review SP1). A refused proof is said inside the dialog;
 * `onSubmit` resolves when the reset is done and rejects with the server's reason.
 */
export function ResetSecondFactorDialog({
  name,
  onSubmit,
  onClose,
}: {
  name: string;
  onSubmit: (body: ResetSecondFactorBody) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const api = useAdminApi();
  const describeAdmin = useAdminErrorText();
  const ids = { password: useId(), proof: useId(), signOut: useId() };
  /** The acting administrator's own standing: what proof the reset asks of them. */
  const [own, setOwn] = useState<OwnSecondFactor | null | "unknown">(null);
  const [password, setPassword] = useState("");
  const [proof, setProof] = useState("");
  const [useRecovery, setUseRecovery] = useState(false);
  const [signOut, setSignOut] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.ownSecondFactor().then(
      (res) => {
        if (live) setOwn(res);
      },
      () => {
        // The standing could not be read: ask the password, the server says what else it wants.
        if (live) setOwn("unknown");
      },
    );
    return () => {
      live = false;
    };
  }, [api]);

  const loaded = own !== null;
  const needsPassword = own === "unknown" || own?.eligible === true;
  const needsCode = own !== null && own !== "unknown" && own.eligible && own.state !== "off";

  const describe = (e: unknown): string => {
    if (isSyncError(e)) {
      const left = attemptsLeft(e.body);
      switch (e.code) {
        case "own_factor":
          return t`Your own two-step sign-in is changed under Sign-in security.`;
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
      }
    }
    return describeAdmin(e);
  };

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || !loaded) return;
    const body: ResetSecondFactorBody = { sign_out: signOut };
    if (needsPassword) body.password = password;
    const trimmed = proof.trim();
    if (needsCode && trimmed !== "") {
      if (useRecovery) body.recovery_code = trimmed;
      else body.code = trimmed;
    }
    setBusy(true);
    setError(null);
    try {
      await onSubmit(body);
    } catch (e) {
      setError(describe(e));
      // A code the app showed is spent or wrong: the administrator types the next one.
      setProof("");
    } finally {
      setBusy(false);
    }
  }

  const ready =
    loaded && (!needsPassword || password !== "") && (!needsCode || proof.trim() !== "");

  return (
    <Dialog
      title={t`Reset two-step sign-in`}
      closeLabel={t`Cancel`}
      onClose={onClose}
      busy={busy}
      data-testid="sf-reset-confirm"
      actions={
        <>
          <Button
            variant="danger"
            type="submit"
            form="sf-reset-form"
            data-testid="sf-reset-do"
            disabled={busy || !ready}
          >
            <Trans>Reset</Trans>
          </Button>
          <Button onClick={onClose} disabled={busy}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <form
        id="sf-reset-form"
        className="settings__form"
        onSubmit={(e) => void submit(e)}
        noValidate
      >
        <p>
          <Trans>
            Reset two-step sign-in for {name}? Their authenticator, recovery codes and passkeys stop
            working; they set it up again at their next sign-in. If their password may be known to
            someone else, set a new one too.
          </Trans>
        </p>
        <label className="settings__check" htmlFor={ids.signOut}>
          <input
            id={ids.signOut}
            type="checkbox"
            data-testid="sf-reset-signout"
            checked={signOut}
            onChange={(e) => setSignOut(e.target.checked)}
            disabled={busy}
          />
          <Trans>Sign this person out on every device</Trans>
        </label>
        {needsPassword ? (
          <>
            <p className="ui-muted">
              <Trans>To reset someone else's two-step sign-in, confirm it is you.</Trans>
            </p>
            <Field label={t`Your password`} htmlFor={ids.password} error={needsCode ? null : error}>
              <Input
                id={ids.password}
                type="password"
                data-testid="sf-reset-password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                invalid={!needsCode && error !== null}
                disabled={busy}
              />
            </Field>
          </>
        ) : null}
        {needsCode ? (
          <>
            <Field
              label={useRecovery ? t`Recovery code` : t`Code from your authenticator`}
              htmlFor={ids.proof}
              error={error}
            >
              <Input
                id={ids.proof}
                className="ui-mono"
                data-testid="sf-reset-proof"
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
          </>
        ) : null}
        {!needsPassword && error ? (
          <p className="ui-field__error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}

export function SecondFactorSettings() {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const sync = useSync();
  const describe = useAdminErrorText();
  const roleLabels = useRoleLabels();
  const stateLabel = useSecondFactorStateLabel();
  const policyId = useId();
  const passkeyId = useId();
  const [overview, setOverview] = useState<SecondFactorOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [enrolFirst, setEnrolFirst] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resetting, setResetting] = useState<SecondFactorPerson | null>(null);

  const load = useCallback(async () => {
    try {
      setOverview(await api.secondFactorOverview());
      setError(null);
    } catch (e) {
      setError(describe(e));
    }
  }, [api, describe]);

  useEffect(() => {
    if (sync.signedIn) void load();
  }, [load, sync.signedIn]);

  async function choosePolicy(policy: SecondFactorPolicy): Promise<void> {
    setBusy(true);
    setError(null);
    setEnrolFirst(false);
    try {
      setOverview(await api.setSecondFactorPolicy(policy));
    } catch (e) {
      if (isSyncError(e, "enrol_first")) setEnrolFirst(true);
      else setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function choosePasskeyAddress(value: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      setOverview(await api.setPasskeyAddress(value === "" ? null : value));
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function reset(person: SecondFactorPerson, body: ResetSecondFactorBody): Promise<void> {
    await api.resetSecondFactor(person.person_id, body);
    setResetting(null);
    await load();
  }

  // The stored address stays selectable when the certificate lost the name: the administrator sees it
  // and can switch passkeys off or pick another (contracts §121.8).
  const stored = overview?.passkey_rp_id ?? null;
  const choices = overview?.passkey_choices ?? [];
  const port = overview?.port ?? 8434;
  const stale = stored !== null && !choices.includes(stored);
  const addresses = stale ? [stored, ...choices] : choices;

  const policies: Array<[SecondFactorPolicy, string]> = [
    ["optional", t`Optional for everyone`],
    ["admins", t`Administrators`],
    ["managers", t`Managers and administrators`],
    ["everyone", t`Everyone who signs in with a password`],
  ];

  return (
    <section className="settings__section" aria-labelledby="sf-title" data-testid="sf-admin">
      <h2 id="sf-title" className="settings__title">
        <Trans>Two-step sign-in</Trans>
      </h2>
      <p className="settings__note">
        <Trans>
          After the password, a person types a 6-digit code from an authenticator app. Anyone may
          set it up for themselves under Settings → Sign-in security.
        </Trans>
      </p>
      <Field
        label={t`Required for`}
        htmlFor={policyId}
        hint={t`Recommended: administrators.`}
        error={
          enrolFirst ? (
            <>
              <Trans>Set up two-step sign-in for yourself first (Sign-in security).</Trans>{" "}
              <Link to="/settings/my-security">
                <Trans>Sign-in security</Trans>
              </Link>
            </>
          ) : null
        }
      >
        <Select
          id={policyId}
          data-testid="sf-policy"
          value={overview?.policy ?? "optional"}
          onChange={(e) => void choosePolicy(e.target.value as SecondFactorPolicy)}
          disabled={busy || overview === null}
        >
          {policies.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        label={t`Passkey address`}
        htmlFor={passkeyId}
        hint={t`Passkeys need a name, not an IP address, and a browser that trusts this server's certificate. Add names under Settings → Server → Addresses.`}
      >
        <Select
          id={passkeyId}
          data-testid="sf-passkey-address"
          value={stored ?? ""}
          onChange={(e) => void choosePasskeyAddress(e.target.value)}
          disabled={busy || overview === null}
        >
          <option value="">{t`Off`}</option>
          {addresses.map((name) => (
            <option key={name} value={name}>
              {name === stored && !choices.includes(name)
                ? t`https://${name}:${port} (no longer a name of the certificate)`
                : `https://${name}:${port}`}
            </option>
          ))}
        </Select>
      </Field>
      {stale ? (
        <p className="ui-field__error settings__note" role="status" data-testid="sf-passkey-stale">
          <Trans>
            The certificate no longer has the name {stored}, so browsers will not accept passkeys
            there. Choose another name or switch passkeys off.
          </Trans>
        </p>
      ) : null}
      {error ? (
        <p className="ui-field__error settings__note" role="alert">
          {error}
        </p>
      ) : null}
      <AdminTable
        caption={t`People and their two-step sign-in`}
        empty={overview === null && !error ? t`Loading…` : t`Nobody signs in with a password yet.`}
        rows={overview?.people ?? []}
        rowKey={(p) => p.person_id}
        columns={[
          {
            key: "name",
            header: t`Name`,
            render: (p) => (
              <span data-testid="sf-person-row" data-state={p.state}>
                {p.name}
              </span>
            ),
          },
          {
            key: "role",
            header: t`Role`,
            render: (p) => roleLabels[p.role as keyof typeof roleLabels] ?? p.role,
          },
          {
            key: "state",
            header: t`Two-step sign-in`,
            render: (p) => (
              <>
                <StatusBadge
                  tone={
                    p.state === "on"
                      ? "run"
                      : p.state === "locked" || p.state === "unreadable"
                        ? "stop"
                        : "neutral"
                  }
                >
                  {stateLabel(p.state)}
                </StatusBadge>
                {p.required ? (
                  <>
                    {" "}
                    <StatusBadge tone="warn">{t`Required`}</StatusBadge>
                  </>
                ) : null}
              </>
            ),
          },
          {
            key: "since",
            header: t`Since`,
            render: (p) => {
              if (p.state === "off") return "—";
              const address = p.enrolled_ip ?? "—";
              return (
                <>
                  {formatDateTime(p.enrolled_at, i18n.locale)}
                  {p.enrolled_via === "sign_in" ? (
                    <span className="ui-muted sf-setup-line" data-testid="sf-setup-at-sign-in">
                      <Trans>Two-step sign-in set up at sign-in, from {address}</Trans>
                    </span>
                  ) : null}
                </>
              );
            },
          },
          {
            key: "codes",
            header: t`Recovery codes left`,
            align: "end",
            render: (p) => (p.state === "off" ? "—" : p.recovery_codes_left),
          },
          {
            key: "passkeys",
            header: t`Passkeys`,
            align: "end",
            render: (p) => (
              <span data-testid="sf-person-passkeys">{p.passkeys > 0 ? p.passkeys : "—"}</span>
            ),
          },
          {
            key: "actions",
            header: t`Actions`,
            actions: true,
            render: (p) =>
              p.state !== "off" && p.person_id !== sync.personId ? (
                <Button
                  size="sm"
                  variant="danger"
                  data-testid="sf-reset"
                  disabled={busy}
                  onClick={() => setResetting(p)}
                >
                  <Trans>Reset</Trans>
                </Button>
              ) : null,
          },
        ]}
      />
      {resetting ? (
        <ResetSecondFactorDialog
          name={resetting.name}
          onClose={() => setResetting(null)}
          onSubmit={(body) => reset(resetting, body)}
        />
      ) : null}
    </section>
  );
}
