// Voice notes on a record (contracts §161.4): the live `audio` attachment links of a work order, a
// request or a machine, a player for each, and the section that lists them with the Record button.
// The player does not point `<audio>` at `/blobs/:sha`: that route answers no `Range` and Safari and
// the iPhone app's web view refuse to play media without it, so the bytes are fetched with the bearer
// header (or taken from the device's own queue, offline) and played from an object URL.

import "./voice.css";
import { Trans, useLingui } from "@lingui/react/macro";
import type { CommentableEntity } from "@lkup/schema";
import type { AppendRow, EntityState } from "@lkup/sync";
import { useEffect, useMemo, useState } from "react";
import { usePhotoBytes } from "../lib/blobs.ts";
import { formatClock, voiceSupported } from "../lib/voice.ts";
import { useAuthorNames } from "../lib/work-orders.tsx";
import { formatDateTime } from "../pages/settings/shared.tsx";
import { useReplica } from "../sync/replica.ts";
import { VoiceRecorder } from "./VoiceRecorder.tsx";

/** A voice note as a record shows it. */
export interface VoiceLink {
  /** The `attachment_link` row. */
  id: string;
  sha: string;
  at: number;
  by: string;
}

/** The voice-note view of an `attachment_link` row; null for anything else (a photo, a file). */
export function voiceLinkOf(row: EntityState): VoiceLink | null {
  if (row.cls !== "row") return null;
  const f = (row as AppendRow).fields;
  if (f.kind !== "audio" || typeof f.blob_sha !== "string") return null;
  return {
    id: row.entity_id,
    sha: f.blob_sha,
    at: typeof f.at === "number" ? f.at : 0,
    by: typeof f.by === "string" ? f.by : "",
  };
}

/** The live voice notes of one record, oldest first. */
export function useVoiceLinks(entity: CommentableEntity, entityId: string): VoiceLink[] {
  const rows = useReplica("attachment_link");
  return useMemo(
    () =>
      rows
        .filter(
          (row) =>
            row.cls === "row" &&
            (row as AppendRow).retracted_by === null &&
            row.fields.entity === entity &&
            row.fields.entity_id === entityId,
        )
        .flatMap((row) => {
          const link = voiceLinkOf(row);
          return link ? [link] : [];
        })
        .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)),
    [rows, entity, entityId],
  );
}

/** An object URL for `blob`, revoked when the blob changes or the component goes. */
function useObjectUrl(blob: Blob | null): string | null {
  const [made, setMade] = useState<{ blob: Blob; url: string } | null>(null);
  useEffect(() => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    setMade({ blob, url });
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return made && made.blob === blob ? made.url : null;
}

/** One voice note: a normal audio player, with its length when the browser reports one. */
export function VoicePlayer({ sha }: { sha: string }) {
  const { t } = useLingui();
  const { blob, state } = usePhotoBytes(sha);
  const url = useObjectUrl(blob);
  const [length, setLength] = useState<number | null>(null);
  if (state === "missing") {
    return (
      <span className="ui-muted wo__photo-missing" data-testid="voice-missing">
        <Trans>Voice note will appear when the device is online.</Trans>
      </span>
    );
  }
  if (!url) {
    return (
      <span className="ui-muted wo__photo-missing">
        <Trans>Loading the voice note…</Trans>
      </span>
    );
  }
  return (
    <span className="voice-player" data-testid="voice-player" data-sha={sha}>
      {/* biome-ignore lint/a11y/useMediaCaption: a voice note has no transcript (contracts §161, Not here) */}
      <audio
        className="voice__audio"
        controls
        preload="metadata"
        src={url}
        aria-label={t`Voice note`}
        onLoadedMetadata={(e) => {
          // Chrome's WebM reports Infinity: then there is no length to show.
          const d = e.currentTarget.duration;
          setLength(Number.isFinite(d) && d > 0 ? d : null);
        }}
      />
      {length !== null ? (
        <span className="voice-player__length ui-mono ui-muted" data-testid="voice-length">
          {formatClock(length)}
        </span>
      ) : null}
    </span>
  );
}

/**
 * The «Voice notes» section of a request or a machine: every note of the record (whoever reads the
 * record hears it) and, for whoever may attach to it, the Record button. Nothing at all when there is
 * no note and nothing to add with.
 */
export function VoiceNotes({
  entity,
  entityId,
  mayAdd,
}: {
  entity: CommentableEntity;
  entityId: string;
  /** May append an `attachment_link` to the record (the matrix, as Add photo). */
  mayAdd: boolean;
}) {
  const { i18n } = useLingui();
  const links = useVoiceLinks(entity, entityId);
  const authors = useAuthorNames();
  const canRecord = mayAdd && voiceSupported();
  if (links.length === 0 && !canRecord) return null;
  return (
    <section
      className="wo__section voice-notes"
      aria-labelledby={`voice-notes-${entityId}`}
      data-testid="voice-notes"
    >
      <h2 id={`voice-notes-${entityId}`} className="wo__section-title">
        <Trans>Voice notes</Trans>
      </h2>
      {links.length === 0 ? (
        <p className="ui-muted">
          <Trans>No voice notes.</Trans>
        </p>
      ) : (
        <ul className="voice-notes__list" data-testid="voice-notes-list">
          {links.map((link) => {
            const name = authors.get(link.by) ?? "";
            return (
              <li key={link.id} className="voice-notes__item">
                <VoicePlayer sha={link.sha} />
                <span className="voice-notes__meta ui-muted">
                  {name ? `${name} · ` : ""}
                  {formatDateTime(link.at, i18n.locale)}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {canRecord ? <VoiceRecorder entity={entity} entityId={entityId} /> : null}
    </section>
  );
}
