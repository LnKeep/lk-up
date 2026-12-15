// `/notifications` (plan 3.3 item 11; contracts §25): the person's notifications, newest first,
// unread ones marked. A tap opens the record and sets `read_at`; **Mark all read** clears the
// lot. Everything comes from the replica, so the list is live through the sync channel and works
// offline (the `read_at` updates wait in the queue). A daily digest (contracts §73.1) lists its
// counts under its line, each opening its filtered list. A work order done for the person's request
// asks «Did it help?» under its notice (contracts §107.6).

import { Trans, useLingui } from "@lingui/react/macro";
import type { EditableState } from "@lkup/sync";
import { Button, EmptyState, NavIcon, PageHeader } from "@lkup/ui";
import { useState } from "react";
import { Link } from "react-router";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { NoticeSurvey } from "../components/RequestSurvey.tsx";
import {
  DIGEST_LINE_COUNTS,
  DIGEST_LINES,
  digestCounts,
  digestDate,
  digestLinks,
} from "../lib/digest.ts";
import {
  isUnread,
  notificationHref,
  useMarkRead,
  useNotifications,
  useNotificationText,
} from "../lib/notifications.tsx";
import { formatAge } from "../lib/requests.tsx";
import { useSync } from "../sync/context.tsx";

export function NotificationsPage() {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const list = useNotifications();
  const text = useNotificationText();
  const { markRead, markAllRead } = useMarkRead();
  const [busy, setBusy] = useState(false);
  const unread = list.filter(isUnread);
  const now = Date.now() + sync.clockOffsetMs;

  async function readAll(): Promise<void> {
    setBusy(true);
    try {
      await markAllRead(unread);
    } finally {
      setBusy(false);
    }
  }

  if (!sync.ready) {
    return <OpeningDatabase />;
  }
  return (
    <>
      <PageHeader
        title={t`Notifications`}
        description={
          unread.length > 0
            ? t`${unread.length} unread. A tap opens the work order, the request or the part.`
            : t`What happened to your work orders, requests and stock.`
        }
        actions={
          <Button
            onClick={() => void readAll()}
            disabled={busy || unread.length === 0}
            data-testid="mark-all-read"
          >
            <Trans>Mark all read</Trans>
          </Button>
        }
      />
      {list.length === 0 ? (
        <EmptyState
          title={<Trans>No notifications yet</Trans>}
          description={
            <Trans>
              Work orders assigned to you, comments, requests, overdue work and stock alerts show up
              here.
            </Trans>
          }
        />
      ) : (
        <ul className="notif-list" aria-label={t`Notifications`} data-testid="notification-list">
          {list.map((n) => {
            const fresh = isUnread(n);
            return (
              <li key={n.entity_id} className={fresh ? "notif notif--unread" : "notif"}>
                <Link
                  to={notificationHref(n)}
                  className="notif__link"
                  data-unread={fresh ? "true" : "false"}
                  onClick={() => {
                    void markRead(n).catch(() => undefined);
                  }}
                >
                  <span className="notif__dot" aria-hidden="true" />
                  <span className="notif__text">{text(n)}</span>
                  {fresh ? (
                    <span className="ui-visually-hidden">
                      <Trans>Unread</Trans>
                    </span>
                  ) : null}
                  <span className="notif__age ui-muted">
                    {formatAge(Number(n.fields.created_at) || now, now, i18n.locale)}
                  </span>
                </Link>
                {n.fields.kind === "daily_digest" ? (
                  <DigestCounts n={n} onOpen={() => void markRead(n).catch(() => undefined)} />
                ) : null}
                {/* Contracts §107.6: the requester is asked «Did it help?» under the done notice. */}
                {n.fields.kind === "wo_done" ? <NoticeSurvey n={n} /> : null}
              </li>
            );
          })}
        </ul>
      )}
      <nav className="settings-links" aria-label={t`Notification settings`}>
        <Link to="/settings/my-notifications">
          <NavIcon name="notifications" />
          <span>
            <Trans>Get them on Telegram too</Trans>
          </span>
        </Link>
      </nav>
    </>
  );
}

/** The counts of a daily digest, one per line; a count above zero opens its filtered list. */
function DigestCounts({ n, onOpen }: { n: EditableState; onOpen: () => void }) {
  const { t, i18n } = useLingui();
  const counts = digestCounts(n);
  const date = digestDate(n);
  const links = date ? digestLinks(date) : null;
  return (
    <ul className="notif__digest" aria-label={t`Daily digest`} data-testid="digest-counts">
      {DIGEST_LINE_COUNTS.map((key) => {
        // Contracts §171.5: the checks-asked line says two counts and is left out at none asked.
        if (key === "checks_asked" && counts.checks_asked === 0) return null;
        // Contracts §172.4: the washdowns line is left out at none.
        if (key === "washdowns" && counts.washdowns === 0) return null;
        const line = i18n._({
          ...DIGEST_LINES[key],
          values: { n: counts[key], asked: counts.checks_asked, missed: counts.checks_missed },
        });
        const to = links?.[key];
        return (
          <li key={key} data-count={key}>
            {to && counts[key] > 0 ? (
              <Link to={to} onClick={onOpen}>
                {line}
              </Link>
            ) : (
              <span className="ui-muted">{line}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
