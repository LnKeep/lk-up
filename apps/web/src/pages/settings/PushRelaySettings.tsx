// Push relay on Settings → Notifications (admin; contracts §179.3, §179.6): the small service that
// holds the Apple and Google keys and forwards a notification to a phone that is away from the plant's
// Wi-Fi. The administrator pastes the relay's address and the key the relay's owner gave the plant
// (`lkrelay_<kid>.<sig>`); the server checks the key with the relay before it keeps either, and shows
// only the key's id afterwards, never the key. **Test** asks the relay again (`/health` and the key);
// **Remove** forgets both — the phones stay registered, a relay set again uses them. Placed by
// `NotificationSettingsPage` beside the Telegram bot and the mail server.

import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, Field, Input, StatusBadge } from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { type PushRelayAdmin, useAdminApi } from "../../lib/admin.ts";
import { checkRelayUrl, relayKeyId } from "../../lib/push-relay.ts";
import { isSyncError } from "../../sync/transport.ts";
import { formatDateTime, useAdminErrorText } from "./shared.tsx";

/** The relay's state as a badge: off, working, or the reason it fails. */
export function PushRelayStateBadge({ info }: { info: PushRelayAdmin }) {
  const { t } = useLingui();
  if (info.state === "off") {
    return (
      <StatusBadge tone="neutral" data-testid="push-relay-state">
        {t`Off`}
      </StatusBadge>
    );
  }
  if (info.state === "ok") {
    return (
      <StatusBadge tone="run" data-testid="push-relay-state">
        {t`Working`}
      </StatusBadge>
    );
  }
  return (
    <StatusBadge tone="stop" data-testid="push-relay-state">
      {t`Not working: the relay refuses the key`}
    </StatusBadge>
  );
}

