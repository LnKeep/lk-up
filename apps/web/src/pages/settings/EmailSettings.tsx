// Email (SMTP) on Settings → Notifications (admin; contracts §42): the plant's mail server —
// host, port, security, user, password (kept on the server, shown as "set"), the From address
// and name — with Send a test message to the administrator's own address, the last send and the
// last error the queue met. Placed by `NotificationSettingsPage` beside the Telegram bot.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, Field, Input, Select, StatusBadge } from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { type EmailAdmin, type SmtpSecurity, useAdminApi } from "../../lib/admin.ts";
import { isSyncError } from "../../sync/transport.ts";
import { formatDateTime, useAdminErrorText } from "./shared.tsx";

/** The channel's state as a badge: off, working, or the last error. */
export function EmailStateBadge({
  state,
  reason,
}: {
  state: "off" | "ok" | "error";
  reason?: string | null;
}) {
  const { t } = useLingui();
  if (state === "off") {
    return (
      <StatusBadge tone="neutral" data-testid="email-state">
        {t`Off`}
      </StatusBadge>
    );
  }
  if (state === "ok") {
    return (
      <StatusBadge tone="run" data-testid="email-state">
        {t`Working`}
      </StatusBadge>
    );
  }
  return (
    <StatusBadge tone="stop" data-testid="email-state">
      {t`Not working: ${reason ?? t`unknown`}`}
    </StatusBadge>
  );
}

interface Form {
  host: string;
  port: string;
  security: SmtpSecurity;
  user: string;
  password: string;
  from_address: string;
  from_name: string;
}

const EMPTY: Form = {
  host: "",
  port: "587",
  security: "starttls",
  user: "",
  password: "",
  from_address: "",
  from_name: "",
};

function formOf(info: EmailAdmin | null): Form {
  if (!info || info.host === null) return EMPTY;
  return {
    host: info.host,
    port: String(info.port ?? 587),
    security: info.security ?? "starttls",
    user: info.user ?? "",
    password: "",
    from_address: info.from_address ?? "",
    from_name: info.from_name ?? "",
  };
}

