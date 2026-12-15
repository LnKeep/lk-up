// The Documents section of the asset, location and work-order pages (contracts §27): the documents
// linked to the record — for a work order also those linked to its asset — pinned first, each with
// its kind, a "Pinned" mark, "Available offline" when its current revision is on this device, and
// Open (the viewer right under the row: a pinned manual opens here offline, criterion 3).
// Technicians and up get Add document (`/documents/new?asset=` …) and Link existing (a document of
// the site, optionally pinned).

import "../pages/documents.css";
import { Trans, useLingui } from "@lingui/react/macro";
import type { DocumentLinkEntity } from "@lkup/schema";
import { Button, Select, StatusBadge } from "@lkup/ui";
import { useId, useState } from "react";
import { Link } from "react-router";
import { useOfflineAvailability } from "../lib/doc-open.ts";
import {
  currentRevisionOf,
  type LinkTarget,
  linkedDocuments,
  linkWrite,
  mayWriteDocuments,
  useDocumentIndex,
  useDocumentKindLabels,
} from "../lib/documents.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor } from "../sync/replica.ts";
import { DocumentViewer } from "./DocumentViewer.tsx";
import { onlyWithModule } from "./ModuleOnly.tsx";
import { usePinRefusal } from "./OfflineRoom.tsx";

const NEW_PARAM: Record<DocumentLinkEntity, string> = {
  asset: "asset",
  location: "location",
  work_order: "work_order",
};

function DocumentsSectionBody({
  entity,
  entityId,
  siteId,
  assetId = null,
}: {
  entity: DocumentLinkEntity;
  entityId: string;
  siteId: string | null;
  /** A work order's asset: its documents are listed too. */
  assetId?: string | null;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const index = useDocumentIndex();
  const kinds = useDocumentKindLabels();
  const available = useOfflineAvailability();
  const pinRefusal = usePinRefusal();
  const titleId = useId();
  const pickId = useId();
  const pinId = useId();
  const [openId, setOpenId] = useState<string | null>(null);
  const [linking, setLinking] = useState(false);
  const [choice, setChoice] = useState("");
  const [pin, setPin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const target: LinkTarget = { entity, id: entityId };
  const targets: LinkTarget[] = assetId ? [target, { entity: "asset", id: assetId }] : [target];
  const items = linkedDocuments(index, targets);
  const mayWrite = mayWriteDocuments(actor, siteId);
  const direct = new Set(items.filter((i) => i.direct).map((i) => i.document.id));
  const candidates = index.documents.filter((d) => d.site_id === siteId && !direct.has(d.id));

  async function linkChosen(): Promise<void> {
    const doc = index.byId.get(choice);
    if (!doc || busy) return;
    const write = linkWrite(index, doc, target, pin);
    setBusy(true);
    setError(null);
    try {
      // Contracts §74.2: a pin that does not fit this device's room is refused, nothing written.
      const revision = pin ? currentRevisionOf(doc, index) : null;
      const refusal = revision
        ? await pinRefusal({ sha: revision.blob_sha, size: revision.size })
        : null;
      if (refusal !== null) {
        setError(refusal);
        return;
      }
      if (write) await sync.write(write);
      setLinking(false);
      setChoice("");
      setPin(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      id={entity === "asset" ? "asset-documents" : undefined}
      className="wo__section docs-section"
      aria-labelledby={titleId}
    >
      <h2 id={titleId} className="wo__section-title">
        <Trans>Documents</Trans>
      </h2>
      {items.length === 0 ? (
        <p className="ui-muted wo__desc">
          <Trans>No documents linked yet.</Trans>
        </p>
      ) : (
        <ul className="docs-list" data-testid="docs-section">
          {items.map((item) => {
            const doc = item.document;
            const offline = available(item.revision?.blob_sha);
            const open = openId === doc.id;
            return (
              <li
                key={doc.id}
                className="docs-list__item"
                data-testid="doc-row"
                data-pinned={item.pinned || undefined}
              >
                <div className="docs-list__row">
                  <Link to={`/documents/${doc.id}`} className="docs-list__title">
                    {doc.title}
                  </Link>
                  <span className="docs-list__meta ui-muted">
                    {kinds[doc.kind]}
                    {!item.direct ? (
                      <>
                        {" · "}
                        <Trans>from the asset</Trans>
                      </>
                    ) : null}
                  </span>
                  <span className="docs-list__marks">
                    {item.pinned ? (
                      <StatusBadge tone="neutral">
                        {t({ message: "Pinned", context: "document link" })}
                      </StatusBadge>
                    ) : null}
                    {offline ? (
                      <StatusBadge tone="run" data-testid="doc-offline">
                        {t`Available offline`}
                      </StatusBadge>
                    ) : null}
                  </span>
                  {item.revision ? (
                    <Button
                      size="sm"
                      aria-expanded={open}
                      onClick={() => setOpenId(open ? null : doc.id)}
                    >
                      {open ? (
                        <Trans>Close</Trans>
                      ) : (
                        <Trans context="verb: open the document">Open</Trans>
                      )}
                    </Button>
                  ) : (
                    <span className="ui-muted docs-list__meta">
                      <Trans>No file yet</Trans>
                    </span>
                  )}
                </div>
                {open && item.revision ? <DocumentViewer revision={item.revision} /> : null}
              </li>
            );
          })}
        </ul>
      )}
      {mayWrite ? (
        <div className="docs-section__actions">
          <Link
            to={`/documents/new?${NEW_PARAM[entity]}=${encodeURIComponent(entityId)}`}
            className="ui-btn ui-btn--secondary ui-btn--sm"
          >
            {t`Add document`}
          </Link>
          {candidates.length > 0 && !linking ? (
            <Button size="sm" onClick={() => setLinking(true)}>
              <Trans>Link existing</Trans>
            </Button>
          ) : null}
        </div>
      ) : null}
      {linking ? (
        <div className="docs-link" data-testid="docs-link">
          <label className="ui-field__label" htmlFor={pickId}>
            {t`Document`}
          </label>
          <Select
            id={pickId}
            value={choice}
            onChange={(e) => setChoice(e.target.value)}
            disabled={busy}
          >
            <option value="">{t`Choose a document`}</option>
            {candidates.map((d) => (
              <option key={d.id} value={d.id}>
                {d.title}
              </option>
            ))}
          </Select>
          <label className="docs-link__pin" htmlFor={pinId}>
            <input
              id={pinId}
              type="checkbox"
              checked={pin}
              onChange={(e) => setPin(e.target.checked)}
              disabled={busy}
            />{" "}
            <Trans>Pin: keep it on every device offline</Trans>
          </label>
          <div className="docs-link__actions">
            <Button
              variant="primary"
              size="sm"
              disabled={busy || choice === ""}
              onClick={() => void linkChosen()}
            >
              <Trans>Link</Trans>
            </Button>
            <Button size="sm" disabled={busy} onClick={() => setLinking(false)}>
              <Trans>Cancel</Trans>
            </Button>
          </div>
          {error ? (
            <p className="ui-field__error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** Contracts §95.1: only while the documents module is on. */
export const DocumentsSection = onlyWithModule("documents", DocumentsSectionBody);
