// Comments on an asset or a location (contracts §47): the record's live comments, oldest first,
// with mentions as chips, and the composer with the mention picker. Everyone who can read the
// record may comment (the matrix's `via-parent` rule). The asset page already lists its comments
// in the history, so it places the composer alone (`list={false}`).

import { Trans, useLingui } from "@lingui/react/macro";
import { canWrite } from "@lkup/schema";
import type { AppendRow } from "@lkup/sync";
import { Button } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { useAuthorNames } from "../lib/work-orders.tsx";
import { formatDateTime } from "../pages/settings/shared.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useRecord, useReplica } from "../sync/replica.ts";
import { MentionText } from "./MentionText.tsx";
import { MentionTextarea } from "./MentionTextarea.tsx";

export type CommentedEntity = "asset" | "location";

export interface CommentsSectionProps {
  entity: CommentedEntity;
  entityId: string;
  /** Whose names the picker offers. */
  siteId: string | null;
  /** Whether to list the comments above the composer; default yes. */
  list?: boolean;
}

/** The live comments of the record, oldest first. */
export function useCommentsOf(entity: CommentedEntity, entityId: string): AppendRow[] {
  const rows = useReplica("comment");
  return useMemo(
    () =>
      rows
        .filter(
          (row): row is AppendRow =>
            row.cls === "row" &&
            row.fields.entity === entity &&
            row.fields.entity_id === entityId &&
            row.retracted_by === null,
        )
        .sort((a, b) => Number(a.fields.at) - Number(b.fields.at)),
    [rows, entity, entityId],
  );
}

export function CommentsSection({ entity, entityId, siteId, list = true }: CommentsSectionProps) {
  const { t, i18n } = useLingui();
  const comments = useCommentsOf(entity, entityId);
  const people = useAuthorNames();
  const titleId = useId();
  // Contracts §68.1: the composer asks the matrix — a viewer reads the comments, adds none.
  const actor = useActor();
  const record = useRecord(entity, entityId);
  const mayComment =
    actor !== null &&
    record !== undefined &&
    canWrite(actor, "comment", "append", { entity, entity_id: entityId }, undefined, {
      parent: () => ({ id: entityId, ...record.fields }),
    }).ok;
  if (!list && !mayComment) return null;
  return (
    <section className="wo__section" aria-labelledby={titleId} data-testid="comments">
      <h2 id={titleId} className="wo__section-title">
        {list ? <Trans>Comments</Trans> : <Trans>Add a comment</Trans>}
      </h2>
      {list ? (
        comments.length === 0 ? (
          <p className="ui-muted wo__desc">
            <Trans>No comments yet.</Trans>
          </p>
        ) : (
          <ol className="wo__history" data-testid="comments-list">
            {comments.map((row) => {
              const by = fieldString(row, "by") ?? row.actor_id;
              return (
                <li
                  key={row.entity_id}
                  className="wo__event wo__event--comment"
                  data-kind="comment"
                >
                  <p className="wo__comment">
                    <MentionText body={fieldString(row, "body") ?? ""} />
                  </p>
                  <span className="wo__event-meta ui-muted">
                    {people.get(by) ? `${people.get(by)} · ` : ""}
                    {formatDateTime(Number(row.fields.at), i18n.locale)}
                  </span>
                </li>
              );
            })}
          </ol>
        )
      ) : null}
      {mayComment ? (
        <CommentComposer entity={entity} entityId={entityId} siteId={siteId} label={t`Comment`} />
      ) : null}
    </section>
  );
}

/** The composer alone: one `comment` append with the mentions as markup. */
export function CommentComposer({
  entity,
  entityId,
  siteId,
  label,
}: {
  entity: CommentedEntity;
  entityId: string;
  siteId: string | null;
  label: string;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const id = useId();
  const [draft, setDraft] = useState({ text: "", body: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const body = draft.body.trim();
    if (body === "" || busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "comment",
        kind: "append",
        payload: { entity, entity_id: entityId, body },
      });
      setDraft({ text: "", body: "" });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(t`The comment could not be saved: ${message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="req-comment"
      onSubmit={(e) => void onSubmit(e)}
      aria-label={t`Add a comment`}
      data-testid="comment-composer"
    >
      <label className="ui-visually-hidden" htmlFor={id}>
        {label}
      </label>
      <MentionTextarea
        id={id}
        rows={2}
        value={draft.text}
        siteId={siteId}
        placeholder={t`Add a comment… @ mentions a colleague`}
        maxLength={20_000}
        disabled={busy}
        onChange={(text, body) => {
          setDraft({ text, body });
          setError(null);
        }}
      />
      <Button type="submit" size="sm" disabled={busy || draft.text.trim() === ""}>
        <Trans>Add comment</Trans>
      </Button>
      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
