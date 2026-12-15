// `/c/:token` (contracts §99.5, §99.7): the contractor's page — one work order, opened in any
// browser without an account. The org's name, the number, title and status, the machine and the
// place, due, the description, the documents linked to the work order, the checklist with inputs,
// the photos, the contractor's own comments, **Start** / **Mark done**, a comment box and **Add
// photos**. Every change is one request to `/api/contractor/:token/…`; the server signs it with its
// signer node for the contractor and the plant's rules judge it, so a refusal comes back worded
// here. A revoked, expired or unknown link shows one plain sentence and nothing else. Nothing is
// kept on the device (no session, no replica, no storage).

import "../components/contractor-links.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, Input, Textarea } from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { useParams } from "react-router";
import {
  CONTRACTOR_COMMENT_MAX,
  CONTRACTOR_PHOTOS_MAX,
  type ContractorChecklistItem,
  ContractorError,
  type ContractorView,
  contractorFileUrl,
  contractorWrite,
  fetchContractorView,
} from "../lib/contractor-links.ts";
import { isWoStatus, useWoLabels, WoStatusBadge } from "../lib/work-orders.tsx";

type Phase =
  | { kind: "loading" }
  | { kind: "ready"; view: ContractorView }
  | { kind: "inactive" }
  | { kind: "limited"; retryAfterS: number | null }
  | { kind: "unreachable" };

/** Wording of a refused change; a hook because the lingui macro binds `t`. */
function useRefusalText(): (e: unknown) => string {
  const { t } = useLingui();
  return useCallback(
    (e: unknown) => {
      if (!(e instanceof ContractorError) || e.code === "network") {
        return t`Could not reach the plant's server. Check the connection and try again.`;
      }
      if (e.code === "too_large") return t`A photo is larger than 10 MB.`;
      if (e.code === "invalid") return t`That was not accepted. Check what you entered.`;
      if (e.code === "not_allowed")
        return t`The work order has moved on. The page is up to date now.`;
      if (e.code === "too_many_attempts") return t`Too many changes at once. Wait a few minutes.`;
      const reason = e.reason ?? "";
      if (reason.startsWith("approval")) {
        return t`This work order needs a manager's approval first. Tell the person who sent the link.`;
      }
      if (reason.startsWith("checklist_incomplete")) {
        return t`Answer the required checklist items first.`;
      }
      if (reason.startsWith("close_fields_missing")) {
        return t`The plant needs more details before this can be marked done. Add a comment and tell the person who sent the link.`;
      }
      if (reason.includes("scan")) {
        return t`This work order asks for a scan at the machine. Tell the person who sent the link.`;
      }
      const code = reason || e.code;
      return t`The plant's server refused this (${code}).`;
    },
    [t],
  );
}

