// `/settings/my-notifications` (everyone; contracts §25, §42): the person's own channels.
// **Connect Telegram** asks the server for a one-time link (`t.me/<bot>?start=<code>`, 15
// minutes), shown as a button and a QR for a phone next to the screen; the page checks every few
// seconds until the server says the chat is linked. The switches choose which kinds also go to
// Telegram and, once the administrator set up a mail server and the person has an address, to
// email (off for every kind until switched on) — notifications always appear in the app. Below
// them, **Calendar link** (contracts §158, `CalendarLinkSection`): the person's own subscribe address.
// The first section, **On this screen** (contracts §175.6), has two switches of this device, not of
// the person: **Banners in the app** and **Sound and vibration** (`lib/notify-alert.ts`). The second,
// **How this device is reached** (contracts §177, `NotifyChannelSection`), says whether a notification
// finds this device when the app is closed, and names the plant's Wi-Fi.

import { Trans, useLingui } from "@lingui/react/macro";
import type { NotificationKind } from "@lkup/schema";
import { Button, EmptyState, PageHeader, StatusBadge } from "@lkup/ui";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Link } from "react-router";
import {
  type MyNotificationSettings,
  type TelegramLinkCode,
  useAdminApi,
} from "../../lib/admin.ts";
import { kindsForRole, useNotificationKindLabels } from "../../lib/notifications.tsx";
import { useNotifySwitches } from "../../lib/notify-alert.ts";
import { qrSvg } from "../../lib/qr.ts";
import { useSync } from "../../sync/context.tsx";
import { useRole } from "../../sync/replica.ts";
import { isSyncError } from "../../sync/transport.ts";
import { CalendarLinkSection } from "./CalendarLinkSection.tsx";
import { TelegramStateBadge } from "./NotificationSettingsPage.tsx";
import { NotifyChannelSection } from "./NotifyChannelSection.tsx";
import { formatDateTime, useAdminErrorText } from "./shared.tsx";

/** How often the page asks whether the chat got linked while a link is shown. */
export const LINK_POLL_MS = 3000;

