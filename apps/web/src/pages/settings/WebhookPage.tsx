// `/settings/webhooks/:id` (admin; contracts §116.14): one webhook — its settings, «Send a test
// event», Pause / Resume (with a choice for the events that waited), Rotate secret, Edit, Delete —
// and its delivery log: newest first, filtered by state, each row opens the body that was sent with
// «Send again»; «Send the failed again» for all of them. Online only.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { WebhookDeliveryStatus } from "@lkup/schema";
import { Button, Dialog, EmptyState, PageHeader, StatusBadge } from "@lkup/ui";
import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router";
import {
  type AdminWebhook,
  type AdminWebhookDelivery,
  useAdminApi,
  type WebhookReader,
} from "../../lib/admin.ts";
import { useOnline } from "../../lib/doc-open.ts";
import { useSync } from "../../sync/context.tsx";
import { fieldString, useLive } from "../../sync/replica.ts";
import { AdminGate, formatDateTime, useAdminErrorText } from "./shared.tsx";
import { ReaderNotice } from "./WebhooksPage.tsx";
import {
  SecretDialog,
  useDeliveryStatus,
  useFormatLabels,
  useKindLabels,
  WebhookForm,
  WebhookStateBadge,
} from "./webhook-parts.tsx";
import "./webhooks.css";

type Filter = "all" | WebhookDeliveryStatus;
type Dialogs = "edit" | "rotate" | "delete" | "resume" | null;

export function WebhookPage() {
  return (
    <AdminGate>
      <WebhookScreen />
    </AdminGate>
  );
}