export function ContractorPage() {
  const { token = "" } = useParams();
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });

  const load = useCallback(async () => {
    try {
      setPhase({ kind: "ready", view: await fetchContractorView(token) });
    } catch (e) {
      if (e instanceof ContractorError && e.code === "link_inactive")
        setPhase({ kind: "inactive" });
      else if (e instanceof ContractorError && e.code === "too_many_attempts") {
        setPhase({ kind: "limited", retryAfterS: e.retryAfterS });
      } else setPhase({ kind: "unreachable" });
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  if (phase.kind === "loading") {
    return (
      <p className="ui-muted" aria-live="polite">
        <Trans>Loading…</Trans>
      </p>
    );
  }
  if (phase.kind === "inactive") {
    return (
      <div className="contractor" data-testid="contractor-inactive">
        <h1 className="ui-headline">
          <Trans>This link is no longer active.</Trans>
        </h1>
        <p className="report__lead">
          <Trans>Ask the person who sent it for a new one.</Trans>
        </p>
      </div>
    );
  }
  if (phase.kind === "limited") {
    return (
      <div className="contractor" role="alert" data-testid="contractor-limited">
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
      <div className="contractor" role="alert" data-testid="contractor-unreachable">
        <p className="report__lead">
          <Trans>Could not reach the plant's server. Check the connection and try again.</Trans>
        </p>
        <Button onClick={() => void load()}>
          <Trans>Try again</Trans>
        </Button>
      </div>
    );
  }
  return <ContractorWorkOrder token={token} view={phase.view} reload={load} />;
}

function ContractorWorkOrder({
  token,
  view,
  reload,
}: {
  token: string;
  view: ContractorView;
  reload: () => Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const labels = useWoLabels();
  const refusal = useRefusalText();
  const ids = { comment: useId(), photos: useId(), cause: useId() };
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [finishing, setFinishing] = useState(false);
  const [cause, setCause] = useState("");
  const wo = view.work_order;
  const date = (ms: number) =>
    new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium" }).format(ms);
  const dateTime = (ms: number) =>
    new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium", timeStyle: "short" }).format(ms);

  const act = async (run: () => Promise<void>): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setMessage(null);
    try {
      await run();
      await reload();
      return true;
    } catch (e) {
      if (e instanceof ContractorError && e.code === "link_inactive") {
        await reload();
        return false;
      }
      setMessage(refusal(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  async function sendComment(e: FormEvent): Promise<void> {
    e.preventDefault();
    const body = comment.trim();
    if (!body) return;
    if (await act(() => contractorWrite(token, "comments", { body }))) setComment("");
  }

  async function addPhotos(files: FileList | null): Promise<void> {
    if (!files || files.length === 0) return;
    const picked = [...files].slice(0, CONTRACTOR_PHOTOS_MAX);
    const form = new FormData();
    for (const f of picked) form.append("photo", f, f.name);
    await act(() => contractorWrite(token, "photos", form));
  }

  async function finish(): Promise<void> {
    const text = cause.trim();
    if (await act(() => contractorWrite(token, "done", text ? { cause: text } : {}))) {
      setFinishing(false);
    }
  }

  const priority = labels.priority[wo.priority as keyof typeof labels.priority] ?? wo.priority;
  const number = wo.number;
  const contractor = view.link.name;
  const until = dateTime(view.link.expires_at);

  return (
    <div className="contractor" data-testid="contractor">
      <header className="contractor__head">
        <p className="ui-muted">{view.org_name}</p>
        <p className="ui-mono">{number ? t`Work order ${number}` : t`Work order`}</p>
        <h1 className="ui-headline" data-testid="contractor-title">
          {wo.title}
        </h1>
        <p>
          {isWoStatus(wo.status) ? <WoStatusBadge status={wo.status} /> : wo.status}{" "}
          <span className="ui-muted">{t`For ${contractor}, until ${until}`}</span>
        </p>
      </header>

      <dl className="contractor__facts">
        {wo.asset ? (
          <>
            <dt>
              <Trans>Machine</Trans>
            </dt>
            <dd data-testid="contractor-asset">
              {wo.asset.code ? `${wo.asset.code} · ` : ""}
              {wo.asset.name}
            </dd>
          </>
        ) : null}
        {wo.asset?.location ? (
          <>
            <dt>
              <Trans>Place</Trans>
            </dt>
            <dd>{wo.asset.location}</dd>
          </>
        ) : null}
        <dt>
          <Trans>Site</Trans>
        </dt>
        <dd>{wo.site_name}</dd>
        <dt>
          <Trans>Priority</Trans>
        </dt>
        <dd>{priority}</dd>
        {wo.due_at !== null ? (
          <>
            <dt>
              <Trans>Due</Trans>
            </dt>
            <dd>{date(wo.due_at)}</dd>
          </>
        ) : null}
      </dl>

      {wo.description ? (
        <section className="contractor__card">
          <h2>
            <Trans>Description</Trans>
          </h2>
          <p className="wo__desc">{wo.description}</p>
        </section>
      ) : null}

      {message ? (
        <p className="ui-field__error" role="alert" data-testid="contractor-message">
          {message}
        </p>
      ) : null}

      {view.can.start || view.can.done ? (
        <div className="contractor__actions">
          {view.can.start ? (
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => void act(() => contractorWrite(token, "start"))}
              data-testid="contractor-start"
            >
              <Trans>Start the work</Trans>
            </Button>
          ) : null}
          {view.can.done && !finishing ? (
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => setFinishing(true)}
              data-testid="contractor-done"
            >
              <Trans>Mark done</Trans>
            </Button>
          ) : null}
        </div>
      ) : null}
      {finishing ? (
        <section className="contractor__card" data-testid="contractor-finish">
          <Field label={t`What did you find and do?`} htmlFor={ids.cause} hint={t`Optional.`}>
            <Textarea
              id={ids.cause}
              value={cause}
              rows={3}
              disabled={busy}
              onChange={(e) => setCause(e.target.value)}
              data-testid="contractor-cause"
            />
          </Field>
          <div className="contractor__actions">
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => void finish()}
              data-testid="contractor-done-confirm"
            >
              <Trans>Mark the work order done</Trans>
            </Button>
            <Button disabled={busy} onClick={() => setFinishing(false)}>
              <Trans>Cancel</Trans>
            </Button>
          </div>
        </section>
      ) : null}

      {view.checklist ? (
        <ContractorChecklist
          token={token}
          items={view.checklist.items}
          mayAnswer={view.can.answer}
          round={wo.round}
          busy={busy}
          act={act}
        />
      ) : null}

      {view.documents.length > 0 ? (
        <section className="contractor__card" data-testid="contractor-documents">
          <h2>
            <Trans>Documents</Trans>
          </h2>
          <ul className="vendor-list">
            {view.documents.map((d) => (
              <li key={d.id}>
                <a href={contractorFileUrl(token, d.sha)} target="_blank" rel="noreferrer">
                  {d.title}
                </a>
                <span className="ui-muted">{d.file_name}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="contractor__card" data-testid="contractor-photos">
        <h2>
          <Trans>Photos</Trans>
        </h2>
        {view.photos.length === 0 ? (
          <p className="ui-muted">
            <Trans>No photos yet.</Trans>
          </p>
        ) : (
          <ul className="contractor__photos">
            {view.photos.map((p) => {
              const added = dateTime(p.at);
              return (
                <li key={p.sha}>
                  <a href={contractorFileUrl(token, p.sha)} target="_blank" rel="noreferrer">
                    <img
                      src={contractorFileUrl(token, p.sha)}
                      alt={t`Added ${added}`}
                      loading="lazy"
                    />
                  </a>
                </li>
              );
            })}
          </ul>
        )}
        {view.can.photo ? (
          <Field label={t`Add photos`} htmlFor={ids.photos} hint={t`Up to three at a time.`}>
            <Input
              id={ids.photos}
              type="file"
              accept="image/*"
              multiple
              disabled={busy}
              data-testid="contractor-photo-input"
              onChange={(e) => {
                const files = e.currentTarget.files;
                void addPhotos(files).then(() => {
                  e.target.value = "";
                });
              }}
            />
          </Field>
        ) : null}
      </section>

      <section className="contractor__card" data-testid="contractor-comments">
        <h2>
          <Trans>Your notes</Trans>
        </h2>
        {view.comments.length === 0 ? (
          <p className="ui-muted">
            <Trans>The plant sees your notes on the work order.</Trans>
          </p>
        ) : (
          <ul className="vendor-list" data-testid="contractor-comment-list">
            {view.comments.map((c) => (
              <li key={`${c.at}-${c.body}`}>
                <span>{c.body}</span>
                <span className="ui-muted">{dateTime(c.at)}</span>
              </li>
            ))}
          </ul>
        )}
        {view.can.comment ? (
          <form onSubmit={(e) => void sendComment(e)} className="contractor__item">
            <Field label={t`Add a note`} htmlFor={ids.comment}>
              <Textarea
                id={ids.comment}
                value={comment}
                rows={3}
                maxLength={CONTRACTOR_COMMENT_MAX}
                disabled={busy}
                onChange={(e) => setComment(e.target.value)}
                data-testid="contractor-comment"
              />
            </Field>
            <Button
              type="submit"
              disabled={busy || !comment.trim()}
              data-testid="contractor-comment-send"
            >
              <Trans>Send the note</Trans>
            </Button>
          </form>
        ) : null}
      </section>
    </div>
  );
}

function ContractorChecklist({
  token,
  items,
  mayAnswer,
  round,
  busy,
  act,
}: {
  token: string;
  items: ContractorChecklistItem[];
  mayAnswer: boolean;
  round: boolean;
  busy: boolean;
  act: (run: () => Promise<void>) => Promise<boolean>;
}) {
  const shown = items.filter((i) => i.visible || i.kind === "section");
  let n = 0;
  return (
    <section className="contractor__card" data-testid="contractor-checklist">
      <h2>
        <Trans>Checklist</Trans>
      </h2>
      {round ? (
        <p className="ui-muted">
          <Trans>
            This job covers several machines; its checklist is answered in the plant's app.
          </Trans>
        </p>
      ) : null}
      <ol className="contractor__items">
        {shown.map((item) => {
          if (item.kind === "section") {
            return (
              <li key={item.id}>
                <strong>{item.label}</strong>
              </li>
            );
          }
          n += 1;
          return (
            <ChecklistRow
              key={item.id}
              number={n}
              token={token}
              item={item}
              mayAnswer={mayAnswer}
              busy={busy}
              act={act}
            />
          );
        })}
      </ol>
    </section>
  );
}

function ChecklistRow({
  number,
  token,
  item,
  mayAnswer,
  busy,
  act,
}: {
  number: number;
  token: string;
  item: ContractorChecklistItem;
  mayAnswer: boolean;
  busy: boolean;
  act: (run: () => Promise<void>) => Promise<boolean>;
}) {
  const { t } = useLingui();
  const inputId = useId();
  const [draft, setDraft] = useState("");
  const a = item.answer;
  const answerText =
    a === null
      ? t`Not answered`
      : a.pass !== undefined
        ? a.pass
          ? t`Pass`
          : t`Fail`
        : a.value !== undefined
          ? `${a.value}${item.unit ? ` ${item.unit}` : ""}`
          : a.text !== undefined
            ? a.text
            : a.photo_sha
              ? t`Photo added`
              : t`Answered`;
  const answer = (body: Record<string, unknown> | FormData) =>
    act(() => contractorWrite(token, "answers", body)).then((ok) => {
      if (ok) setDraft("");
    });
  const label = `${number}. ${item.label}${item.required ? " *" : ""}`;
  const limits =
    item.kind === "number" && (item.min !== null || item.max !== null)
      ? `${item.min ?? "…"} – ${item.max ?? "…"}${item.unit ? ` ${item.unit}` : ""}`
      : null;

  let input: React.ReactNode = null;
  if (mayAnswer) {
    switch (item.kind) {
      case "pass_fail":
        input = (
          <div className="contractor__item-row">
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void answer({ item_id: item.id, pass: true })}
              data-testid="contractor-pass"
            >
              <Trans>Pass</Trans>
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void answer({ item_id: item.id, pass: false })}
              data-testid="contractor-fail"
            >
              <Trans>Fail</Trans>
            </Button>
          </div>
        );
        break;
      case "text":
      case "number":
        input = (
          <div className="contractor__item-row">
            <label className="ui-visually-hidden" htmlFor={inputId}>
              {item.label}
            </label>
            <Input
              id={inputId}
              value={draft}
              inputMode={item.kind === "number" ? "decimal" : undefined}
              disabled={busy}
              onChange={(e) => setDraft(e.target.value)}
              data-testid="contractor-answer-input"
            />
            <Button
              size="sm"
              disabled={busy || !draft.trim()}
              onClick={() =>
                void answer(
                  item.kind === "number"
                    ? { item_id: item.id, value: draft.trim() }
                    : { item_id: item.id, text: draft.trim() },
                )
              }
              data-testid="contractor-answer-save"
            >
              <Trans>Save</Trans>
            </Button>
          </div>
        );
        break;
      case "photo":
        input = (
          <div className="contractor__item-row">
            <label className="ui-visually-hidden" htmlFor={inputId}>
              {item.label}
            </label>
            <Input
              id={inputId}
              type="file"
              accept="image/*"
              disabled={busy}
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                if (!file) return;
                const form = new FormData();
                form.append("item_id", item.id);
                form.append("photo", file, file.name);
                void answer(form);
              }}
            />
          </div>
        );
        break;
      default:
        input = (
          <p className="ui-muted">
            <Trans>Answered in the plant's app.</Trans>
          </p>
        );
    }
  }
  return (
    <li className="contractor__item" data-testid="contractor-item" data-item={item.id}>
      <span>{label}</span>
      {limits ? <span className="ui-muted">{limits}</span> : null}
      <span className={a === null ? "ui-muted" : undefined} data-testid="contractor-item-answer">
        {answerText}
      </span>
      {input}
    </li>
  );
}
