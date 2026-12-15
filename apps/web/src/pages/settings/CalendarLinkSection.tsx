// The «Calendar link» section of Settings → My notifications (contracts §158.8): the person's own
// subscribe address for a calendar app — their assigned open work orders and planned PM for the next
// 90 days, as all-day items. The address holds a secret that the server keeps only as a hash, so it
// is shown exactly once, right after **Create calendar link** (or **Make a new link**, which stops
// the old one), with **Copy**; the section afterwards shows only whether the link works and when it
// was made and last read. **Turn off the link** ends it. All of it needs the server (nothing is in
// the replica), so offline the section says so.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, Field, Input, StatusBadge } from "@lkup/ui";
import { useCallback, useEffect, useId, useState } from "react";
import { type CalendarLinkIssued, type CalendarLinkState, useAdminApi } from "../../lib/admin.ts";
import { useOnline } from "../../lib/doc-open.ts";
import { useSync } from "../../sync/context.tsx";
import { isSyncError } from "../../sync/transport.ts";
import { copyText } from "./ApiMcpBlock.tsx";
import { formatDateTime } from "./shared.tsx";

export function CalendarLinkSection() {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const online = useOnline();
  const sync = useSync();
  const urlId = useId();
  const [state, setState] = useState<CalendarLinkState | null>(null);
  const [issued, setIssued] = useState<CalendarLinkIssued | null>(null);
  const [confirm, setConfirm] = useState<"renew" | "off" | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A server older than this build does not know the route: the section is left out, not an error.
  const [unknown, setUnknown] = useState(false);

  const problem = useCallback(
    (e: unknown): string => {
      if (isSyncError(e) && e.code === "forbidden") {
        return t`A shared tablet has no calendar of its own. Sign in with your own account.`;
      }
      if (isSyncError(e) && e.code === "rate_limited") {
        return t`Too many new links in a short time. Wait a few minutes and try again.`;
      }
      if (isSyncError(e) && e.code === "person_not_eligible") {
        return t`Your account has no role yet, so it has no calendar link.`;
      }
      return t`Could not reach the server. Check the connection and try again.`;
    },
    [t],
  );

  const load = useCallback(async () => {
    try {
      setState(await api.calendarLink());
    } catch (e) {
      if (isSyncError(e) && e.status === 404) setUnknown(true);
      else setError(problem(e));
    }
  }, [api, problem]);

  useEffect(() => {
    if (online && sync.signedIn) void load();
  }, [online, sync.signedIn, load]);

  async function create(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      setIssued(await api.issueCalendarLink());
      setConfirm(null);
      await load();
    } catch (e) {
      setConfirm(null);
      setError(problem(e));
    } finally {
      setBusy(false);
    }
  }

  async function turnOff(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.revokeCalendarLink();
      setIssued(null);
      setConfirm(null);
      await load();
    } catch (e) {
      setConfirm(null);
      setError(problem(e));
    } finally {
      setBusy(false);
    }
  }

  if (unknown) return null;

  return (
    <section
      className="settings__section"
      aria-labelledby="my-calendar-title"
      data-testid="calendar-link"
    >
      <div className="settings__section-head">
        <h2 id="my-calendar-title" className="settings__title">
          <Trans>Calendar link</Trans>
        </h2>
        {state?.active ? (
          <StatusBadge tone="run" data-testid="calendar-link-on">
            {t`Active`}
          </StatusBadge>
        ) : null}
      </div>
      {error ? (
        <p className="ui-field__error settings__note" role="alert">
          {error}
        </p>
      ) : null}
      {!online ? (
        <p className="ui-muted settings__note" role="status" data-testid="calendar-link-offline">
          <Trans>The calendar link needs the server.</Trans>
        </p>
      ) : state === null ? (
        error ? null : (
          <p className="ui-muted" aria-live="polite">
            <Trans>Loading…</Trans>
          </p>
        )
      ) : (
        <div className="settings__panel">
          <p className="settings__note">
            <Trans>
              Subscribe to your own work in a calendar app: the work orders assigned to you and your
              planned preventive maintenance for the next 90 days, as all-day items. Anyone who has
              the address can read that list, so keep it to yourself.
            </Trans>
          </p>
          {issued ? (
            <div data-testid="calendar-link-issued">
              <Field
                label={t`Your calendar address`}
                htmlFor={urlId}
                hint={t`Shown once. Paste it into your calendar app's “subscribe to calendar” (from a URL). Make a new link if you lose it.`}
              >
                <Input
                  id={urlId}
                  readOnly
                  value={issued.url}
                  onFocus={(e) => e.currentTarget.select()}
                  data-testid="calendar-link-url"
                />
              </Field>
              <p>
                <Button
                  variant="primary"
                  onClick={() => void copyText(issued.url).then(setCopied)}
                  data-testid="calendar-link-copy"
                >
                  {copied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
                </Button>{" "}
                <Button onClick={() => setIssued(null)} data-testid="calendar-link-done">
                  <Trans>Done</Trans>
                </Button>
              </p>
            </div>
          ) : null}
          {state.active ? (
            <>
              <p className="settings__note" data-testid="calendar-link-state">
                {state.created_at !== null && state.last_used_at !== null
                  ? t`On since ${formatDateTime(state.created_at, i18n.locale)}. Last read ${formatDateTime(state.last_used_at, i18n.locale)}.`
                  : state.created_at !== null
                    ? t`On since ${formatDateTime(state.created_at, i18n.locale)}. Not read by a calendar yet.`
                    : t`The link is on.`}
              </p>
              <p className="ui-muted">
                <Trans>
                  For safety the address is not shown again. Make a new link to get one; the old
                  link stops working.
                </Trans>
              </p>
              <p>
                <Button
                  disabled={busy}
                  onClick={() => setConfirm("renew")}
                  data-testid="calendar-link-renew"
                >
                  <Trans>Make a new link</Trans>
                </Button>{" "}
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() => setConfirm("off")}
                  data-testid="calendar-link-off"
                >
                  <Trans>Turn off the link</Trans>
                </Button>
              </p>
            </>
          ) : (
            <p>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => void create()}
                data-testid="calendar-link-create"
              >
                <Trans>Create calendar link</Trans>
              </Button>
            </p>
          )}
        </div>
      )}
      {confirm ? (
        <Dialog
          title={confirm === "renew" ? t`Make a new link?` : t`Turn off the link?`}
          closeLabel={t`Cancel`}
          onClose={() => setConfirm(null)}
          busy={busy}
          data-testid="calendar-link-confirm"
          actions={
            <>
              <Button
                variant={confirm === "renew" ? "primary" : "danger"}
                disabled={busy}
                onClick={() => void (confirm === "renew" ? create() : turnOff())}
                data-testid="calendar-link-confirm-yes"
              >
                {confirm === "renew" ? <Trans>Make a new link</Trans> : <Trans>Turn off</Trans>}
              </Button>
              <Button disabled={busy} onClick={() => setConfirm(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            {confirm === "renew" ? (
              <Trans>The calendar apps that use the old link stop updating.</Trans>
            ) : (
              <Trans>
                The calendar apps that use it stop updating. You can make a new link later.
              </Trans>
            )}
          </p>
        </Dialog>
      ) : null}
    </section>
  );
}
