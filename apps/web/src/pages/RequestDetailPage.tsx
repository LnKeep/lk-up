// `/requests/:id` (plan 4.1, 4.2; contracts §22; docs/DESIGN_NAV.md item 5): one long page — the
// header (number, title, status lamp), the facts (priority, asset, place, site, reporter, what
// became of it), the description, the photos, the history (reported, triaged, comments) — and a
// sticky action bar. Manager and up, while the request is new: **Accept** (a sheet: assignee,
// priority, due → one `work_order` create carrying `source_request_id`, then one request update
// `status: accepted, work_order_id, triaged_by, triaged_at`, then the work order's page),
// **Merge** (into another new or accepted request of the site), **Reject** (a reason is
// required); **Reopen** for a rejected one. Accept also gives the new work order to the asset's
// ongoing downtime linked to the request (contracts §29). The reporter may fix title, details and urgency while
// the request is new (the matrix allows exactly that). Contracts §65: the category («What kind of
// problem?») and the request fields (inline, like a work order's Details, while the request is
// new); Accept pre-fills the assignee with the category's responsible person and writes the work
// order (with the category and the request's values copied into work-order fields of the same key
// and kind), the request's update and the downtime links as one `writeMany`.
// Contracts §165.7: a remark (an operator's «Tell the mechanic») opens in the same page — eyebrow
// «Remark», the «Floor only» tag, the text, photos, voice notes, comments — and **no triage bar for
// any role** (the technicians' answers of Next I.2 take its place); the reporter's Edit offers
// what and where only, and the page the send lands on says «Sent to the mechanics».
// Contracts §168.3: a mechanic who is no triager gets **Take it** in the bar for a new request — Accept's
// own batch with themselves as the assignee, then the work order's page.
// Contracts §166.6: under the header the writer reads «Seen by Tom · 14:05» (once fixed: «Fixed by Tom
// · 14:40 — belt tightened», and for who reads the work order its number as a link); a mechanic (or a
// manager who reads the remark) gets **Seen** and **Fixed…** in the bar (the sheet of a quick fix
// opens in its place), and a «Seen» or «Fixed» draws as a short line in the history («Tom saw it»,
// «Fixed: belt tightened»), not as a comment.

import { Trans, useLingui } from "@lingui/react/macro";
import {
  canWrite,
  isFloorOnlyRemark,
  isRemark,
  PRIORITIES,
  type Priority,
  REMARK_TEXT_MAX,
  roleAt,
  switchedOff,
} from "@lkup/schema";
import type { AppendRow, EditableState, Payload } from "@lkup/sync";
import { Button, EmptyState, Field, Input, PageHeader, Select, Textarea } from "@lkup/ui";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { ConflictNotes } from "../components/ConflictNotes.tsx";
import { CustomFieldsSection } from "../components/CustomFieldsSection.tsx";
import { DeleteAction } from "../components/DeleteAction.tsx";
import { DeletedRecord } from "../components/DeletedRecord.tsx";
import { FloorOnlyTag } from "../components/FloorOnlyTag.tsx";
import { MentionText } from "../components/MentionText.tsx";
import { MentionTextarea } from "../components/MentionTextarea.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { type PhotoPlace, PhotoThumb, usePhotoLinks } from "../components/PhotoGallery.tsx";
import { RecordHistoryButton } from "../components/RecordHistory.tsx";
import {
  FixedButton,
  MakeWorkOrderButton,
  RemarkAnswerNote,
  SeenButton,
} from "../components/RemarkAnswer.tsx";
import { RemarkFixedSheet } from "../components/RemarkFixedSheet.tsx";
import { FollowUpOf, RequestSurveySection } from "../components/RequestSurvey.tsx";
import { VoiceNotes } from "../components/VoicePlayer.tsx";
import { type AcceptInput, acceptRequestWrites } from "../lib/accept-request.ts";
import { useAttach } from "../lib/blobs.ts";
import { CategorySelect, useCategories, useCategoryName } from "../lib/categories.tsx";
import { useCustomFieldDefs, useCustomValues } from "../lib/custom-fields.tsx";
import { useDowntimeEvents } from "../lib/downtime-hooks.ts";
import { mayTakeRequest } from "../lib/free-tasks.ts";
import { groupOrder, groupPhotos } from "../lib/markup.ts";
import {
  firstSeenRows,
  fixedRowOf,
  mayMakeWorkOrder,
  maySeen,
  type RemarkSentState,
  remarkAnswer,
  remarkWords,
  seenName,
} from "../lib/remarks.ts";
import { REPORT_DESCRIPTION_MAX } from "../lib/report.ts";
import {
  assetLabel,
  RequestStatusBadge,
  requestLabel,
  requestStatusOf,
  useReporterName,
  zonedEndOfDay,
} from "../lib/requests.tsx";
import {
  isPriority,
  mayCreateWorkOrderAt,
  priorityOf,
  useAuthorNames,
  usePersonNames,
  useSiteNames,
  useWoLabels,
} from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useRecord, useReplica } from "../sync/replica.ts";
import type { RequestCreatedState } from "./RequestNewPage.tsx";

