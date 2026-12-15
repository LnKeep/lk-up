// `/settings/webhooks` (admin; contracts §116.14): where the server sends events — the ERP, Slack,
// Teams. A notice when the event reader was restored, cleaned up or is stuck, one row per webhook
// (address host, format, site, how many events, state, last success, how many wait) and Add webhook.
// The webhooks are server-only rows: the page works online, offline it says so.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, EmptyState, PageHeader } from "@lkup/ui";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { type AdminWebhook, useAdminApi, type WebhookReader } from "../../lib/admin.ts";
import { useOnline } from "../../lib/doc-open.ts";
import { useSync } from "../../sync/context.tsx";
import { fieldString, useLive } from "../../sync/replica.ts";
import { AdminGate, AdminTable, formatDateTime, useAdminErrorText } from "./shared.tsx";
import {
  EventCount,
  hostOf,
  SecretDialog,
  useFormatLabels,
  WebhookForm,
  WebhookStateBadge,
} from "./webhook-parts.tsx";
import "./webhooks.css";

/** How long a jump of the event reader stays on the page (contracts §116.14). */
const GAP_NOTICE_MS = 30 * 24 * 60 * 60 * 1000;

export function WebhooksPage() {
  return (
    <AdminGate>
      <WebhooksScreen />
    </AdminGate>
  );
}

/** What the reader tells the administrator, if anything: a jump within 30 days, or a stuck reader. */
export function ReaderNotice({ reader, now }: { reader: WebhookReader; now: number }) {
  const { t, i18n } = useLingui();
  const notes: Array<{ key: string; text: string }> = [];
  const gap = reader.gap;
  if (gap && now - gap.at <= GAP_NOTICE_MS) {
    const date = formatDateTime(gap.at, i18n.locale);
    const text =
      gap.reason === "restore"
        ? t`The server was restored from a snapshot on ${date}: webhooks and deliveries are as the snapshot held them; some events may not have been sent.`
        : gap.reason === "pruned"
          ? t`On ${date} the server cleaned up its history before every event was read; the events it removed were not sent.`
          : gap.reason === "cursor_ahead"
            ? t`On ${date} the event reader was found ahead of the server's history. Nothing was skipped.`
            : t`On ${date} the event reader could not find its place in the server's history; earlier events may not have been sent.`;
    notes.push({ key: `gap-${gap.reason}`, text });
  }
  if (reader.last_error) {
    const error = reader.last_error;
    notes.push({
      key: "error",
      text: t`Events are not being read: ${error}. They wait until this is fixed.`,
    });
  }
  return (
    <>
      {notes.map((n) => (
        <p
          key={n.key}
          className="settings__note webhooks__notice"
          role="status"
          data-testid={`webhook-notice-${n.key}`}
        >
          {n.text}
        </p>
      ))}
    </>
  );
}

function WebhooksScreen() {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const online = useOnline();
  const sync = useSync();
  const formats = useFormatLabels();
  const sites = useLive("site");
  const siteName = new Map(sites.map((s) => [s.entity_id, fieldString(s, "name") ?? ""]));
  const [webhooks, setWebhooks] = useState<AdminWebhook[] | null>(null);
  const [reader, setReader] = useState<WebhookReader | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [secret, setSecret] = useState<{ name: string; secret: string } | null>(null);

  const load = useCallback(async () => {
    if (!online) return;
    setError(null);
    try {
      const res = await api.listWebhooks();
      setWebhooks(res.webhooks);
      setReader(res.reader);
    } catch (e) {
      setError(describe(e));
    }
  }, [api, describe, online]);

  useEffect(() => {
    void load();
  }, [load]);

  const now = Date.now() + sync.clockOffsetMs;

  return (
    <>
      <PageHeader
        title={t`Webhooks`}
        description={t`Send events to your ERP, Slack or Teams.`}
        actions={
          <Button
            variant="primary"
            onClick={() => setAdding(true)}
            disabled={!online}
            data-testid="webhook-add"
          >
            <Trans>Add webhook</Trans>
          </Button>
        }
      />
      {!online ? (
        <p className="ui-muted settings__note" data-testid="webhooks-offline">
          <Trans>Webhooks are kept on the server: connect to see or change them.</Trans>
        </p>
      ) : null}
      {error ? (
        <p className="ui-field__error settings__note" role="alert">
          {error}
        </p>
      ) : null}
      {reader ? <ReaderNotice reader={reader} now={now} /> : null}
      {webhooks ? (
        <AdminTable
          caption={t`Webhooks`}
          rows={webhooks}
          rowKey={(w) => w.id}
          empty={
            <EmptyState
              title={<Trans>No webhooks yet</Trans>}
              description={
                <Trans>
                  A webhook posts an event to an address of yours when something happens: a work
                  order is made or done, a part runs low, a machine stops.
                </Trans>
              }
            />
          }
          columns={[
            {
              key: "name",
              header: t`Name`,
              render: (w) => (
                <Link to={`/settings/webhooks/${w.id}`} data-testid="webhook-row">
                  {w.name}
                </Link>
              ),
            },
            {
              key: "url",
              header: t`Address`,
              mono: true,
              render: (w) => hostOf(w.url),
            },
            { key: "format", header: t`Format`, render: (w) => formats[w.format] },
            {
              key: "site",
              header: t`Site`,
              render: (w) => (w.site_id ? (siteName.get(w.site_id) ?? "—") : t`All sites`),
            },
            {
              key: "events",
              header: t`Events`,
              render: (w) => <EventCount n={w.kinds.length} />,
            },
            {
              key: "state",
              header: t`State`,
              phone: "meta",
              render: (w) => <WebhookStateBadge webhook={w} />,
            },
            {
              key: "success",
              header: t`Last success`,
              render: (w) => formatDateTime(w.last_success_at, i18n.locale),
            },
            {
              key: "waiting",
              header: t`Waiting`,
              render: (w) =>
                w.pending > 0 ? (
                  <span data-testid="webhook-waiting">
                    <Trans>{w.pending} waiting</Trans>
                  </span>
                ) : (
                  "—"
                ),
            },
          ]}
        />
      ) : null}
      {adding ? (
        <WebhookForm
          webhook={null}
          onClose={() => setAdding(false)}
          onSaved={(webhook, newSecret) => {
            setAdding(false);
            if (newSecret) setSecret({ name: webhook.name, secret: newSecret });
            void load();
          }}
        />
      ) : null}
      {secret ? (
        <SecretDialog name={secret.name} secret={secret.secret} onClose={() => setSecret(null)} />
      ) : null}
    </>
  );
}
