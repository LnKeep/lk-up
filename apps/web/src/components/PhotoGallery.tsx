// A record's photos (contracts §83.2): a thumbnail opens the photo's viewer — the photo large,
// **Mark up** for whoever may attach a photo to the record, **Show original** on a marked-up copy,
// Open full size, Close. A marked-up copy carries a «Marked up» chip and shows beside its original
// (the copy first). Restricted documents (§50) are not photos and never come here.

import "./photo-markup.css";
import { Trans, useLingui } from "@lingui/react/macro";
import type { CommentableEntity } from "@lkup/schema";
import type { AppendRow, EntityState } from "@lkup/sync";
import { Button, Dialog } from "@lkup/ui";
import { type ReactNode, useMemo, useState } from "react";
import { useBlobSrc } from "../lib/blobs.ts";
import { groupOrder, type PhotoGroup, type PhotoLink, rootOf } from "../lib/markup.ts";
import { useReplica } from "../sync/replica.ts";
import { PhotoMarkup } from "./PhotoMarkup.tsx";

/** The gallery's view of an `attachment_link` photo row; null for anything else. */
export function photoLinkOf(row: AppendRow): PhotoLink | null {
  const f = row.fields;
  if (f.kind !== "photo" || typeof f.blob_sha !== "string") return null;
  return {
    id: row.entity_id,
    sha: f.blob_sha,
    at: typeof f.at === "number" ? f.at : 0,
    source: typeof f.source_sha === "string" ? f.source_sha : null,
  };
}

function isLivePhotoRow(
  row: EntityState,
  entity: CommentableEntity,
  entityId: string,
): row is AppendRow {
  return (
    row.cls === "row" &&
    (row as AppendRow).retracted_by === null &&
    row.fields.entity === entity &&
    row.fields.entity_id === entityId &&
    row.fields.kind === "photo"
  );
}

/** The live photo links of one record, oldest first. */
export function usePhotoLinks(entity: CommentableEntity, entityId: string): PhotoLink[] {
  const rows = useReplica("attachment_link");
  return useMemo(
    () =>
      rows
        .filter((row) => isLivePhotoRow(row, entity, entityId))
        .flatMap((row) => {
          const link = photoLinkOf(row);
          return link ? [link] : [];
        })
        .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)),
    [rows, entity, entityId],
  );
}

/** Where the photos belong and whether the person may add a marked-up copy there. */
export interface PhotoPlace {
  entity: CommentableEntity;
  entityId: string;
  /** Every live photo link of the record (`usePhotoLinks`): the originals are found here. */
  links: readonly PhotoLink[];
  /** May append an `attachment_link` to the record (the matrix, as Add photo). */
  mayMarkUp: boolean;
}

export function PhotoThumb({
  link,
  place,
  imgClassName,
  alt,
  missing,
  original = false,
}: {
  link: PhotoLink;
  place: PhotoPlace;
  imgClassName: string;
  alt: string;
  /** What shows while the bytes are neither here nor reachable. */
  missing: ReactNode;
  /** Shown as the original beside its marked-up copy. */
  original?: boolean;
}) {
  const { t } = useLingui();
  const src = useBlobSrc(link.sha);
  const [open, setOpen] = useState(false);
  if (!src) return <>{missing}</>;
  return (
    <span className="photo-thumb-wrap">
      <button
        type="button"
        className={original ? "photo-thumb photo-thumb--original" : "photo-thumb"}
        onClick={() => setOpen(true)}
        data-sha={link.sha}
      >
        <img className={imgClassName} src={src} alt={alt} loading="lazy" />
        {link.source !== null ? (
          <span className="photo-chip" data-testid="photo-chip">
            {t`Marked up`}
          </span>
        ) : null}
      </button>
      {original ? <span className="photo-caption ui-muted">{t`Original`}</span> : null}
      {open ? <PhotoViewer link={link} place={place} onClose={() => setOpen(false)} /> : null}
    </span>
  );
}

/** One gallery group: the newest marked-up copy first (with its chip), the original last. */
export function PhotoGroupView({
  group,
  place,
  imgClassName,
  missing,
  altOf,
}: {
  group: PhotoGroup;
  place: PhotoPlace;
  imgClassName: string;
  missing: ReactNode;
  altOf: (link: PhotoLink) => string;
}) {
  const marked = group.markups.length > 0;
  return (
    <span className="photo-group" data-testid="photo-group">
      {groupOrder(group).map((link) => (
        <PhotoThumb
          key={link.id}
          link={link}
          place={place}
          imgClassName={imgClassName}
          alt={altOf(link)}
          missing={missing}
          original={marked && link.source === null}
        />
      ))}
    </span>
  );
}

/**
 * The photo large: Mark up (the editor over it), Show original / Show marked up on a copy whose
 * original is on this record, Open full size, Close.
 */
export function PhotoViewer({
  link,
  place,
  onClose,
}: {
  link: PhotoLink;
  place: PhotoPlace;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const root = rootOf(link, place.links);
  const original =
    root === null ? null : (place.links.find((l) => l.sha === root && l.source === null) ?? null);
  const [showOriginal, setShowOriginal] = useState(false);
  const [markingUp, setMarkingUp] = useState(false);
  const shown = showOriginal && original ? original : link;
  const src = useBlobSrc(shown.sha);

  if (markingUp) {
    return (
      <PhotoMarkup
        sha={shown.sha}
        sourceSha={root ?? link.sha}
        entity={place.entity}
        entityId={place.entityId}
        onClose={(saved) => (saved ? onClose() : setMarkingUp(false))}
      />
    );
  }

  const title =
    shown.source !== null ? t`Marked-up photo` : original ? t`Original photo` : t`Photo`;
  return (
    <Dialog
      title={title}
      onClose={onClose}
      closeLabel={t`Close`}
      className="photo-viewer"
      data-testid="photo-viewer"
      actions={
        <>
          {place.mayMarkUp ? (
            <Button variant="primary" onClick={() => setMarkingUp(true)}>
              <Trans>Mark up</Trans>
            </Button>
          ) : null}
          {original && link.source !== null ? (
            <Button onClick={() => setShowOriginal((v) => !v)}>
              {showOriginal ? <Trans>Show marked up</Trans> : <Trans>Show original</Trans>}
            </Button>
          ) : null}
          {src ? (
            <a className="ui-btn ui-btn--secondary" href={src} target="_blank" rel="noreferrer">
              <Trans>Open full size</Trans>
            </a>
          ) : null}
          <Button onClick={onClose}>
            <Trans>Close</Trans>
          </Button>
        </>
      }
    >
      {src ? (
        <img
          className="photo-viewer__img"
          src={src}
          alt={title}
          data-testid="photo-viewer-img"
          data-sha={shown.sha}
        />
      ) : (
        <p className="ui-muted">
          <Trans>Photo will appear when the device is online.</Trans>
        </p>
      )}
    </Dialog>
  );
}