import { atLeast, formatDateTime } from "./settings/shared.tsx";

export function RequestDetailPage() {
  const { t } = useLingui();
  const { id = "" } = useParams();
  const sync = useSync();
  const req = useRecord("request", id);
  if (!req) {
    if (!sync.ready) {
      return <OpeningDatabase />;
    }
    return (
      <>
        <PageHeader title={t`Request`} />
        <EmptyState
          title={<Trans>Request not found</Trans>}
          description={
            <Trans>
              It may belong to another site or person, or it has not reached this device yet. Sync
              and try again.
            </Trans>
          }
          action={
            <Link to="/requests" className="ui-btn ui-btn--secondary">
              {t`Back to requests`}
            </Link>
          }
        />
      </>
    );
  }
  // Contracts §46: a deleted request opened by URL is never the editor.
  if (req.fields.deleted_at != null) return <DeletedRecord entity="request" record={req} />;
  return <RequestScreen req={req} />;
}

type Sheet = "accept" | "merge" | "reject" | "fixed" | null;

function liveRows(rows: ReturnType<typeof useReplica>, requestId: string): AppendRow[] {
  return rows.filter(
    (row): row is AppendRow =>
      row.cls === "row" &&
      row.fields.entity === "request" &&
      row.fields.entity_id === requestId &&
      row.retracted_by === null,
  );
}

