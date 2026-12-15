// `/inspections/:id` (contracts §170.5): one check of a machine — who ran it and when, the procedure's
// title, every answer (Yes / No / the reading with its limits) and, on a No, the remark it made
// («REQ-12 · Seen by Tom») with a link to it. Every role of the site reads it; a manager or an
// administrator can **Remove this check** (a retract: the row stays in the record, the machine's
// «Last», History, feed and Today on the floor leave it; the remarks it made stay with the
// mechanics). A check taken back reads «This check was removed.» — by either sign of it: the
// replica's `retracted_by` or a retract row naming it (a node opened on a database that missed the
// first reads the target as live, STATUS → Gotchas of I.7a). Offline-first like the rest: it reads
// the replica. A washdown run (contracts §172, `kind` washdown) has the same page, headed «Washdown:
// <title>»; Remove keeps the washdown comment and the remarks, and the retract copies the kind.

import "./inspection.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { haptic } from "@lkup/mobile";
import { canWrite, isWashdownRun } from "@lkup/schema";
import { Button, EmptyState, PageHeader } from "@lkup/ui";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { RemarkAnswerNote } from "../components/RemarkAnswer.tsx";
import { useAssetData } from "../lib/assets.tsx";
import {
  answersOfCheck,
  type CheckAnswerView,
  checkById,
  isRetractedCheck,
  noCountOf,
  retractedCheckIds,
  runnerName,
  runnerOf,
} from "../lib/inspections.ts";
import { formatLimits } from "../lib/pm.ts";
import { remarkAnswer } from "../lib/remarks.ts";
import {
  assetLabel,
  isRequestStatus,
  requestStatusOf,
  useRequestStatusLabels,
} from "../lib/requests.tsx";
import { usePersonNames } from "../lib/work-orders.tsx";
import { assetChain } from "../shell/asset-crumbs.ts";
import { useCrumbs } from "../shell/crumbs.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useReplica } from "../sync/replica.ts";
import { formatDateTime } from "./settings/shared.tsx";

