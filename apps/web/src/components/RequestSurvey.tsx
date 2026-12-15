// The requester's «Did it help?» on the device (contracts §107.6): the card that asks the reporter
// — in the bell under the `wo_done` notice and on the request page — **Yes** / **No**, and for No
// a note and **Send**; one `sync.write` of a `request_feedback` append, offline like any write.
// After the answer the request page says what was answered (to the reporter and the site's
// managers, who read the answers) and names the follow-up a «No» opened; a follow-up request says
// which work order it comes from.

import "./request-survey.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { canWrite, roleAtLeast } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Textarea } from "@lkup/ui";
import { useId, useState } from "react";
import { Link } from "react-router";
import {
  answerOf,
  followUpsOf,
  SURVEY_NOTE_MAX,
  type SurveyPair,
  surveyAsk,
  surveyPairOf,
  useAnswerSurvey,
  useDoneNotice,
  useSurveyAnswers,
  useSurveyOn,
  useWorkOrderLookup,
} from "../lib/request-survey.ts";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useRoleAt } from "../sync/replica.ts";

/** The pair the signed-in person is asked about for `request`, or null (and only if they may answer). */
export function useSurveyAsk(request: EditableState | undefined): SurveyPair | null {
  const sync = useSync();
  const actor = useActor();
  const answers = useSurveyAnswers();
  const workOrderOf = useWorkOrderLookup();
  const doneNotice = useDoneNotice();
  const on = useSurveyOn();
  const pair = surveyAsk(request, workOrderOf, answers, sync.personId, on, doneNotice);
  if (!pair || !actor || !request) return null;
  const row = { ...pair, helped: true, via: "app", by: actor.person_id };
  const ctx = { parent: () => ({ id: request.entity_id, ...request.fields }) };
  return canWrite(actor, "request_feedback", "append", row, undefined, ctx).ok ? pair : null;
}

/** The words after an answer. */
export function SurveyThanks({ helped }: { helped: boolean }) {
  return (
    <p className="request-survey__thanks" role="status" data-testid="request-survey-thanks">
      {helped ? (
        <Trans>Thank you for telling us.</Trans>
      ) : (
        <Trans>Thank you. Maintenance will look at it again.</Trans>
      )}
    </p>
  );
}

/** «Did it help?» — Yes, or No with a note. `onAnswered` runs once the answer is written. */
export function SurveyAsk({
  pair,
  compact = false,
  onAnswered,
}: {
  pair: SurveyPair;
  compact?: boolean;
  onAnswered?: (helped: boolean) => void;
}) {
  const { t } = useLingui();
  const answer = useAnswerSurvey();
  const noteId = useId();
  const [saying, setSaying] = useState<"no" | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(helped: boolean): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await answer(pair, helped, helped ? "" : note);
      onAnswered?.(helped);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className={compact ? "request-survey request-survey--compact" : "request-survey"}
      aria-label={t`Did it help?`}
      data-testid="request-survey"
    >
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
              rows={3}
              disabled={busy}
              data-testid="request-survey-note"
              onChange={(e) => setNote(e.target.value)}
            />
          </Field>
          <div className="request-survey__actions">
            <Button
              variant="primary"
              disabled={busy}
              data-testid="request-survey-send"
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
            data-testid="request-survey-yes"
            onClick={() => void send(true)}
          >
            <Trans>Yes</Trans>
          </Button>
          <Button disabled={busy} data-testid="request-survey-no" onClick={() => setSaying("no")}>
            <Trans>No</Trans>
          </Button>
        </div>
      )}
      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/**
 * The request page's survey (contracts §107.6): the question for its reporter while open; the
 * answer once given (the reporter's own words, or «Requester's answer» for the site's managers),
 * with the follow-up a «No» opened.
 */