function RequestScreen({ req }: { req: EditableState }) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const navigate = useNavigate();
  const routeState = useLocation().state as (RequestCreatedState & RemarkSentState) | null;
  const labels = useWoLabels();
  const people = usePersonNames();
  const authors = useAuthorNames();
  const sites = useSiteNames();
  const reporterName = useReporterName();
  const assets = useLive("asset");
  const locations = useLive("location");
  const requests = useLive("request");
  const workOrders = useLive("work_order");
  const downtime = useDowntimeEvents();
  const actor = useActor();
  const categoryName = useCategoryName();
  const categories = useCategories();
  const customDefs = useCustomFieldDefs();
  const requestValues = useCustomValues("request", req.entity_id);
  const attach = useAttach();
  const photoInputId = useId();
  // Contracts §83.2: a marked-up copy first, its original right after it.
  const photoLinks = usePhotoLinks("request", req.entity_id);
  const photos = groupPhotos(photoLinks).flatMap((group) =>
    groupOrder(group).map((link) => ({
      link,
      original: group.markups.length > 0 && link.source === null,
    })),
  );
  const commentRows = useReplica("comment");
  // A «Seen» or a «Fixed» is no comment (contracts §166.6): each draws as a line of its own.
  const comments = liveRows(commentRows, req.entity_id).filter(
    (c) => c.fields.kind !== "seen" && c.fields.kind !== "fixed",
  );
  const [sheet, setSheet] = useState<Sheet>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(
    routeState?.photoError
      ? t`The request is saved, but the photo could not be attached: ${routeState.photoError}. Add it again here.`
      : null,
  );

  const id = req.entity_id;
  // Contracts §165: an operator's remark — same row, same page, no triage.
  const remark = isRemark(req.fields);
  const floorOnly = isFloorOnlyRemark(req.fields);
  const status = requestStatusOf(req);
  const priority = priorityOf(req);
  const number = fieldString(req, "number");
  const title = fieldString(req, "title") ?? "";
  const description = fieldString(req, "description");
  const siteId = fieldString(req, "site_id") ?? "";
  const asset = assets.find((a) => a.entity_id === fieldString(req, "asset_id"));
  const location = locations.find((l) => l.entity_id === fieldString(req, "location_id"));
  const reporterId = fieldString(req, "reporter_id");
  const contact = reporterId === null ? fieldString(req, "reporter_contact") : null;
  const workOrderId = fieldString(req, "work_order_id");
  const workOrder = workOrders.find((w) => w.entity_id === workOrderId);
  const mergedInto = requests.find((r) => r.entity_id === fieldString(req, "merged_into_id"));
  const rejectReason = fieldString(req, "reject_reason");
  const triagedBy = fieldString(req, "triaged_by");
  // Contracts §124.2: an operator reads no manager's person row — then the line has no name, not an id.
  const triagedName = triagedBy ? (people.get(triagedBy) ?? "") : "";
  const triagedAt = typeof req.fields.triaged_at === "number" ? req.fields.triaged_at : null;
  const categoryId = fieldString(req, "category_id");
  const responsibleId = categoryId
    ? (categories.byId.get(categoryId)?.responsible_id ?? null)
    : null;
  const locale = i18n.locale;

  // Contracts §68.2: triage is the manager's of the request's site; the reporter's fixes, a
  // comment and a photo ask the matrix (a viewer writes none of them, §68.1).
  // Contracts §118.6: …unless the person's custom role took triage away; Accept also makes a work
  // order, so it needs that too.
  const triager =
    atLeast(actor ? roleAt(actor, siteId) : null, "manager") &&
    !(actor && switchedOff(actor, "triage_requests", siteId || null));
  const mayAccept = triager && mayCreateWorkOrderAt(actor, siteId || null);
  const row = { id, ...req.fields };
  const onRequest = { parent: () => row };
  const mayEdit =
    status === "new" && actor !== null && canWrite(actor, "request", "update", row, { title }).ok;
  // Contracts §166.2: the mechanic's answer — who may mark it, what the writer reads.
  const maySeenIt = remark && maySeen(actor, sync.personId, req);
  // Contracts §166.7: …and who may turn it into a work order (the form fills itself from the remark).
  const assetLive = asset !== undefined && asset.fields.deleted_at == null;
  const mayMakeIt = remark && mayMakeWorkOrder(actor, req, assetLive);
  const mayAnswer = maySeenIt || mayMakeIt;
  // Contracts §168.3: a mechanic who may not triage Takes a new request — Accept into a work order of
  // their own, in one tap (a manager has Accept and its sheet).
  const mayTakeIt = !remark && !triager && mayTakeRequest(actor, req);
  const answer = remark
    ? remarkAnswer(id, status, commentRows, people, { triagedBy, workOrderId })
    : null;
  const mayComment =
    actor !== null &&
    canWrite(actor, "comment", "append", { entity: "request", entity_id: id }, undefined, onRequest)
      .ok;
  const mayAttach =
    actor !== null &&
    canWrite(
      actor,
      "attachment_link",
      "append",
      { entity: "request", entity_id: id },
      undefined,
      onRequest,
    ).ok;

  const photoPlace: PhotoPlace = {
    entity: "request",
    entityId: id,
    links: photoLinks,
    mayMarkUp: mayAttach,
  };

  async function run(action: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      setSheet(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const stamp = (): Payload => ({ triaged_by: sync.personId, triaged_at: Date.now() });
  const update = (payload: Payload) =>
    sync.write({ entity: "request", entity_id: id, kind: "update", payload });

  async function accept(input: AcceptInput): Promise<void> {
    await run(async () => {
      if (!sync.node) throw new Error("sync runtime is not ready");
      const woId = sync.node.node.newId();
      await sync.writeMany(
        acceptRequestWrites({
          request: req,
          workOrderId: woId,
          input,
          liveCategoryId:
            categoryId && categories.byId.get(categoryId)?.deleted === false ? categoryId : null,
          customDefs: customDefs.all,
          requestValues,
          downtime,
          actor,
          personId: sync.personId,
          now: Date.now(),
        }),
      );
      navigate(`/work-orders/${woId}`);
    });
  }

  async function addPhoto(file: File | undefined): Promise<void> {
    if (!file) return;
    setPhotoError(null);
    try {
      await attach({ entity: "request", entity_id: id, kind: "photo", file });
    } catch (e) {
      setPhotoError(t`The photo could not be sent: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const events: Array<{ key: string; at: number; text: ReactNode; meta: string }> = [
    {
      key: "reported",
      at: Number(req.fields.created_at),
      text: t`Reported`,
      meta: reporterName(req),
    },
  ];
  // Contracts §166.6: a quick fix answers the remark; its «Fixed» line stands for the acceptance.
  if (triagedAt !== null && status !== "new" && answer?.kind !== "fixed") {
    const text =
      status === "accepted"
        ? t`Accepted as a work order`
        : status === "merged"
          ? t`Merged into another request`
          : t`Rejected`;
    events.push({ key: "triage", at: triagedAt, text, meta: triagedName });
  }
  if (remark) {
    for (const row of firstSeenRows(commentRows, id)) {
      const name = seenName(row, people) ?? t`a mechanic`;
      events.push({
        key: row.entity_id,
        at: Number(row.fields.at),
        text: t`${name} saw it`,
        meta: "",
      });
    }
  }
  if (remark && status === "accepted") {
    const fixed = fixedRowOf(commentRows, id, triagedBy);
    if (fixed) {
      const body = fieldString(fixed, "body") ?? "";
      events.push({
        key: fixed.entity_id,
        at: Number(fixed.fields.at),
        text: body !== "" && body !== t`Fixed` ? t`Fixed: ${body}` : t`Fixed`,
        meta: seenName(fixed, people) ?? "",
      });
    }
  }
  for (const c of comments) {
    const by = fieldString(c, "by") ?? c.actor_id;
    const body = fieldString(c, "body") ?? "";
    events.push({
      key: c.entity_id,
      at: Number(c.fields.at),
      // Contracts §47: the mentions of a comment render as chips.
      text: <MentionText body={body} />,
      meta: authors.get(by) ?? "",
    });
  }
  events.sort((a, b) => a.at - b.at);

  return (
    <div className="wo req" data-testid="request">
      <PageHeader
        title={title}
        label={
          remark ? (
            <span className="remark-eyebrow" data-testid="remark-eyebrow">
              <span>{t`Remark`}</span>
              <span className="ui-mono wo__number">{number ?? t`Not numbered yet`}</span>
              {floorOnly ? <FloorOnlyTag /> : null}
            </span>
          ) : (
            <span className="ui-mono wo__number">{number ?? t`Not numbered yet`}</span>
          )
        }
        actions={
          <>
            <RequestStatusBadge status={status} testId="req-status" />
            {/* Contracts §117: the record's history, from the server's change log. */}
            <RecordHistoryButton entity="request" id={id} />
          </>
        }
      />
      {remark && routeState?.sent ? (
        <p className="remark-sent" role="status" data-testid="remark-sent">
          <Trans>Sent to the mechanics</Trans>
        </p>
      ) : null}
      {answer ? (
        <p className="remark-answer-block" role="status" data-testid="remark-answer-line">
          <RemarkAnswerNote answer={answer} />
        </p>
      ) : null}
      <dl className="wo__facts">
        {remark ? null : (
          <>
            <dt>{t`Priority`}</dt>
            <dd>
              <span className="wo-priority" data-priority={priority}>
                {labels.priority[priority]}
              </span>
            </dd>
          </>
        )}
        <dt>{t`Asset`}</dt>
        <dd>
          {asset ? (
            <Link to={`/assets/${asset.entity_id}`}>{assetLabel(asset)}</Link>
          ) : (
            <span className="ui-muted">{t`No asset`}</span>
          )}
        </dd>
        {location ? (
          <>
            <dt>{t`Where`}</dt>
            <dd data-testid="req-location">
              <Link to={`/locations/${location.entity_id}`}>{fieldString(location, "name")}</Link>
            </dd>
          </>
        ) : null}
        <dt>{t`Site`}</dt>
        <dd>{sites.get(siteId) ?? siteId}</dd>
        {categoryId && !remark ? (
          <>
            <dt>{t`Kind of problem`}</dt>
            <dd data-testid="req-category">{categoryName(categoryId)}</dd>
          </>
        ) : null}
        <dt>{t`Reported by`}</dt>
        <dd data-testid="req-reporter">
          {reporterName(req)}
          {reporterId === null ? <span className="ui-muted"> · {t`without sign-in`}</span> : null}
          {contact ? <span className="ui-muted"> · {contact}</span> : null}
        </dd>
        <dt>{t`Reported`}</dt>
        <dd>{formatDateTime(Number(req.fields.created_at), locale)}</dd>
        {/* A remark's writer (an operator) does not hold the work order: no row, not «Created». */}
        {status === "accepted" && workOrderId && !(remark && !workOrder) ? (
          <>
            <dt>{t`Work order`}</dt>
            <dd data-testid="req-work-order">
              {workOrder ? (
                <Link to={`/work-orders/${workOrderId}`}>
                  {fieldString(workOrder, "number") ?? t`Not numbered yet`}
                </Link>
              ) : (
                <span className="ui-muted">{t`Created`}</span>
              )}
            </dd>
          </>
        ) : null}
        {status === "merged" ? (
          <>
            <dt>{t`Merged into`}</dt>
            <dd>
              {mergedInto ? (
                <Link to={`/requests/${mergedInto.entity_id}`}>{requestLabel(mergedInto)}</Link>
              ) : (
                <span className="ui-muted">{t`Another request`}</span>
              )}
            </dd>
          </>
        ) : null}
        {status === "rejected" && rejectReason ? (
          <>
            <dt>{t`Why rejected`}</dt>
            <dd data-testid="req-reject-reason">{rejectReason}</dd>
          </>
        ) : null}
        {triagedAt !== null && status !== "new" ? (
          <>
            <dt>{t`Triaged`}</dt>
            <dd data-testid="req-triaged">
              {triagedName ? `${triagedName} · ` : ""}
              {formatDateTime(triagedAt, locale)}
            </dd>
          </>
        ) : null}
      </dl>

      {/* Contracts §107: a follow-up says where it comes from; the reporter is asked, the answer shown. */}
      {remark ? null : (
        <>
          <FollowUpOf req={req} />
          <RequestSurveySection req={req} />
        </>
      )}

      {editing && mayEdit ? (
        remark ? (
          <EditRemark req={req} onDone={() => setEditing(false)} />
        ) : (
          <EditRequest req={req} onDone={() => setEditing(false)} />
        )
      ) : remark && !description ? null : (
        <section className="wo__section" aria-labelledby="req-description-title">
          <h2 id="req-description-title" className="wo__section-title">
            <Trans>Details</Trans>
          </h2>
          {description ? (
            <p className="wo__desc">{description}</p>
          ) : (
            <p className="ui-muted wo__desc">
              <Trans>No details.</Trans>
            </p>
          )}
        </section>
      )}

      {/* Contracts §65.2: the request fields, edited inline while the request is new. */}
      {remark ? null : (
        <CustomFieldsSection
          entity="request"
          entityId={id}
          siteId={siteId}
          mayEdit={mayEdit}
          title={t`Report fields`}
        />
      )}

      <section className="wo__section" aria-labelledby="req-photos-title">
        <h2 id="req-photos-title" className="wo__section-title">
          <Trans>Photos</Trans>
        </h2>
        {photos.length === 0 ? (
          <p className="ui-muted wo__desc">
            <Trans>No photos.</Trans>
          </p>
        ) : (
          <ul className="req-photos" data-testid="req-photos">
            {photos.map((p, index) => {
              const position = index + 1;
              return (
                <li key={p.link.id}>
                  <PhotoThumb
                    link={p.link}
                    place={photoPlace}
                    original={p.original}
                    imgClassName="req-photos__img"
                    alt={t`Attachment ${position}`}
                    missing={
                      <span className="req-photos__missing ui-muted">{t`Photo will appear when the device is online`}</span>
                    }
                  />
                </li>
              );
            })}
          </ul>
        )}
        {mayAttach ? (
          <>
            <label
              className="req-photos__add ui-btn ui-btn--secondary ui-btn--sm"
              htmlFor={photoInputId}
            >
              <Trans>Add a photo</Trans>
            </label>
            <input
              id={photoInputId}
              className="ui-visually-hidden"
              type="file"
              accept="image/*"
              capture="environment"
              onChange={(e) => {
                void addPhoto(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
          </>
        ) : null}
        {photoError ? (
          <p className="wo__error" role="alert">
            {photoError}
          </p>
        ) : null}
      </section>

      {/* Contracts §161.4: voice notes under the photos; the Record button for whoever may attach. */}
      <VoiceNotes entity="request" entityId={id} mayAdd={mayAttach} />

      <section className="wo__section" aria-labelledby="req-history-title">
        <h2 id="req-history-title" className="wo__section-title">
          <Trans>History</Trans>
        </h2>
        <ol className="wo__history" data-testid="req-history">
          {events.map((e) => (
            <li key={e.key} className="wo__event">
              <span className="wo__event-change">{e.text}</span>
              <span className="wo__event-meta ui-muted">
                {e.meta ? `${e.meta} · ` : ""}
                {formatDateTime(e.at, locale)}
              </span>
            </li>
          ))}
        </ol>
        {mayComment ? <CommentForm requestId={id} siteId={siteId || null} /> : null}
      </section>

      {/* Contracts §45: the per-field conflicts the merge noted for this request (technician+). */}
      <ConflictNotes entity="request" entityId={id} />
      <DeleteAction entity="request" id={id} />

      {(!remark && triager && (status === "new" || status === "rejected")) ||
      (mayEdit && !editing) ||
      (mayAnswer && !editing) ||
      (mayTakeIt && !editing) ? (
        <fieldset className="wo__actions" data-testid="req-actions" aria-label={t`Request actions`}>
          {sheet === "accept" ? (
            <AcceptSheet
              siteId={siteId}
              initialAssignee={responsibleId}
              initialPriority={priority}
              busy={busy}
              onConfirm={(input) => void accept(input)}
              onCancel={() => setSheet(null)}
            />
          ) : sheet === "merge" ? (
            <MergeSheet
              req={req}
              candidates={requests.filter(
                (r) =>
                  r.entity_id !== id &&
                  r.fields.site_id === siteId &&
                  ["new", "accepted"].includes(requestStatusOf(r)),
              )}
              busy={busy}
              onConfirm={(target) =>
                void run(async () => {
                  await update({ status: "merged", merged_into_id: target, ...stamp() });
                })
              }
              onCancel={() => setSheet(null)}
            />
          ) : sheet === "fixed" ? (
            <RemarkFixedSheet
              remark={req}
              onSaved={() => setSheet(null)}
              onCancel={() => setSheet(null)}
            />
          ) : sheet === "reject" ? (
            <RejectSheet
              busy={busy}
              onConfirm={(reason) =>
                void run(async () => {
                  await update({ status: "rejected", reject_reason: reason, ...stamp() });
                })
              }
              onCancel={() => setSheet(null)}
            />
          ) : (
            <div className="wo__buttons">
              {!remark && triager && status === "new" ? (
                <>
                  {mayAccept ? (
                    <Button variant="primary" disabled={busy} onClick={() => setSheet("accept")}>
                      <Trans>Accept</Trans>
                    </Button>
                  ) : null}
                  <Button disabled={busy} onClick={() => setSheet("merge")}>
                    <Trans>Merge</Trans>
                  </Button>
                  <Button variant="danger" disabled={busy} onClick={() => setSheet("reject")}>
                    <Trans>Reject</Trans>
                  </Button>
                </>
              ) : null}
              {!remark && triager && status === "rejected" ? (
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await update({
                        status: "new",
                        reject_reason: null,
                        triaged_by: null,
                        triaged_at: null,
                      });
                    })
                  }
                >
                  <Trans>Reopen</Trans>
                </Button>
              ) : null}
              {mayTakeIt && !editing ? (
                <Button
                  variant="primary"
                  disabled={busy}
                  data-testid="request-take"
                  onClick={() => void accept({ assigneeId: sync.personId, priority, dueAt: null })}
                >
                  <Trans>Take it</Trans>
                </Button>
              ) : null}
              {maySeenIt && !editing ? <SeenButton remark={req} /> : null}
              {maySeenIt && !editing ? (
                <FixedButton remark={req} onOpen={() => setSheet("fixed")} />
              ) : null}
              {mayMakeIt && !editing ? <MakeWorkOrderButton remark={req} /> : null}
              {mayEdit && !editing ? (
                <Button disabled={busy} onClick={() => setEditing(true)}>
                  <Trans>Edit</Trans>
                </Button>
              ) : null}
            </div>
          )}
          {error ? (
            <p className="wo__error" role="alert">
              <Trans>The change could not be saved: {error}</Trans>
            </p>
          ) : null}
        </fieldset>
      ) : null}
    </div>
  );
}

/** Add a comment (`@` mentions a colleague of the site, contracts §47). */
function CommentForm({ requestId, siteId }: { requestId: string; siteId: string | null }) {
  const { t } = useLingui();
  const sync = useSync();
  const id = useId();
  /** The text as typed and the body to store (the picked mentions as markup). */
  const [draft, setDraft] = useState({ text: "", body: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const text = draft.body.trim();
    if (text === "" || busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "comment",
        kind: "append",
        payload: { entity: "request", entity_id: requestId, body: text },
      });
      setDraft({ text: "", body: "" });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="req-comment" onSubmit={onSubmit} aria-label={t`Add a comment`}>
      <label className="ui-visually-hidden" htmlFor={id}>
        {t`Comment`}
      </label>
      <MentionTextarea
        id={id}
        rows={2}
        value={draft.text}
        siteId={siteId}
        placeholder={t`Add a comment…`}
        maxLength={20_000}
        onChange={(text, body) => setDraft({ text, body })}
      />
      <Button type="submit" size="sm" disabled={busy || draft.text.trim() === ""}>
        <Trans>Add comment</Trans>
      </Button>
      {error ? (
        <p className="wo__error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

function AcceptSheet({
  siteId,
  initialAssignee,
  initialPriority,
  busy,
  onConfirm,
  onCancel,
}: {
  siteId: string;
  /** Contracts §65.3: the category's responsible person, when they work on the site. */
  initialAssignee: string | null;
  initialPriority: Priority;
  busy: boolean;
  onConfirm: (input: AcceptInput) => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const labels = useWoLabels();
  const people = usePersonNames();
  const site = useLive("site").find((s) => s.entity_id === siteId);
  const ids = { assignee: useId(), priority: useId(), due: useId() };
  const staff = [
    ...new Set(
      useLive("membership")
        .filter((m) => m.fields.site_id === siteId)
        .map((m) => fieldString(m, "person_id"))
        .filter((p): p is string => p !== null && people.has(p)),
    ),
  ].sort((a, b) => (people.get(a) ?? a).localeCompare(people.get(b) ?? b));
  const [assignee, setAssignee] = useState(
    initialAssignee && staff.includes(initialAssignee) ? initialAssignee : "",
  );
  const [priority, setPriority] = useState<Priority>(initialPriority);
  const [due, setDue] = useState("");

  return (
    <div className="req-sheet" data-testid="req-accept">
      <p className="req-sheet__title">
        <Trans>Accept as a work order</Trans>
      </p>
      <Field label={t`Assignee`} htmlFor={ids.assignee} optional={t`optional`}>
        <Select
          id={ids.assignee}
          value={assignee}
          disabled={busy}
          onChange={(e) => setAssignee(e.target.value)}
        >
          <option value="">{t`Unassigned`}</option>
          {staff.map((p) => (
            <option key={p} value={p}>
              {people.get(p)}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Priority`} htmlFor={ids.priority}>
        <Select
          id={ids.priority}
          value={priority}
          disabled={busy}
          onChange={(e) => {
            if (isPriority(e.target.value)) setPriority(e.target.value);
          }}
        >
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {labels.priority[p]}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Due`} htmlFor={ids.due} optional={t`optional`}>
        <Input
          id={ids.due}
          type="date"
          value={due}
          disabled={busy}
          onChange={(e) => setDue(e.target.value)}
        />
      </Field>
      <div className="wo__buttons">
        <Button
          variant="primary"
          disabled={busy}
          onClick={() =>
            onConfirm({
              assigneeId: assignee === "" ? null : assignee,
              priority,
              dueAt: due === "" ? null : zonedEndOfDay(due, fieldString(site, "timezone") ?? "UTC"),
            })
          }
        >
          <Trans>Create work order</Trans>
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </div>
  );
}

function MergeSheet({
  req,
  candidates,
  busy,
  onConfirm,
  onCancel,
}: {
  req: EditableState;
  candidates: EditableState[];
  busy: boolean;
  onConfirm: (targetId: string) => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const [target, setTarget] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const sorted = [...candidates].sort((a, b) => requestLabel(a).localeCompare(requestLabel(b)));
  return (
    <div className="req-sheet" data-testid="req-merge">
      <p className="req-sheet__title">
        <Trans>Merge {requestLabel(req)} into another request</Trans>
      </p>
      {sorted.length === 0 ? (
        <p className="ui-muted">
          <Trans>No other new or accepted request on this site to merge into.</Trans>
        </p>
      ) : (
        <Field label={t`Merge into`} htmlFor={id} error={problem}>
          <Select
            id={id}
            value={target}
            disabled={busy}
            invalid={problem !== null}
            onChange={(e) => {
              setTarget(e.target.value);
              setProblem(null);
            }}
          >
            <option value="">{t`Choose a request`}</option>
            {sorted.map((r) => (
              <option key={r.entity_id} value={r.entity_id}>
                {requestLabel(r)}
              </option>
            ))}
          </Select>
        </Field>
      )}
      <div className="wo__buttons">
        {sorted.length > 0 ? (
          <Button
            variant="primary"
            disabled={busy}
            onClick={() =>
              target === "" ? setProblem(t`Choose the request to merge into.`) : onConfirm(target)
            }
          >
            <Trans>Merge</Trans>
          </Button>
        ) : null}
        <Button disabled={busy} onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </div>
  );
}

function RejectSheet({
  busy,
  onConfirm,
  onCancel,
}: {
  busy: boolean;
  onConfirm: (reason: string) => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <div className="req-sheet" data-testid="req-reject">
      <Field label={t`Why is it rejected?`} htmlFor={id} error={problem}>
        <Textarea
          id={id}
          rows={2}
          value={reason}
          disabled={busy}
          maxLength={2_000}
          invalid={problem !== null}
          onChange={(e) => {
            setReason(e.target.value);
            setProblem(null);
          }}
        />
      </Field>
      <div className="wo__buttons">
        <Button
          variant="danger"
          disabled={busy}
          onClick={() =>
            reason.trim() === ""
              ? setProblem(t`Give a reason for rejecting.`)
              : onConfirm(reason.trim())
          }
        >
          <Trans>Reject request</Trans>
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </div>
  );
}

/**
 * Contracts §165.3, §165.7: the reporter's fixes to a remark while it is new — what (the text,
 * written the way the send wrote it) and where (the machine and the place), nothing else.
 */
function EditRemark({ req, onDone }: { req: EditableState; onDone: () => void }) {
  const { t } = useLingui();
  const sync = useSync();
  const ids = { text: useId(), asset: useId(), location: useId() };
  const siteId = fieldString(req, "site_id");
  const assets = useLive("asset").filter((a) => a.fields.site_id === siteId);
  const locations = useLive("location").filter((l) => l.fields.site_id === siteId);
  const [text, setText] = useState(
    fieldString(req, "description") ?? fieldString(req, "title") ?? "",
  );
  const [assetId, setAssetId] = useState(fieldString(req, "asset_id") ?? "");
  const [locationId, setLocationId] = useState(fieldString(req, "location_id") ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const patch: Payload = {};
    // A text wiped out keeps the title it had (a photo or a voice note may be all the remark is).
    const words = remarkWords(text, fieldString(req, "title") ?? "");
    if (words.title !== fieldString(req, "title")) patch.title = words.title;
    if (words.description !== (fieldString(req, "description") ?? null)) {
      patch.description = words.description;
    }
    if ((assetId || null) !== (fieldString(req, "asset_id") ?? null)) {
      patch.asset_id = assetId || null;
    }
    if ((locationId || null) !== (fieldString(req, "location_id") ?? null)) {
      patch.location_id = locationId || null;
    }
    if (Object.keys(patch).length === 0) return onDone();
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "request",
        entity_id: req.entity_id,
        kind: "update",
        payload: patch,
      });
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="settings__form settings__panel"
      onSubmit={onSubmit}
      noValidate
      aria-label={t`Edit remark`}
      data-testid="remark-edit"
    >
      <Field label={t`What did you notice?`} htmlFor={ids.text}>
        <Textarea
          id={ids.text}
          rows={3}
          value={text}
          maxLength={REMARK_TEXT_MAX}
          onChange={(e) => setText(e.target.value)}
        />
      </Field>
      <Field label={t`Asset`} htmlFor={ids.asset} optional={t`optional`}>
        <Select id={ids.asset} value={assetId} onChange={(e) => setAssetId(e.target.value)}>
          <option value="">{t`No asset`}</option>
          {assets.map((a) => (
            <option key={a.entity_id} value={a.entity_id}>
              {assetLabel(a)}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Where?`} htmlFor={ids.location} optional={t`optional`}>
        <Select
          id={ids.location}
          value={locationId}
          onChange={(e) => setLocationId(e.target.value)}
        >
          <option value="">{t`No location`}</option>
          {locations.map((l) => (
            <option key={l.entity_id} value={l.entity_id}>
              {fieldString(l, "name")}
            </option>
          ))}
        </Select>
      </Field>
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy}>
          <Trans>Save</Trans>
        </Button>
        <Button disabled={busy} onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
        {error ? (
          <span className="ui-field__error" role="alert">
            {error}
          </span>
        ) : null}
      </div>
    </form>
  );
}