function LinkQr({ url, label }: { url: string; label: string }) {
  const svg = useMemo(() => qrSvg(url, { margin: 1 }), [url]);
  return (
    <div
      className="notif-qr"
      role="img"
      aria-label={label}
      data-qr={url}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: the SVG comes from qrcode-generator over the server's own t.me link
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

export function MyNotificationsPage() {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const sync = useSync();
  const role = useRole();
  const describe = useAdminErrorText();
  const labels = useNotificationKindLabels();
  const [mine, setMine] = useState<MyNotificationSettings | null>(null);
  const [link, setLink] = useState<TelegramLinkCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [switches, setSwitches] = useNotifySwitches();
  const bannersHint = useId();
  const soundHint = useId();

  const load = useCallback(async () => {
    try {
      const next = await api.myNotifications();
      setMine(next);
      if (next.telegram.linked) setLink(null);
    } catch (e) {
      setError(describe(e));
    }
  }, [api, describe]);

  useEffect(() => {
    if (sync.signedIn) void load();
  }, [load, sync.signedIn]);

  // While a link is shown: ask every few seconds whether the chat got linked; stop at expiry.
  useEffect(() => {
    if (!link) return;
    const timer = setInterval(() => {
      if (Date.now() + sync.clockOffsetMs > link.expires_at) {
        setLink(null);
        return;
      }
      if (typeof document === "undefined" || document.visibilityState !== "hidden") void load();
    }, LINK_POLL_MS);
    return () => clearInterval(timer);
  }, [link, load, sync.clockOffsetMs]);

  async function connect(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      setLink(await api.connectTelegram(i18n.locale));
    } catch (e) {
      setError(
        isSyncError(e, "telegram_off")
          ? t`Telegram is not set up on this server yet.`
          : describe(e),
      );
    } finally {
      setBusy(false);
    }
  }

  async function disconnect(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.disconnectTelegram();
      await load();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function toggle(
    kind: NotificationKind,
    enabled: boolean,
    channel: "telegram" | "email" = "telegram",
  ): Promise<void> {
    if (!mine) return;
    const key = channel === "telegram" ? "prefs" : "email_prefs";
    setMine({ ...mine, [key]: { ...mine[key], [kind]: enabled } });
    try {
      setMine(await api.setNotifyPrefs({ [kind]: enabled }, channel));
    } catch (e) {
      setError(describe(e));
      await load();
    }
  }

  // Contracts §47: the switches per role live in `lib/notifications.tsx` (`KIND_ORDER`).
  const kinds = kindsForRole(role);
  const tg = mine?.telegram ?? null;
  // Contracts §42: the Email column works once the administrator set the channel up and this
  // person has an address; until then its boxes are shown but disabled, and the note says why.
  const email = mine?.email ?? null;
  const emailOn = email !== null && email.state !== "off";
  const emailReady = emailOn && email.address !== null;

  return (
    <>
      <PageHeader
        title={t`My notifications`}
        description={t`Notifications always appear in the app. Here you choose what also reaches you on Telegram or by email.`}
        actions={
          <Link to="/notifications" className="ui-btn ui-btn--secondary">
            {t`Open notifications`}
          </Link>
        }
      />
      {error ? (
        <p className="ui-field__error settings__note" role="alert">
          {error}
        </p>
      ) : null}

      <section className="settings__section" aria-labelledby="my-screen-title">
        <h2 id="my-screen-title" className="settings__title">
          <Trans>On this screen</Trans>
        </h2>
        <label className="settings__check">
          <input
            type="checkbox"
            checked={switches.banners}
            aria-describedby={bannersHint}
            onChange={(e) => setSwitches({ ...switches, banners: e.target.checked })}
            data-testid="notify-banners-switch"
          />
          <Trans>Banners in the app</Trans>
        </label>
        <p id={bannersHint} className="ui-muted settings__note">
          <Trans>A banner at the top when a notification arrives while the app is open.</Trans>
        </p>
        <label className="settings__check">
          <input
            type="checkbox"
            checked={switches.sound}
            aria-describedby={soundHint}
            onChange={(e) => setSwitches({ ...switches, sound: e.target.checked })}
            data-testid="notify-sound-switch"
          />
          <Trans>Sound and vibration</Trans>
        </label>
        <p id={soundHint} className="ui-muted settings__note">
          <Trans>
            A short chime, and a vibration on a phone. The phone's silent switch mutes the chime.
          </Trans>
        </p>
        <p className="ui-muted settings__note">
          <Trans>These switches are for this screen only.</Trans>
        </p>
      </section>

      <NotifyChannelSection />

      <section className="settings__section" aria-labelledby="my-telegram-title">
        <div className="settings__section-head">
          <h2 id="my-telegram-title" className="settings__title">
            <Trans>Telegram</Trans>
          </h2>
          {tg?.linked ? (
            <StatusBadge tone="run" data-testid="telegram-linked">
              {t`Linked`}
            </StatusBadge>
          ) : tg?.needs_reconnect && tg.state !== "off" ? (
            <StatusBadge tone="warn" data-testid="telegram-reconnect">
              {t`Needs reconnect`}
            </StatusBadge>
          ) : tg && tg.state !== "ok" ? (
            <TelegramStateBadge state={tg.state} bot={tg.bot_username} />
          ) : null}
        </div>
        {tg === null ? (
          <p className="ui-muted" aria-live="polite">
            <Trans>Loading…</Trans>
          </p>
        ) : tg.state === "off" ? (
          <EmptyState
            title={<Trans>Telegram is not set up on this server</Trans>}
            description={
              <Trans>
                An administrator turns it on under Settings → Notifications. Notifications still
                appear in the app.
              </Trans>
            }
          />
        ) : tg.linked ? (
          <div className="settings__panel">
            <p className="settings__note">
              {tg.bot_username
                ? t`Messages come from @${tg.bot_username} since ${formatDateTime(tg.linked_at, i18n.locale)}.`
                : t`Linked since ${formatDateTime(tg.linked_at, i18n.locale)}.`}
            </p>
            <Button variant="danger" disabled={busy} onClick={() => void disconnect()}>
              <Trans>Disconnect Telegram</Trans>
            </Button>
          </div>
        ) : link ? (
          <div className="settings__panel notif-connect" data-testid="telegram-link">
            <LinkQr url={link.url} label={t`QR code of the Telegram link`} />
            <div className="notif-connect__steps">
              <p>
                <Trans>
                  Open the link on the phone that has Telegram (or scan the code with it) and tap
                  Start. This page updates once the chat is linked.
                </Trans>
              </p>
              <p>
                <a
                  className="ui-btn ui-btn--primary"
                  href={link.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t`Open Telegram`}
                </a>
              </p>
              <p className="ui-muted">
                {t`The link works once, until ${formatDateTime(link.expires_at, i18n.locale)}.`}
              </p>
            </div>
          </div>
        ) : (
          <div className="settings__panel">
            {tg.needs_reconnect ? (
              <p className="settings__note" data-testid="telegram-reconnect-note">
                <Trans>
                  Telegram was linked from a group chat, and notifications are personal, so nothing
                  is sent there any more. Connect again from a private chat with the bot.
                </Trans>
              </p>
            ) : (
              <p className="settings__note">
                <Trans>
                  Link your Telegram chat once; from then on the kinds switched on below arrive as
                  messages with a link to the work order or request.
                </Trans>
              </p>
            )}
            <Button variant="primary" disabled={busy} onClick={() => void connect()}>
              <Trans>Connect Telegram</Trans>
            </Button>
          </div>
        )}
      </section>

      {mine ? (
        <section className="settings__section" aria-labelledby="my-kinds-title">
          <h2 id="my-kinds-title" className="settings__title">
            <Trans>What also reaches me</Trans>
          </h2>
          <p className="settings__note" data-testid="email-column-note">
            {!emailOn ? (
              <Trans>
                Email is not set up on this server yet; an administrator turns it on under Settings
                → Notifications.
              </Trans>
            ) : email?.address === null ? (
              <Trans>
                Your person has no email address yet, so nothing is mailed to you. An administrator
                adds one under Settings → People.
              </Trans>
            ) : (
              <Trans>Email goes to {email?.address}.</Trans>
            )}
          </p>
          <div className="ui-table-scroll">
            <table className="ui-table notif-kinds-table" data-testid="notify-kinds">
              <caption className="ui-visually-hidden">{t`Notification kinds by channel`}</caption>
              <thead>
                <tr>
                  <th scope="col">{t`Notification`}</th>
                  <th scope="col" className="ui-table--end">
                    {t`Telegram`}
                  </th>
                  <th scope="col" className="ui-table--end">
                    {t`Email`}
                  </th>
                </tr>
              </thead>
              <tbody>
                {kinds.map((kind) => (
                  <tr key={kind}>
                    <th scope="row" className="notif-kinds-table__kind">
                      {labels[kind]}
                    </th>
                    <td className="ui-table--end">
                      <input
                        type="checkbox"
                        aria-label={t`${labels[kind]} on Telegram`}
                        checked={mine.prefs[kind] === true}
                        onChange={(e) => void toggle(kind, e.target.checked)}
                      />
                    </td>
                    <td className="ui-table--end">
                      <input
                        type="checkbox"
                        aria-label={t`${labels[kind]} by email`}
                        checked={mine.email_prefs?.[kind] === true}
                        disabled={!emailReady}
                        onChange={(e) => void toggle(kind, e.target.checked, "email")}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <CalendarLinkSection />
    </>
  );
}