export function RequestSurveySection({ req }: { req: EditableState }) {
  const { t } = useLingui();
  const sync = useSync();
  const ask = useSurveyAsk(req);
  const answers = useSurveyAnswers();
  const workOrderOf = useWorkOrderLookup();
  const doneNotice = useDoneNotice();
  const requests = useLive("request");
  const role = useRoleAt(fieldString(req, "site_id"));
  if (ask) {
    return (
      <section className="wo__section" aria-labelledby="req-survey-title">
        <h2 id="req-survey-title" className="wo__section-title">
          <Trans>The work is done</Trans>
        </h2>
        <SurveyAsk pair={ask} />
      </section>
    );
  }
  const pair = surveyPairOf(req, workOrderOf, doneNotice);
  const answer = pair ? answerOf(answers, pair) : null;
  if (!pair || !answer) return null;
  const mine = answer.by === sync.personId;
  if (!mine && !roleAtLeast(role, "manager")) return null;
  const followUps = answer.helped ? [] : followUpsOf(requests, pair.work_order_id);
  return (
    <section className="wo__section" aria-labelledby="req-survey-title">
      <h2 id="req-survey-title" className="wo__section-title">
        <Trans>Did it help?</Trans>
      </h2>
      <p
        className="request-survey__answer"
        data-testid="request-survey-answer"
        data-helped={answer.helped ? "true" : "false"}
      >
        {mine
          ? answer.helped
            ? t`You said it helped.`
            : t`You said it did not help.`
          : answer.helped
            ? t`Requester's answer: Helped`
            : t`Requester's answer: Did not help`}
        {answer.note ? <span className="request-survey__note"> — {answer.note}</span> : null}
      </p>
      {followUps.length > 0 ? (
        <p className="ui-muted">
          <Trans>Follow-up:</Trans>{" "}
          {followUps.map((r, i) => (
            <span key={r.entity_id}>
              {i > 0 ? ", " : null}
              <Link to={`/requests/${r.entity_id}`} data-testid="request-survey-follow-up">
                {fieldString(r, "number") ?? t`Not numbered yet`}
              </Link>
            </span>
          ))}
        </p>
      ) : null}
    </section>
  );
}

/** «Follow-up of WO-34: the requester said it did not help.» on a follow-up request (§107.5). */
export function FollowUpOf({ req }: { req: EditableState }) {
  const { t } = useLingui();
  const woId = fieldString(req, "source_work_order_id");
  const workOrderOf = useWorkOrderLookup();
  if (!woId) return null;
  const wo = workOrderOf(woId);
  const number = wo ? (fieldString(wo, "number") ?? t`a work order`) : null;
  return (
    <p className="request-survey__follow-up" data-testid="request-follow-up-of">
      {wo ? (
        <>
          <Trans>Follow-up of</Trans> <Link to={`/work-orders/${woId}`}>{number}</Link>
          {": "}
        </>
      ) : (
        <>
          <Trans>Follow-up of an earlier work order</Trans>
          {": "}
        </>
      )}
      <Trans>the requester said it did not help.</Trans>
    </p>
  );
}

/**
 * The request a `wo_done` notice is about (contracts §107.6): its own entity when it is a request,
 * else the request the work order came from. Undefined when the replica holds neither.
 */
export function useNoticeRequest(n: EditableState): EditableState | undefined {
  const requests = useLive("request");
  const workOrderOf = useWorkOrderLookup();
  if (n.fields.kind !== "wo_done") return undefined;
  const entity = fieldString(n, "entity");
  const id = fieldString(n, "entity_id");
  const requestId =
    entity === "request"
      ? id
      : entity === "work_order" && id
        ? fieldString(workOrderOf(id), "source_request_id")
        : null;
  return requestId ? requests.find((r) => r.entity_id === requestId) : undefined;
}

/** The question under a `wo_done` notice in the bell, while the person is asked. */
export function NoticeSurvey({ n }: { n: EditableState }) {
  const request = useNoticeRequest(n);
  const ask = useSurveyAsk(request);
  const [thanks, setThanks] = useState<boolean | null>(null);
  if (thanks !== null) return <SurveyThanks helped={thanks} />;
  return ask ? <SurveyAsk pair={ask} compact onAnswered={setThanks} /> : null;
}