function WebhookScreen() {
  const { id = "" } = useParams();
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const online = useOnline();
  const sync = useSync();
  const kindLabels = useKindLabels();
  const formats = useFormatLabels();
  const statuses = useDeliveryStatus();
  const sites = useLive("site");
  const people = useLive("person");
  const [webhook, setWebhook] = useState<AdminWebhook | null>(null);
  const [reader, setReader] = useState<WebhookReader | null>(null);
  const [missing, setMissing] = useState(false);
  const [deliveries, setDeliveries] = useState<AdminWebhookDelivery[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<Dialogs>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [test, setTest] = useState<AdminWebhookDelivery | null>(null);
  const [opened, setOpened] = useState<{ id: string; body: string } | null>(null);
  const [gone, setGone] = useState(false);

  const loadDeliveries = useCallback(
    async (more: string | null, which: Filter) => {
      const res = await api.listWebhookDeliveries(id, {
        status: which === "all" ? undefined : which,
        before: more,
      });
      setDeliveries((old) => (more ? [...old, ...res.deliveries] : res.deliveries));
      setNext(res.next);
    },
    [api, id],
  );

  const reload = useCallback(
    async (which: Filter = filter) => {
      if (!online) return;
      setError(null);
      try {
        const res = await api.listWebhooks();
        const found = res.webhooks.find((w) => w.id === id) ?? null;
        setReader(res.reader);
        setWebhook(found);
        setMissing(found === null);
        if (found) await loadDeliveries(null, which);
      } catch (e) {
        setError(describe(e));
      }
    },
    [api, describe, filter, id, loadDeliveries, online],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: loads on arrival and when the connection returns
  useEffect(() => {
    void reload();
  }, [id, online]);

  const siteName = (siteId: string | null): string =>
    siteId
      ? (fieldString(
          sites.find((s) => s.entity_id === siteId),
          "name",
        ) ?? "—")
      : t`All sites`;
  const personName = (personId: string): string =>
    fieldString(
      people.find((p) => p.entity_id === personId),
      "name",
    ) ?? "—";

  /** One change of the webhook: busy while it runs, its words if it fails, the page reloaded after. */
  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  const sendTest = (): Promise<void> =>
    run(async () => {
      setTest(null);
      setTest(await api.testWebhook(id));
      await reload();
    });

  const pause = (): Promise<void> =>
    run(async () => {
      setWebhook(await api.pauseWebhook(id));
      await reload();
    });

  const resume = (waiting: "send" | "skip"): Promise<void> =>
    run(async () => {
      setDialog(null);
      setWebhook(await api.resumeWebhook(id, waiting));
      await reload();
    });

  const rotate = (): Promise<void> =>
    run(async () => {
      const res = await api.rotateWebhookSecret(id);
      setDialog(null);
      setWebhook(res.webhook);
      setSecret(res.secret);
    });

  const remove = (): Promise<void> =>
    run(async () => {
      await api.deleteWebhook(id);
      setDialog(null);
      setGone(true);
    });

  const sendAgain = (delivery: AdminWebhookDelivery): Promise<void> =>
    run(async () => {
      await api.redeliverWebhook(id, delivery.id);
      setOpened(null);
      await reload();
    });

  const sendFailedAgain = (): Promise<void> =>
    run(async () => {
      await api.redeliverFailedWebhooks(id);
      await reload();
    });

  const open = (delivery: AdminWebhookDelivery): Promise<void> => {
    if (opened?.id === delivery.id) {
      setOpened(null);
      return Promise.resolve();
    }
    return run(async () => {
      const res = await api.getWebhookDelivery(id, delivery.id);
      setOpened({ id: delivery.id, body: prettyBody(res.body) });
    });
  };

  const changeFilter = (which: Filter): void => {
    setFilter(which);
    setOpened(null);
    void run(() => loadDeliveries(null, which));
  };

  if (gone) {
    return (
      <>
        <PageHeader title={t`Webhook deleted`} />
      </>
    );
  }

  if (!webhook) {
    return (
      <>
        <PageHeader title={t`Webhook`} />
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
        {missing ? (
          <EmptyState
            title={<Trans>Webhook not found</Trans>}
            description={<Trans>It may have been deleted.</Trans>}
          />
        ) : null}
      </>
    );
  }

  const filters: Array<[Filter, string]> = [
    ["all", t`All`],
    ["pending", t`Waiting`],
    ["delivered", t`Delivered`],
    ["failed", t`Failed`],
    ["skipped", t`Skipped`],
  ];
  const now = Date.now() + sync.clockOffsetMs;

  return (
    <>
      <PageHeader title={webhook.name} actions={<WebhookStateBadge webhook={webhook} />} />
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
      {!webhook.active && webhook.paused_reason === "failing" ? (
        <p className="settings__note" role="status" data-testid="webhook-paused-note">
          <Trans>
            It paused itself after {webhook.failures} events in a row could not be delivered. Events
            since then are kept and wait for you to resume it.
          </Trans>
        </p>
      ) : null}

      <section className="settings__section" aria-labelledby="webhook-detail-title">
        <h2 id="webhook-detail-title" className="settings__title">
          <Trans>Settings</Trans>
        </h2>
        <dl className="webhooks__facts" data-testid="webhook-facts">
          <dt>
            <Trans>Address</Trans>
          </dt>
          <dd className="ui-mono webhooks__url">{webhook.url}</dd>
          <dt>
            <Trans>Format</Trans>
          </dt>
          <dd>{formats[webhook.format]}</dd>
          <dt>
            <Trans>Site</Trans>
          </dt>
          <dd>{siteName(webhook.site_id)}</dd>
          <dt>
            <Trans>Language</Trans>
          </dt>
          <dd>
            {webhook.locale === "en"
              ? "English"
              : webhook.locale === "es"
                ? "Español"
                : t`The site's language`}
          </dd>
          <dt>
            <Trans>Events</Trans>
          </dt>
          <dd>{webhook.kinds.map((k) => kindLabels[k]).join(" · ")}</dd>
          <dt>
            <Trans>Secret</Trans>
          </dt>
          <dd>
            <span className="ui-mono" data-testid="webhook-secret-hint">
              {webhook.secret_hint}
            </span>
            {webhook.secret_rotated_at ? (
              <>
                {" "}
                <Trans>replaced {formatDateTime(webhook.secret_rotated_at, i18n.locale)}</Trans>
              </>
            ) : null}
          </dd>
          <dt>
            <Trans>Added</Trans>
          </dt>
          <dd>
            <Trans>
              by {personName(webhook.created_by)} on{" "}
              {formatDateTime(webhook.created_at, i18n.locale)}
            </Trans>
          </dd>
        </dl>
        <div className="webhooks__actions">
          <Button
            onClick={() => void sendTest()}
            disabled={busy || !online}
            data-testid="webhook-test"
          >
            <Trans>Send a test event</Trans>
          </Button>
          {webhook.active ? (
            <Button
              onClick={() => void pause()}
              disabled={busy || !online}
              data-testid="webhook-pause"
            >
              <Trans>Pause</Trans>
            </Button>
          ) : (
            <Button
              onClick={() => (webhook.pending > 0 ? setDialog("resume") : void resume("send"))}
              disabled={busy || !online}
              data-testid="webhook-resume"
            >
              <Trans>Resume</Trans>
            </Button>
          )}
          <Button
            onClick={() => setDialog("rotate")}
            disabled={busy || !online}
            data-testid="webhook-rotate"
          >
            <Trans>Rotate secret</Trans>
          </Button>
          <Button
            onClick={() => setDialog("edit")}
            disabled={busy || !online}
            data-testid="webhook-edit"
          >
            <Trans>Edit</Trans>
          </Button>
          <Button
            variant="danger"
            onClick={() => setDialog("delete")}
            disabled={busy || !online}
            data-testid="webhook-delete"
          >
            <Trans>Delete</Trans>
          </Button>
        </div>
        {test ? (
          <p className="settings__note" role="status" data-testid="webhook-test-result">
            {test.status === "delivered" ? (
              <Trans>
                Delivered · {test.response_code} · {test.duration_ms ?? 0} ms
              </Trans>
            ) : (
              <Trans>Failed: {test.error ?? "?"}</Trans>
            )}
          </p>
        ) : null}
      </section>

      <section className="settings__section" aria-labelledby="webhook-log-title">
        <div className="settings__section-head">
          <h2 id="webhook-log-title" className="settings__title">
            <Trans>Deliveries</Trans>
          </h2>
          {webhook.failed_30d > 0 ? (
            <Button
              onClick={() => void sendFailedAgain()}
              disabled={busy || !online || !webhook.active}
              data-testid="webhook-redeliver-failed"
            >
              <Trans>Send the failed again ({webhook.failed_30d})</Trans>
            </Button>
          ) : null}
        </div>
        <fieldset className="webhooks__filters">
          <legend className="ui-visually-hidden">{t`Show`}</legend>
          {filters.map(([value, label]) => (
            <Button
              key={value}
              size="sm"
              variant={filter === value ? "primary" : "secondary"}
              aria-pressed={filter === value}
              onClick={() => changeFilter(value)}
              disabled={busy}
              data-filter={value}
            >
              {label}
            </Button>
          ))}
        </fieldset>
        {deliveries.length === 0 ? (
          <p className="ui-muted settings__note" data-testid="webhook-log-empty">
            <Trans>Nothing here yet.</Trans>
          </p>
        ) : (
          <ul className="webhooks__log" data-testid="webhook-log">
            {deliveries.map((d) => {
              const [tone, label] = statuses[d.status];
              const label2 =
                d.kind === "webhook.test"
                  ? t`Test event`
                  : // Contracts §119.23: a delivery a rule asked for (`post_webhook`).
                    d.kind === "automation.fired"
                    ? t`Automation`
                    : (kindLabels[d.kind as keyof typeof kindLabels] ?? d.kind);
              return (
                <li key={d.id} className="webhooks__entry" data-testid="webhook-delivery">
                  <button
                    type="button"
                    className="webhooks__line"
                    aria-expanded={opened?.id === d.id}
                    onClick={() => void open(d)}
                  >
                    <span className="webhooks__when">
                      {formatDateTime(d.created_at, i18n.locale)}
                    </span>
                    <span className="webhooks__kind">{label2}</span>
                    {d.seq !== null ? <span className="ui-mono">#{d.seq}</span> : null}
                    <StatusBadge tone={tone} data-status={d.status}>
                      {label}
                    </StatusBadge>
                    <span className="ui-muted">
                      <Plural value={d.attempts} one="# attempt" other="# attempts" />
                    </span>
                    <span className="ui-mono">
                      {d.error ?? (d.response_code !== null ? String(d.response_code) : "")}
                    </span>
                    {d.status === "pending" && d.next_at ? (
                      <span className="ui-muted">
                        <Trans>next try {formatDateTime(d.next_at, i18n.locale)}</Trans>
                      </span>
                    ) : null}
                  </button>
                  {opened?.id === d.id ? (
                    <div className="webhooks__body" data-testid="webhook-delivery-body">
                      <pre className="ui-mono">{opened.body}</pre>
                      {!d.test ? (
                        <Button
                          onClick={() => void sendAgain(d)}
                          disabled={busy || !online || !webhook.active || d.status === "pending"}
                          data-testid="webhook-send-again"
                        >
                          <Trans>Send again</Trans>
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {next ? (
          <Button
            onClick={() => void run(() => loadDeliveries(next, filter))}
            disabled={busy}
            data-testid="webhook-load-more"
          >
            <Trans>Load more</Trans>
          </Button>
        ) : null}
      </section>

      {dialog === "edit" ? (
        <WebhookForm
          webhook={webhook}
          onClose={() => setDialog(null)}
          onSaved={(saved) => {
            setDialog(null);
            setWebhook(saved);
            void reload();
          }}
        />
      ) : null}
      {dialog === "rotate" ? (
        <Dialog
          title={t`Replace the secret of ${webhook.name}?`}
          closeLabel={t`Cancel`}
          onClose={() => setDialog(null)}
          busy={busy}
          data-testid="webhook-rotate-dialog"
          actions={
            <>
              <Button variant="primary" onClick={() => void rotate()} disabled={busy}>
                <Trans>Rotate secret</Trans>
              </Button>
              <Button onClick={() => setDialog(null)} disabled={busy}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              The old secret stops working at once: events from now on are signed with the new one,
              so update the receiver straight after.
            </Trans>
          </p>
        </Dialog>
      ) : null}
      {dialog === "delete" ? (
        <Dialog
          title={t`Delete ${webhook.name}?`}
          closeLabel={t`Cancel`}
          onClose={() => setDialog(null)}
          busy={busy}
          data-testid="webhook-delete-dialog"
          actions={
            <>
              <Button variant="danger" onClick={() => void remove()} disabled={busy}>
                <Trans>Delete</Trans>
              </Button>
              <Button onClick={() => setDialog(null)} disabled={busy}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              The webhook and its delivery log are deleted. Events that have not been sent are lost.
            </Trans>
          </p>
        </Dialog>
      ) : null}
      {dialog === "resume" ? (
        <Dialog
          title={t`Resume ${webhook.name}`}
          closeLabel={t`Cancel`}
          onClose={() => setDialog(null)}
          busy={busy}
          data-testid="webhook-resume-dialog"
          actions={
            <>
              <Button
                variant="primary"
                onClick={() => void resume("send")}
                disabled={busy}
                data-testid="webhook-resume-send"
              >
                <Plural
                  value={webhook.pending}
                  one="Send the # waiting event"
                  other="Send the # waiting events"
                />
              </Button>
              <Button
                onClick={() => void resume("skip")}
                disabled={busy}
                data-testid="webhook-resume-skip"
              >
                <Trans>Skip them</Trans>
              </Button>
              <Button onClick={() => setDialog(null)} disabled={busy}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              Events that happened while it was paused are kept. Send them now, or skip them and
              only send what happens from here on.
            </Trans>
          </p>
        </Dialog>
      ) : null}
      {secret ? (
        <SecretDialog name={webhook.name} secret={secret} onClose={() => setSecret(null)} />
      ) : null}
    </>
  );
}

/** A body as it was sent, indented to read; one that is not JSON is shown as it is. */
function prettyBody(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}
