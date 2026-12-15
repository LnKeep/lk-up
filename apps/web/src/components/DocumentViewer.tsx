// One revision's file on screen (contracts §27): PDFs in the in-app viewer (the `<iframe>` the
// probe uses) with "Full screen" and "Open in a new tab" beside it (`PdfViewer.tsx`, shared with
// the restricted viewer); other types as a download. The file comes from `useDocumentFile`: this
// device's copy first, a download while online, else the note that the document is not on this
// device.

import "../pages/documents.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { useDocumentFile } from "../lib/doc-open.ts";
import type { FetchBlob } from "../lib/doc-prefetch.ts";
import { isPdf, type RevisionRow } from "../lib/documents.tsx";
import { PdfViewer } from "./PdfViewer.tsx";

export function DocumentViewer({
  revision,
  fetchBlob,
  full,
  onFullChange,
}: {
  revision: RevisionRow;
  fetchBlob?: FetchBlob;
  /** Full screen held by the page (its bottom bar's Open); the viewer holds it otherwise. */
  full?: boolean;
  onFullChange?: (full: boolean) => void;
}) {
  const { t } = useLingui();
  const file = useDocumentFile(revision, fetchBlob);
  if (file.state === "loading") {
    return (
      <p className="ui-muted doc-viewer__note" aria-live="polite" data-testid="doc-viewer">
        <Trans>Opening…</Trans>
      </p>
    );
  }
  if (file.state === "missing") {
    return (
      <p className="doc-viewer__note" role="status" data-testid="doc-missing">
        <Trans>This document is not on this device. Pin it, or open it once while online.</Trans>
      </p>
    );
  }
  const name = revision.file_name;
  if (isPdf(revision.mime, name)) {
    return (
      <PdfViewer
        url={file.url}
        name={name}
        source={file.source}
        testId="doc-viewer"
        full={full}
        onFullChange={onFullChange}
      />
    );
  }
  return (
    <div className="doc-viewer" data-testid="doc-viewer" data-source={file.source}>
      <a href={file.url} download={name} className="ui-btn ui-btn--primary">
        {t`Download ${name}`}
      </a>
    </div>
  );
}