export function InspectionPage() {
  const { t, i18n } = useLingui();
  const { id } = useParams();
  const sync = useSync();
  const navigate = useNavigate();
  const actor = useActor();
  const names = usePersonNames();
  const inspections = useReplica("inspection");
  const assets = useLive("asset");
  const requests = useLive("request");
  const comments = useReplica("comment");
  const statuses = useRequestStatusLabels();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const row = checkById(inspections, id);
  // Contracts §182.2: Assets › the machine's places › the machine, as «Back to the machine» went
  // (not the procedure); the check is the title.
  const places = useAssetData();
  const checked = row ? places.assetById.get(String(row.fields.asset_id ?? "")) : undefined;
  useCrumbs(checked ? assetChain(checked, places.assetById, places.locationById, t`Assets`) : null);

  if (!sync.ready) return <OpeningDatabase />;
  if (!row) {
    return (
      <>
        <PageHeader title={t`Check`} />
        <EmptyState
          title={<Trans>This check is not here</Trans>}
          description={
            <Trans>It may have been removed, or it has not reached this device yet.</Trans>
          }
          action={
            <Link to="/" className="ui-btn ui-btn--secondary">
              {t`Back to the dashboard`}
            </Link>
          }
        />
      </>
    );
  }

  const fields = row.fields;
  const siteId = typeof fields.site_id === "string" ? fields.site_id : "";
  const assetId = typeof fields.asset_id === "string" ? fields.asset_id : "";
  const title = typeof fields.title === "string" ? fields.title : "";
  const at = typeof fields.at === "number" ? fields.at : null;
  const asset = assets.find((a) => a.entity_id === assetId);
  const who = runnerName(runnerOf(row), names) ?? t`Someone`;
  const run = isWashdownRun(fields);
  const removed = isRetractedCheck(row, retractedCheckIds(inspections));
  const answers = answersOfCheck(row);
  const no = noCountOf(row);
  const mayRemove =
    !removed && actor !== null && canWrite(actor, "inspection", "retract", fields).ok;

  async function remove(): Promise<void> {
    if (busy || !row) return;
    setBusy(true);
    setError(null);
    try {
      // The retract row is a full copy of the check plus `retracts` (the repo's shape).
      const payload: Record<string, unknown> = {
        site_id: siteId,
        asset_id: assetId,
        title,
        version: fields.version,
        answers: fields.answers,
        retracts: row.entity_id,
      };
      if (typeof fields.procedure_id === "string") payload.procedure_id = fields.procedure_id;
      if (typeof fields.by_name === "string") payload.by_name = fields.by_name;
      // The copy keeps the kind: a run taken back is still a run, so no check reader takes it for one.
      if (run) payload.kind = "washdown";
      await sync.write({ entity: "inspection", kind: "retract", payload });
      haptic("success");
      navigate(assetId ? `/assets/${assetId}` : "/", { replace: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader title={run ? t`Washdown: ${title}` : t`Check: ${title}`} />
      {removed ? (
        <p className="ui-muted check-page__removed" role="status" data-testid="check-removed">
          <Trans>This check was removed.</Trans>
        </p>
      ) : null}
      <dl className="wo__facts check-page__facts" data-testid="check-facts">
        <dt>{t`Machine`}</dt>
        <dd data-testid="check-machine">
          {asset ? (
            <Link to={`/assets/${assetId}`}>{assetLabel(asset)}</Link>
          ) : (
            <span className="ui-muted">—</span>
          )}
        </dd>
        <dt>{t`Checked by`}</dt>
        <dd data-testid="check-by">{who}</dd>
        <dt>{t`When`}</dt>
        <dd data-testid="check-at">{formatDateTime(at, i18n.locale)}</dd>
        <dt>{t`Result`}</dt>
        <dd data-testid="check-result">{no === 0 ? t`all Yes` : t`${no} No`}</dd>
      </dl>
      <ol className="check-page__answers" data-testid="check-answers">
        {answers.map((a) => (
          <li
            key={a.itemId}
            className="check-page__answer"
            data-testid={`check-answer-${a.itemId}`}
            data-pass={a.pass ? "yes" : "no"}
          >
            <span className="check-page__label">{a.label}</span>
            <span className="check-page__value">
              <AnswerValue answer={a} />
            </span>
            {a.remarkId !== null
              ? (() => {
                  const remark = requests.find((r) => r.entity_id === a.remarkId);
                  if (!remark) return null;
                  const status = requestStatusOf(remark);
                  const answer = remarkAnswer(remark.entity_id, status, comments, names, {
                    triagedBy: fieldString(remark, "triaged_by"),
                    workOrderId: fieldString(remark, "work_order_id"),
                  });
                  return (
                    <span className="check-page__remark" data-testid={`check-remark-${a.itemId}`}>
                      <Link to={`/requests/${remark.entity_id}`}>
                        {fieldString(remark, "number") ?? t`Remark`}
                      </Link>
                      {" · "}
                      {answer ? (
                        <RemarkAnswerNote
                          answer={answer}
                          testId={`check-remark-answer-${a.itemId}`}
                        />
                      ) : (
                        <span>{isRequestStatus(status) ? statuses[status] : statuses.new}</span>
                      )}
                    </span>
                  );
                })()
              : null}
          </li>
        ))}
      </ol>
      {mayRemove ? (
        <div className="check-page__remove">
          {confirming ? (
            <>
              <p className="ui-muted">
                {run ? (
                  <Trans>
                    The checklist's answers are taken back. The washdown record and the remarks it
                    made stay.
                  </Trans>
                ) : (
                  <Trans>
                    The check leaves the machine's story and the counts. The remarks it made stay
                    with the mechanics.
                  </Trans>
                )}
              </p>
              <div className="wo__buttons">
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() => void remove()}
                  data-testid="check-remove-confirm"
                >
                  <Trans>Remove</Trans>
                </Button>
                <Button disabled={busy} onClick={() => setConfirming(false)}>
                  <Trans>Cancel</Trans>
                </Button>
              </div>
            </>
          ) : (
            <Button onClick={() => setConfirming(true)} data-testid="check-remove">
              <Trans>Remove this check</Trans>
            </Button>
          )}
          {error ? (
            <p className="ui-field__error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/** Yes / No for a Yes / No item; the reading with its unit and limits and the verdict for a number. */
function AnswerValue({ answer }: { answer: CheckAnswerView }) {
  const { t } = useLingui();
  const verdict = answer.pass ? t`Yes` : t`No`;
  if (answer.kind === "pass_fail" || answer.value === null) return <strong>{verdict}</strong>;
  const reading = answer.unit ? `${answer.value} ${answer.unit}` : String(answer.value);
  const limits = formatLimits({
    unit: answer.unit ?? undefined,
    min: answer.min ?? undefined,
    max: answer.max ?? undefined,
  });
  return (
    <>
      <span className="ui-mono">{reading}</span>
      {limits !== "" ? <span className="ui-muted"> ({limits})</span> : null}
      {" · "}
      <strong>{verdict}</strong>
    </>
  );
}
