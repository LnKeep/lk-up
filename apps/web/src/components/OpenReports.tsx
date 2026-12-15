// "I see it too" (contracts §39; owner 2026-09-27, docs/QR_SCENARIOS.md). Two shapes of the same
// idea, one per side of the matrix:
// - `AlreadyReported`: technicians and up see the machine's open requests from the replica
//   ("Already reported:" rows) and add themselves with **I see it too** — a `comment` on that
//   request (an optional note, a photo through `useAttach`) and no new request.
// - `OpenReportsLine`: an operator never receives another person's request (plan 4.3 item 11),
//   so online the line asks `GET /api/assets/:id/open-reports` for a count and the age of the
//   newest, and **I see it too** posts `…/ack`; the server writes the comment in their name.
//   Offline, or when the count cannot be fetched, the line says so and only Report a problem shows.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { canWrite, readsLikeTechnician, roleAt } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input, Textarea } from "@lkup/ui";
import { type FormEvent, useEffect, useId, useState } from "react";
import { Link } from "react-router";
import { useAttach } from "../lib/blobs.ts";
import {
  ackOpenReports,
  fetchOpenReports,
  type OpenReports,
  OpenReportsError,
  openRequestsOf,
  seenTooBody,
} from "../lib/open-reports.ts";
import {
  formatAge,
  RequestStatusBadge,
  requestStatusOf,
  useReporterName,
} from "../lib/requests.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";

/** The optional note of an "I see it too" (the same bound as a downtime note, §29). */
export const SEEN_TOO_NOTE_MAX = 2_000;

export interface AlreadyReportedProps {
  /** The machine; `requests` narrows the list (a location's open requests, §39). */
  assetId?: string;
  requests?: readonly EditableState[];
  /** How many rows to show; the rest are behind `allTo`. */
  limit?: number;
  allTo?: string;
  /** The heading; default "Already reported". */
  title?: string;
  testId?: string;
}

/**
 * The open requests a technician, manager or admin sees inline, each with **I see it too**.
 * Renders nothing for an operator (they get the count line) and when nothing is open.
 */