/** The reporter's (or a manager's) fixes while the request is new: one update with the changes. */
function EditRequest({ req, onDone }: { req: EditableState; onDone: () => void }) {
  const { t } = useLingui();
  const sync = useSync();
  const ids = { title: useId(), details: useId(), stopped: useId(), category: useId() };
  const hasCategories = useCategories().live("work_order").length > 0;
  const [category, setCategory] = useState(fieldString(req, "category_id") ?? "");
  const [title, setTitle] = useState(fieldString(req, "title") ?? "");
  const [details, setDetails] = useState(fieldString(req, "description") ?? "");
  const [stopped, setStopped] = useState(priorityOf(req) === "critical");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const what = title.trim();
    if (what === "") return setError(t`Say what is wrong.`);
    const patch: Payload = {};
    if (what !== fieldString(req, "title")) patch.title = what;
    const text = details.trim() === "" ? null : details.trim();
    if (text !== (fieldString(req, "description") ?? null)) patch.description = text;
    const was = priorityOf(req);
    const next: Priority = stopped ? "critical" : was === "critical" ? "medium" : was;
    if (next !== was) patch.priority = next;
    const nextCategory = category === "" ? null : category;
    if (nextCategory !== (fieldString(req, "category_id") ?? null))
      patch.category_id = nextCategory;
    if (Object.keys(patch).length === 0) return onDone();
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "request",
        entity_id: req.entity_id,
        kind: "update",
        payload: patch,
      });
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="settings__form settings__panel"
      onSubmit={onSubmit}
      noValidate
      aria-label={t`Edit request`}
    >
      <Field label={t`What is wrong?`} htmlFor={ids.title}>
        <Input
          id={ids.title}
          value={title}
          maxLength={200}
          onChange={(e) => setTitle(e.target.value)}
        />
      </Field>
      <Field label={t`Details`} htmlFor={ids.details} optional={t`optional`}>
        <Textarea
          id={ids.details}
          rows={4}
          value={details}
          maxLength={REPORT_DESCRIPTION_MAX}
          onChange={(e) => setDetails(e.target.value)}
        />
      </Field>
      <label className="settings__check" htmlFor={ids.stopped}>
        <input
          id={ids.stopped}
          type="checkbox"
          checked={stopped}
          onChange={(e) => setStopped(e.target.checked)}
        />
        <Trans>Is the machine stopped?</Trans>
      </label>
      {hasCategories || category !== "" ? (
        <Field label={t`What kind of problem?`} htmlFor={ids.category} optional={t`optional`}>
          <CategorySelect
            id={ids.category}
            scope="work_order"
            value={category}
            onChange={setCategory}
            disabled={busy}
          />
        </Field>
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy}>
          <Trans>Save</Trans>
        </Button>
        <Button disabled={busy} onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
        {error ? (
          <span className="ui-field__error" role="alert">
            {error}
          </span>
        ) : null}
      </div>
    </form>
  );
}
