// `/s/:token` (contracts §107.4, §107.6): the requester's «Did it help?» — opened from the mail in
// any browser, without an account. The org's name, «Request REQ-12», its title, «The work order
// WO-34 was marked done on …», then **Yes, it helped** / **No, it did not** (for No a note and
// **Send**), and the thanks. One answer per link: a second one, or a reload after the answer, shows
// the thanks only. A link that ended or never was shows one plain sentence. Nothing is kept on the
// device (no session, no replica, no storage).

import "../components/request-survey.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, Textarea } from "@lkup/ui";
import { useCallback, useEffect, useId, useState } from "react";
import { useParams } from "react-router";
import { SURVEY_NOTE_MAX } from "../lib/request-survey.ts";
import { answerSurvey, fetchSurveyView, SurveyError, type SurveyView } from "../lib/survey-link.ts";

type Phase =
  | { kind: "loading" }
  | { kind: "ready"; view: SurveyView }
  | { kind: "thanks"; helped: boolean; already: boolean }
  | { kind: "inactive" }
  | { kind: "limited" }
  | { kind: "unreachable" };

export function SurveyPage() {
  const { token = "" } = useParams();
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });

  const fail = useCallback((e: unknown) => {
    if (e instanceof SurveyError && e.code === "link_inactive") setPhase({ kind: "inactive" });
    else if (e instanceof SurveyError && e.code === "too_many_attempts") {
      setPhase({ kind: "limited" });
    } else setPhase({ kind: "unreachable" });
  }, []);

  useEffect(() => {
    let live = true;
    fetchSurveyView(token).then(
      (view) => {
        if (!live) return;
        setPhase(
          view.answered
            ? { kind: "thanks", helped: view.answered.helped, already: true }
            : { kind: "ready", view },
        );
      },
      (e: unknown) => {
        if (live) fail(e);
      },
    );
    return () => {
      live = false;
    };
  }, [token, fail]);

  if (phase.kind === "loading") {
    return (
      <p className="ui-muted" aria-live="polite">
        <Trans>Loading…</Trans>
      </p>
    );
  }
  if (phase.kind === "inactive") {
    return (
      <div className="survey" data-testid="survey-inactive">
        <h1 className="ui-headline">
          <Trans>This link is no longer active.</Trans>
        </h1>
      </div>
    );
  }
  if (phase.kind === "limited") {
    return (
      <div className="survey" role="alert" data-testid="survey-limited">
        <p className="report__lead">
          <Trans>
            Too many tries from this network. Wait a few minutes and open the link again.
          </Trans>
        </p>
      </div>
    );
  }
  if (phase.kind === "unreachable") {
    return (
      <div className="survey" role="alert" data-testid="survey-unreachable">
        <p className="report__lead">
          <Trans>Could not reach the plant's server. Check the connection and try again.</Trans>
        </p>
      </div>
    );
  }
  if (phase.kind === "thanks") {
    return (
      <div className="survey" data-testid="survey-thanks" data-helped={String(phase.helped)}>
        <h1 className="ui-headline">
          {phase.already ? (
            <Trans>Thank you, you answered already.</Trans>
          ) : phase.helped ? (
            <Trans>Thank you for telling us.</Trans>
          ) : (
            <Trans>Thank you. Maintenance will look at it again.</Trans>
          )}
        </h1>
      </div>
    );
  }
  return (
    <SurveyForm
      token={token}
      view={phase.view}
      onDone={(helped, already) => setPhase({ kind: "thanks", helped, already })}
      onFail={fail}
    />
  );
}

function SurveyForm({
  token,
  view,
  onDone,
  onFail,
}: {
  token: string;
  view: SurveyView;
  onDone: (helped: boolean, already: boolean) => void;
  onFail: (e: unknown) => void;
}) {
  const { t, i18n } = useLingui();
  const noteId = useId();
  const [saying, setSaying] = useState<"no" | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const number = view.request.number ?? "";
  const wo = view.work_order.number ?? "";
  const date =
    view.work_order.done_at === null
      ? null
      : new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium" }).format(
          view.work_order.done_at,
        );

  async function send(helped: boolean): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await answerSurvey(token, helped, helped ? "" : note);
      onDone(helped, false);
    } catch (e) {
      if (e instanceof SurveyError && e.code === "already_answered") onDone(helped, true);
      else if (e instanceof SurveyError && (e.code === "invalid" || e.code === "refused")) {
        setError(t`That was not accepted. Try again, or tell maintenance in person.`);
      } else if (e instanceof SurveyError && e.code === "network") {
        setError(t`Could not reach the plant's server. Check the connection and try again.`);
      } else onFail(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="survey" data-testid="survey">
      <header className="survey__head">
        {view.org_name ? <p className="ui-muted">{view.org_name}</p> : null}
        <p className="ui-mono">{t`Request ${number}`}</p>
        <h1 className="ui-headline" data-testid="survey-title">
          {view.request.title}
        </h1>
        <p className="report__lead">
          {date
            ? t`The work order ${wo} was marked done on ${date}.`
            : t`The work order ${wo} was marked done.`}
        </p>
      </header>
      <section className="request-survey" aria-label={t`Did it help?`}>
        <p className="request-survey__question">
          <Trans>Did it help?</Trans>
        </p>
        {saying === "no" ? (
          <>
            <Field label={t`What is still wrong?`} htmlFor={noteId} optional={t`optional`}>
              <Textarea
                id={noteId}
                value={note}
                maxLength={SURVEY_NOTE_MAX}
                rows={4}
                disabled={busy}
                data-testid="survey-note"
                onChange={(e) => setNote(e.target.value)}
              />
            </Field>
            <div className="request-survey__actions">
              <Button
                variant="primary"
                disabled={busy}
                data-testid="survey-send"
                onClick={() => void send(false)}
              >
                <Trans>Send</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setSaying(null)}>
                <Trans>Back</Trans>
              </Button>
            </div>
          </>
        ) : (
          <div className="request-survey__actions">
            <Button
              variant="primary"
              disabled={busy}
              data-testid="survey-yes"
              onClick={() => void send(true)}
            >
              <Trans>Yes, it helped</Trans>
            </Button>
            <Button disabled={busy} data-testid="survey-no" onClick={() => setSaying("no")}>
              <Trans context="survey">No, it did not</Trans>
            </Button>
          </div>
        )}
        {error ? (
          <p className="ui-field__error" role="alert">
            {error}
          </p>
        ) : null}
      </section>
    </div>
  );
}