export function PushRelaySettings() {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const ids = { url: useId(), key: useId() };
  const [info, setInfo] = useState<PushRelayAdmin | null>(null);
  const [url, setUrl] = useState("");
  const [key, setKey] = useState("");
  const [touched, setTouched] = useState({ url: false, key: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const load = useCallback(async () => {
    try {
      const next = await api.pushRelay();
      setInfo(next);
      // the address is shown as kept until the administrator types another
      setUrl((typed) => (typed === "" ? (next.url ?? "") : typed));
    } catch (e) {
      setError(describe(e));
    }
  }, [api, describe]);

  useEffect(() => {
    void load();
  }, [load]);

  const urlOk = checkRelayUrl(url).ok;
  const keyId = relayKeyId(key);
  const urlProblem = touched.url && url.trim() !== "" && !urlOk;
  const keyProblem = touched.key && key.trim() !== "" && keyId === null;

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    const checked = checkRelayUrl(url);
    if (!checked.ok || keyId === null) {
      setTouched({ url: true, key: true });
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await api.setPushRelay(checked.url, key.trim());
      setInfo(next);
      setUrl(next.url ?? checked.url);
      setKey("");
      setTouched({ url: false, key: false });
      setNotice(
        t`The relay accepted the key. Phones that are away from the plant can now receive notifications.`,
      );
    } catch (e) {
      if (isSyncError(e, "invalid")) {
        setError(
          t`That does not look right. The address starts with https:// and the key looks like lkrelay_… — copy both whole.`,
        );
      } else if (isSyncError(e, "relay_key_rejected")) {
        setError(t`The relay refused this key. Ask whoever runs the relay for a new one.`);
      } else if (isSyncError(e, "relay_unreachable")) {
        setError(
          t`The server cannot reach the relay. Check the address, and that the server has internet.`,
        );
      } else {
        setError(describe(e));
      }
    } finally {
      setBusy(false);
    }
  }

  async function test(): Promise<void> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.testPushRelay();
      const names = res.platforms
        .map((p) => (p === "ios" ? t`iPhone` : p === "android" ? t`Android` : p))
        .join(", ");
      setNotice(
        names === ""
          ? t`The relay answered, but it has no phone platform set up yet.`
          : t`The relay answered and the key is accepted. It can push to: ${names}.`,
      );
    } catch (e) {
      if (isSyncError(e, "relay_off")) setError(t`Save the relay's address and key first.`);
      else if (isSyncError(e, "relay_key_rejected")) {
        setError(
          t`The relay no longer accepts this key. Ask whoever runs the relay for a new one and paste it below.`,
        );
      } else if (isSyncError(e, "relay_unreachable")) {
        setError(
          t`The server cannot reach the relay. Check the address, and that the server has internet.`,
        );
      } else setError(describe(e));
    } finally {
      setBusy(false);
      await load();
    }
  }

  async function remove(): Promise<void> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.clearPushRelay();
      setConfirmRemove(false);
      setUrl("");
      setKey("");
      setNotice(
        t`The push relay is removed. Notifications reach phones on the plant's Wi-Fi and in the app only.`,
      );
      await load();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  const on = info !== null && info.state !== "off";
  const phones = info?.devices ?? 0;
  return (
    <section
      className="settings__section"
      aria-labelledby="push-relay-title"
      data-testid="push-relay-settings"
    >
      <div className="settings__section-head">
        <h2 id="push-relay-title" className="settings__title">
          <Trans>Push relay</Trans>
        </h2>
        {info ? <PushRelayStateBadge info={info} /> : null}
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
          A push relay brings a notification to a phone that is away from the plant's Wi-Fi. The
          relay holds the Apple and Google keys, so this server needs neither. Without a relay,
          phones are reached on the plant's Wi-Fi and in the app only.
        </Trans>
      </p>
      {on ? (
        <dl className="settings__facts push-relay-facts" data-testid="push-relay-facts">
          <dt>
            <Trans>Relay</Trans>
          </dt>
          <dd className="ui-mono" data-testid="push-relay-url">
            {info.url}
          </dd>
          <dt>
            <Trans>Key id</Trans>
          </dt>
          <dd className="ui-mono" data-testid="push-relay-key-id">
            {info.key_id}
          </dd>
          <dt>
            <Trans>Phones registered</Trans>
          </dt>
          <dd data-testid="push-relay-phones">
            {plural(phones, { one: "# phone registered", other: "# phones registered" })}
          </dd>
          {info.last_ok_at !== null ? (
            <>
              <dt>
                <Trans>Last answer</Trans>
              </dt>
              <dd>{formatDateTime(info.last_ok_at, i18n.locale)}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
      <form
        className="settings__form settings__panel"
        aria-label={t`Push relay`}
        onSubmit={(e) => void save(e)}
      >
        <Field
          label={t`Relay address`}
          htmlFor={ids.url}
          hint={t`Where the relay runs, e.g. https://push.example.com`}
          error={urlProblem ? t`The address must start with https://` : undefined}
        >
          <Input
            id={ids.url}
            value={url}
            autoComplete="off"
            spellCheck={false}
            className="ui-mono"
            placeholder="https://"
            invalid={urlProblem}
            onChange={(e) => setUrl(e.target.value)}
            onBlur={() => setTouched((v) => ({ ...v, url: true }))}
          />
        </Field>
        <Field
          label={on ? t`Replace the relay key` : t`Relay key`}
          htmlFor={ids.key}
          hint={t`Kept on the server only; it is never shown again.`}
          error={keyProblem ? t`The key looks like lkrelay_…, copied whole.` : undefined}
        >
          <Input
            id={ids.key}
            type="password"
            value={key}
            autoComplete="off"
            spellCheck={false}
            className="ui-mono"
            placeholder="lkrelay_…"
            invalid={keyProblem}
            onChange={(e) => setKey(e.target.value)}
            onBlur={() => setTouched((v) => ({ ...v, key: true }))}
          />
        </Field>
        <div className="settings__form-actions">
          <Button type="submit" variant="primary" disabled={busy || !urlOk || keyId === null}>
            <Trans>Save</Trans>
          </Button>
          {on ? (
            <>
              <Button disabled={busy} onClick={() => void test()}>
                <Trans>Test</Trans>
              </Button>
              <Button variant="danger" disabled={busy} onClick={() => setConfirmRemove(true)}>
                <Trans>Remove</Trans>
              </Button>
            </>
          ) : null}
        </div>
      </form>
      <p className="settings__note">
        <Trans>
          The text of a notification then passes through the relay and Apple or Google to reach a
          phone outside the plant.
        </Trans>
      </p>
      {confirmRemove ? (
        <Dialog
          title={t`Remove the push relay?`}
          closeLabel={t`Close`}
          busy={busy}
          onClose={() => setConfirmRemove(false)}
          actions={
            <>
              <Button variant="danger" disabled={busy} onClick={() => void remove()}>
                <Trans>Remove relay</Trans>
              </Button>
              <Button onClick={() => setConfirmRemove(false)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              The server forgets the relay's address and key. Phones stay registered; they receive
              notifications again when a relay is set. Notifications in the app are not affected.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </section>
  );
}
