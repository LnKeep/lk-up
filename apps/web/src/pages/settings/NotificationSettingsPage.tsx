// `/settings/notifications` (admin; contracts §25, §42): the channels the server sends through.
// Telegram: the administrator creates a bot with @BotFather and pastes its token; the server
// checks it with Telegram (`getMe`) and keeps it — it is never shown again. Email: the plant's
// SMTP server (`EmailSettings.tsx`). The push relay (`PushRelaySettings.tsx`, contracts §179): the
// service that brings a notification to a phone away from the plant. Everyone links their own chat
// and switches the kinds on under Settings → My notifications.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, Field, Input, PageHeader, StatusBadge } from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { Link } from "react-router";
import { type TelegramAdmin, useAdminApi } from "../../lib/admin.ts";
import { isSyncError } from "../../sync/transport.ts";
import { EmailSettings } from "./EmailSettings.tsx";
import { PushRelaySettings } from "./PushRelaySettings.tsx";
import { AdminGate, useAdminErrorText } from "./shared.tsx";

export function NotificationSettingsPage() {
  return (
    <AdminGate>
      <NotificationSettingsScreen />
    </AdminGate>
  );
}

/** The bot's state as a badge: off, connected as @bot, or the reason it fails. */
export function TelegramStateBadge({
  state,
  reason,
  bot,
}: {
  state: "off" | "ok" | "error";
  reason?: string | null;
  bot: string | null;
}) {
  const { t } = useLingui();
  const reasons: Record<string, string> = {
    unreachable: t`the server cannot reach api.telegram.org`,
    unauthorized: t`Telegram no longer accepts the token`,
    conflict: t`another program reads this bot's messages`,
  };
  if (state === "off") {
    return (
      <StatusBadge tone="neutral" data-testid="telegram-state">
        {t`Off`}
      </StatusBadge>
    );
  }
  if (state === "ok") {
    return (
      <StatusBadge tone="run" data-testid="telegram-state">
        {bot ? t`Working · @${bot}` : t`Working`}
      </StatusBadge>
    );
  }
  const why = reason ? (reasons[reason] ?? reason) : t`unknown`;
  return (
    <StatusBadge tone="stop" data-testid="telegram-state">
      {t`Not working: ${why}`}
    </StatusBadge>
  );
}

function NotificationSettingsScreen() {
  const { t } = useLingui();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const tokenId = useId();
  const [info, setInfo] = useState<TelegramAdmin | null>(null);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const load = useCallback(async () => {
    try {
      setInfo(await api.telegram());
    } catch (e) {
      setError(describe(e));
    }
  }, [api, describe]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await api.setTelegramToken(token.trim());
      setInfo(next);
      setToken("");
      setNotice(t`Telegram is on. Everyone can now connect their chat under My notifications.`);
    } catch (e) {
      if (isSyncError(e, "invalid")) {
        setError(
          t`That is not a bot token. It looks like 123456789:AAE… — copy it whole from @BotFather.`,
        );
      } else if (isSyncError(e, "telegram_token_rejected")) {
        setError(t`Telegram refused this token. Check it in @BotFather (/mybots → API Token).`);
      } else if (isSyncError(e, "telegram_unreachable")) {
        setError(
          t`The server cannot reach api.telegram.org. Telegram needs internet on the server.`,
        );
      } else {
        setError(describe(e));
      }
    } finally {
      setBusy(false);
    }
  }

  async function remove(): Promise<void> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.clearTelegramToken();
      setConfirmRemove(false);
      setNotice(t`Telegram is off. Links stay; they work again with the next bot.`);
      await load();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  const on = info !== null && info.state !== "off";
  return (
    <>
      <PageHeader
        title={t`Notifications`}
        description={t`Notifications appear in the app for everyone. With a Telegram bot or a mail server they also reach phones and inboxes.`}
      />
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

      <section className="settings__section" aria-labelledby="telegram-title">
        <div className="settings__section-head">
          <h2 id="telegram-title" className="settings__title">
            <Trans>Telegram bot</Trans>
          </h2>
          {info ? (
            <TelegramStateBadge state={info.state} reason={info.reason} bot={info.bot_username} />
          ) : null}
        </div>
        {on ? (
          <p className="settings__note" data-testid="telegram-linked">
            {t`People with a linked chat: ${info.linked}`}
          </p>
        ) : (
          <ol className="settings__note notif-steps">
            <li>
              <Trans>In Telegram, open @BotFather and send /newbot.</Trans>
            </li>
            <li>
              <Trans>Give the bot a name and a username that ends in “bot”.</Trans>
            </li>
            <li>
              <Trans>Copy the token BotFather answers with and paste it below.</Trans>
            </li>
          </ol>
        )}
        <form
          className="settings__form settings__panel"
          aria-label={t`Telegram bot token`}
          onSubmit={(e) => void save(e)}
        >
          <Field
            label={on ? t`Replace the bot token` : t`Bot token`}
            htmlFor={tokenId}
            hint={t`Kept on the server only; it is never shown again.`}
          >
            <Input
              id={tokenId}
              value={token}
              autoComplete="off"
              spellCheck={false}
              className="ui-mono"
              placeholder="123456789:AAE…"
              onChange={(e) => setToken(e.target.value)}
            />
          </Field>
          <div className="settings__form-actions">
            <Button type="submit" variant="primary" disabled={busy || token.trim() === ""}>
              {on ? <Trans>Replace</Trans> : <Trans>Turn on Telegram</Trans>}
            </Button>
            {on ? (
              <Button variant="danger" disabled={busy} onClick={() => setConfirmRemove(true)}>
                <Trans>Turn off Telegram</Trans>
              </Button>
            ) : null}
          </div>
        </form>
        <p className="settings__note">
          <Trans>
            The server asks Telegram for new messages itself, so it needs internet but no public
            address. Each person links their own chat in{" "}
            <Link to="/settings/my-notifications">My notifications</Link> and chooses what to
            receive.
          </Trans>
        </p>
      </section>

      <EmailSettings />

      <PushRelaySettings />

      {confirmRemove ? (
        <Dialog
          title={t`Turn off Telegram?`}
          closeLabel={t`Close`}
          busy={busy}
          onClose={() => setConfirmRemove(false)}
          actions={
            <>
              <Button variant="danger" disabled={busy} onClick={() => void remove()}>
                <Trans>Turn off</Trans>
              </Button>
              <Button onClick={() => setConfirmRemove(false)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              The server forgets the token and stops sending messages. Notifications in the app are
              not affected.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </>
  );
}