export function AlreadyReported({
  assetId,
  requests,
  limit,
  allTo,
  title,
  testId = "already-reported",
}: AlreadyReportedProps) {
  const { t, i18n } = useLingui();
  const actor = useActor();
  const live = useLive("request");
  const reporter = useReporterName();
  const now = Date.now();
  if (!actor) return null;
  // Contracts §68.2: the requests of the sites where the person reads like a technician (an
  // operator's site gives them the count line instead).
  const reads = (r: EditableState) => readsLikeTechnician(roleAt(actor, r.fields.site_id));
  const open = (requests ?? (assetId ? openRequestsOf(live, assetId) : [])).filter(reads);
  if (open.length === 0) return null;
  const shown = limit === undefined ? open : open.slice(0, limit);
  return (
    <section className="seen" aria-labelledby={`${testId}-title`} data-testid={testId}>
      <div className="home-sec__head">
        <h2 id={`${testId}-title`} className="home-sec__title">
          {title ?? t`Already reported`}
        </h2>
        <span className="ui-mono home-sec__count">{open.length}</span>
        {allTo && open.length > shown.length ? (
          <Link to={allTo} className="home-sec__all">
            {t`All`}
          </Link>
        ) : null}
      </div>
      <ul className="home-list seen__list">
        {shown.map((r) => (
          <li key={r.entity_id} className="home-row" data-testid={`${testId}-row`}>
            <div className="home-row__body">
              <span className="home-row__line">
                {fieldString(r, "number") ? (
                  <span className="ui-mono home-row__number">{fieldString(r, "number")}</span>
                ) : null}
                <Link to={`/requests/${r.entity_id}`} className="home-row__title home-row__name">
                  {fieldString(r, "title") ?? ""}
                </Link>
              </span>
              <span className="home-row__meta">
                <RequestStatusBadge status={requestStatusOf(r)} />
                <span>
                  {reporter(r)} · {formatAge(Number(r.fields.created_at), now, i18n.locale)}
                </span>
              </span>
              {/* Contracts §68.1: a viewer adds no comment, «I see it too» included. */}
              {canWrite(
                actor,
                "comment",
                "append",
                {
                  entity: "request",
                  entity_id: r.entity_id,
                },
                undefined,
                { parent: () => ({ id: r.entity_id, ...r.fields }) },
              ).ok ? (
                <SeenTooForm request={r} />
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** One request's "I see it too": the button, then the small form, then "Added to REQ-12". */
function SeenTooForm({ request }: { request: EditableState }) {
  const { t } = useLingui();
  const sync = useSync();
  const attach = useAttach();
  const ids = { note: useId(), photo: useId() };
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [photo, setPhoto] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const number = fieldString(request, "number");

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "comment",
        kind: "append",
        payload: {
          entity: "request",
          entity_id: request.entity_id,
          body: seenTooBody(t`I see it too`, note),
        },
      });
      if (photo) {
        await attach({
          entity: "request",
          entity_id: request.entity_id,
          kind: "photo",
          file: photo,
        });
      }
      setDone(true);
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <p className="seen__done" role="status" data-testid="see-it-too-done">
        <AddedTo number={number} />
      </p>
    );
  }
  if (!open) {
    return (
      <div className="seen__actions">
        <Button size="sm" onClick={() => setOpen(true)} data-testid="see-it-too">
          <Trans>I see it too</Trans>
        </Button>
      </div>
    );
  }
  return (
    <form
      className="seen__form"
      onSubmit={(e) => void onSubmit(e)}
      noValidate
      aria-label={t`I see it too`}
      data-testid="see-it-too-form"
    >
      <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`}>
        <Textarea
          id={ids.note}
          rows={2}
          value={note}
          maxLength={SEEN_TOO_NOTE_MAX}
          disabled={busy}
          placeholder={t`What you see`}
          onChange={(e) => setNote(e.target.value)}
        />
      </Field>
      <Field label={t`Photo`} htmlFor={ids.photo} optional={t`optional`}>
        <Input
          id={ids.photo}
          type="file"
          accept="image/*"
          capture="environment"
          disabled={busy}
          onChange={(e) => setPhoto(e.target.files?.[0] ?? null)}
        />
      </Field>
      <div className="wo__buttons">
        <Button type="submit" variant="primary" size="sm" disabled={busy}>
          <Trans>Add me to this report</Trans>
        </Button>
        <Button size="sm" disabled={busy} onClick={() => setOpen(false)}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </form>
  );
}

/** "Added to REQ-12", or the bare sentence while the request has no number yet. */
function AddedTo({ number }: { number: string | null }) {
  const { t } = useLingui();
  return <>{number ? t`Added to ${number}` : t`Added to the report`}</>;
}

type Line =
  | { state: "checking" }
  | { state: "unavailable" }
  | { state: "ok"; reports: OpenReports };

/**
 * The operator's count line after a scan: "2 open reports on this machine · newest 40 min ago"
 * with **I see it too**, or the neutral line when the count cannot be fetched (offline).
 */
export function OpenReportsLine({ assetId }: { assetId: string }) {
  const { t, i18n } = useLingui();
  const noteId = useId();
  const [line, setLine] = useState<Line>({ state: "checking" });
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  /** After a successful ack: the number of the request the server commented on ("" = unnumbered). */
  const [added, setAdded] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  // `attempt` re-runs the check after "closed meanwhile": the machine may have another open report.
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is a re-trigger, not an input
  useEffect(() => {
    let cancelled = false;
    setLine({ state: "checking" });
    if (globalThis.navigator?.onLine === false) {
      setLine({ state: "unavailable" });
      return;
    }
    fetchOpenReports(assetId).then(
      (reports) => {
        if (!cancelled) setLine({ state: "ok", reports });
      },
      () => {
        if (!cancelled) setLine({ state: "unavailable" });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [assetId, attempt]);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await ackOpenReports(assetId, note);
      setAdded(res.request_number ?? "");
      setOpen(false);
    } catch (e) {
      if (e instanceof OpenReportsError && e.code === "no_open_report") {
        setError(t`That report was closed meanwhile.`);
        setAttempt((n) => n + 1);
      } else if (e instanceof OpenReportsError && e.status === 429) {
        setError(t`Too many attempts. Try again in a few minutes.`);
      } else {
        setError(t`Could not add you to the report. Check the connection and try again.`);
      }
    } finally {
      setBusy(false);
    }
  }

  const now = Date.now();
  return (
    <div className="seen seen--line" data-testid="open-reports" data-state={line.state}>
      <p className="seen__line" data-testid="open-reports-line" aria-live="polite">
        {line.state === "checking" ? (
          <span className="ui-muted">
            <Trans>Checking for open reports…</Trans>
          </span>
        ) : line.state === "unavailable" ? (
          <span className="ui-muted">
            <Trans>Could not check for open reports.</Trans>
          </span>
        ) : line.reports.count === 0 ? (
          <span className="ui-muted">
            <Trans>No open reports on this machine.</Trans>
          </span>
        ) : (
          <>
            <span className="seen__count">
              <Plural
                value={line.reports.count}
                one="# open report on this machine"
                other="# open reports on this machine"
              />
            </span>
            {line.reports.newest_at !== null ? (
              <span className="ui-muted">
                {" · "}
                <Trans>newest {formatAge(line.reports.newest_at, now, i18n.locale)}</Trans>
              </span>
            ) : null}
          </>
        )}
      </p>
      {line.state === "ok" && line.reports.count > 0 && added === null && !open ? (
        <div className="seen__actions">
          <Button size="sm" onClick={() => setOpen(true)} data-testid="see-it-too">
            <Trans>I see it too</Trans>
          </Button>
        </div>
      ) : null}
      {open && added === null ? (
        <form
          className="seen__form"
          onSubmit={(e) => void onSubmit(e)}
          noValidate
          aria-label={t`I see it too`}
          data-testid="see-it-too-form"
        >
          <Field label={t`Note`} htmlFor={noteId} optional={t`optional`}>
            <Textarea
              id={noteId}
              rows={2}
              value={note}
              maxLength={SEEN_TOO_NOTE_MAX}
              disabled={busy}
              placeholder={t`What you see`}
              onChange={(e) => setNote(e.target.value)}
            />
          </Field>
          <div className="wo__buttons">
            <Button type="submit" variant="primary" size="sm" disabled={busy}>
              <Trans>Add me to this report</Trans>
            </Button>
            <Button size="sm" disabled={busy} onClick={() => setOpen(false)}>
              <Trans>Cancel</Trans>
            </Button>
          </div>
        </form>
      ) : null}
      {added !== null ? (
        <p className="seen__done" role="status" data-testid="see-it-too-done">
          <AddedTo number={added === "" ? null : added} />
        </p>
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