export function EmailSettings() {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const ids = {
    host: useId(),
    port: useId(),
    security: useId(),
    user: useId(),
    password: useId(),
    from: useId(),
    name: useId(),
  };
  const [info, setInfo] = useState<EmailAdmin | null>(null);
  const [form, setForm] = useState<Form>(EMPTY);
  // The form keeps what the administrator typed while a refresh comes in.
  const dirty = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);

  const load = useCallback(async () => {
    try {
      const next = await api.email();
      setInfo(next);
      setForm((current) => (dirty.current ? current : formOf(next)));
    } catch (e) {
      setError(describe(e));
    }
  }, [api, describe]);

  useEffect(() => {
    void load();
  }, [load]);

  const set = <K extends keyof Form>(key: K, value: Form[K]) => {
    dirty.current = true;
    setForm((f) => ({ ...f, [key]: value }));
  };

  const fieldNames: Record<string, string> = {
    host: t`Host`,
    port: t`Port`,
    security: t`Security`,
    user: t`User`,
    password: t`Password`,
    from_address: t`From address`,
    from_name: t`From name`,
  };

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await api.setEmail({
        host: form.host.trim(),
        port: Number(form.port),
        security: form.security,
        user: form.user.trim(),
        // An empty password box keeps the stored one; there is a button to clear it.
        ...(form.password === "" ? {} : { password: form.password }),
        from_address: form.from_address.trim(),
        from_name: form.from_name.trim(),
      });
      setInfo(next);
      setForm(formOf(next));
      dirty.current = false;
      setNotice(t`Email is on. Send a test message to check the settings.`);
    } catch (e) {
      if (isSyncError(e, "invalid")) {
        const field = (e.body as { detail?: string } | null)?.detail ?? "";
        setError(t`Check the ${fieldNames[field] ?? field} field.`);
      } else setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function clearPassword(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const next = await api.setEmail({
        host: form.host.trim(),
        port: Number(form.port),
        security: form.security,
        user: form.user.trim(),
        password: "",
        from_address: form.from_address.trim(),
        from_name: form.from_name.trim(),
      });
      setInfo(next);
      setNotice(t`The password was cleared.`);
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function sendTest(): Promise<void> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.testEmail();
      setInfo(res);
      setNotice(t`Test message sent to ${res.sent_to}.`);
    } catch (e) {
      if (isSyncError(e, "email_off")) setError(t`Save the mail server settings first.`);
      else if (isSyncError(e, "no_address")) {
        setError(
          t`Your person has no email address. Add one under Settings → People, then try again.`,
        );
      } else if (isSyncError(e, "smtp_failed")) {
        const reason = (e.body as { reason?: string | null } | null)?.reason ?? "";
        setError(t`The mail server refused the message: ${reason}`);
        await load();
      } else setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function turnOff(): Promise<void> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.clearEmail();
      setConfirmOff(false);
      setForm(EMPTY);
      dirty.current = false;
      setNotice(t`Email is off. Notifications in the app are not affected.`);
      await load();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  const on = info !== null && info.state !== "off";
  return (
    <section
      className="settings__section"
      aria-labelledby="email-title"
      data-testid="email-settings"
    >
      <div className="settings__section-head">
        <h2 id="email-title" className="settings__title">
          <Trans>Email (SMTP)</Trans>
        </h2>
        {info ? <EmailStateBadge state={info.state} reason={info.reason} /> : null}
      </div>
      {error ? (
        <p className="ui-field__error settings__note" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="settings__note" role="status">
          {notice}
        </p>
      ) : null}
      <p className="settings__note">
        <Trans>
          Notifications also go out as email through your plant's mail server. Each person switches
          the kinds on under <Link to="/settings/my-notifications">My notifications</Link>; a person
          without an email address receives none.
        </Trans>
      </p>
      <form
        className="settings__form settings__panel"
        aria-label={t`Mail server`}
        onSubmit={(e) => void save(e)}
      >
        <div className="settings__inline">
          <Field
            label={t`Host`}
            htmlFor={ids.host}
            hint={t`The SMTP server, e.g. mail.plant.example`}
          >
            <Input
              id={ids.host}
              value={form.host}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => set("host", e.target.value)}
            />
          </Field>
          <Field label={t`Port`} htmlFor={ids.port}>
            <Input
              id={ids.port}
              value={form.port}
              inputMode="numeric"
              className="ui-mono"
              onChange={(e) => set("port", e.target.value)}
            />
          </Field>
          <Field label={t`Security`} htmlFor={ids.security}>
            <Select
              id={ids.security}
              value={form.security}
              onChange={(e) => set("security", e.target.value as SmtpSecurity)}
            >
              <option value="starttls">{t`STARTTLS (port 587)`}</option>
              <option value="tls">{t`TLS (port 465)`}</option>
              <option value="none">{t`None (port 25, inside the plant only)`}</option>
            </Select>
          </Field>
        </div>
        <div className="settings__inline">
          <Field label={t`User`} htmlFor={ids.user} optional={t`optional`}>
            <Input
              id={ids.user}
              value={form.user}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => set("user", e.target.value)}
            />
          </Field>
          <Field
            label={t`Password`}
            htmlFor={ids.password}
            optional={t`optional`}
            hint={
              info?.has_password
                ? t`Set. Kept on the server only; leave empty to keep it.`
                : t`Kept on the server only; it is never shown again.`
            }
          >
            <Input
              id={ids.password}
              type="password"
              value={form.password}
              autoComplete="new-password"
              placeholder={info?.has_password ? "••••••••" : undefined}
              onChange={(e) => set("password", e.target.value)}
            />
          </Field>
        </div>
        <div className="settings__inline">
          <Field
            label={t`From address`}
            htmlFor={ids.from}
            hint={t`What the messages are sent from, e.g. cmms@plant.example`}
          >
            <Input
              id={ids.from}
              type="email"
              value={form.from_address}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => set("from_address", e.target.value)}
            />
          </Field>
          <Field label={t`From name`} htmlFor={ids.name} optional={t`optional`}>
            <Input
              id={ids.name}
              value={form.from_name}
              placeholder="LineKeeper Up"
              onChange={(e) => set("from_name", e.target.value)}
            />
          </Field>
        </div>
        <div className="settings__form-actions">
          <Button type="submit" variant="primary" disabled={busy || form.host.trim() === ""}>
            {on ? <Trans>Save</Trans> : <Trans>Turn on email</Trans>}
          </Button>
          {on ? (
            <>
              <Button disabled={busy} onClick={() => void sendTest()} data-testid="email-test">
                <Trans>Send a test message</Trans>
              </Button>
              {info?.has_password ? (
                <Button disabled={busy} onClick={() => void clearPassword()}>
                  <Trans>Clear the password</Trans>
                </Button>
              ) : null}
              <Button variant="danger" disabled={busy} onClick={() => setConfirmOff(true)}>
                <Trans>Turn off email</Trans>
              </Button>
            </>
          ) : null}
        </div>
      </form>
      {on && info ? (
        <dl className="settings__facts email-facts" data-testid="email-facts">
          <dt>
            <Trans>Last send</Trans>
          </dt>
          <dd>
            {info.last_sent_at === null
              ? t`Nothing sent yet`
              : formatDateTime(info.last_sent_at, i18n.locale)}
          </dd>
          <dt>
            <Trans>Last error</Trans>
          </dt>
          <dd>
            {info.last_error === null ? (
              t`None`
            ) : (
              <>
                <span className="ui-mono">{info.last_error}</span>
                {info.last_error_at !== null
                  ? ` · ${formatDateTime(info.last_error_at, i18n.locale)}`
                  : null}
              </>
            )}
          </dd>
          {info.queued > 0 || info.dropped > 0 ? (
            <>
              <dt>
                <Trans>Queue</Trans>
              </dt>
              <dd>{t`${info.queued} waiting · ${info.dropped} dropped after five tries`}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
      {confirmOff ? (
        <Dialog
          title={t`Turn off email?`}
          closeLabel={t`Close`}
          busy={busy}
          onClose={() => setConfirmOff(false)}
          actions={
            <>
              <Button variant="danger" disabled={busy} onClick={() => void turnOff()}>
                <Trans>Turn off</Trans>
              </Button>
              <Button onClick={() => setConfirmOff(false)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              The server forgets the mail server and its password and stops sending email.
              Notifications in the app are not affected.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </section>
  );
}
