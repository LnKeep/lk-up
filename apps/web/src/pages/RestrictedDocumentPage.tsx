// `/documents/restricted/:id` (contracts §50), online only: the header with the Restricted lamp,
// the note that restricted means online only (nothing to switch on), the facts and the
// description; the revisions (newest first) with Open — a PDF in the in-app frame by its server
// URL with `?token=` (in the phone app: the bytes by the bearer header, held in memory as a `blob:`
// URL like a general document's, contracts §60.4) and Full screen like a general document; the
// bottom bar's Open opens the current revision straight in Full screen; other files download on the
// web, while the phone app shows a restricted image or text file in memory and names any other type
// with the line that it opens on a computer (contracts §61.1: no `?token=` URL ever reaches the
// app's DOM); the server answers `no-store`, so nothing is kept in Cache Storage — and, for the
// admin, Upload new revision, Grants (add a technician or manager of the site, revoke) and Access
// (General / Restricted, with the warning; `DocumentAccess`, also on the general page).
// A technician with a grant sees "You have access". The page never reads the replica for the
// document and never touches the document cache.

import "./documents.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { DOCUMENT_LABEL_MAX, DOCUMENT_NOTE_MAX, siteRoleGroups } from "@lkup/schema";
import {
  Button,
  Dialog,
  EmptyState,
  Field,
  Input,
  PageHeader,
  Select,
  StatusBadge,
  Textarea,
} from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useState } from "react";
import { Link, useParams } from "react-router";
import { DocumentAccess, OnlineOnlyNote } from "../components/DocumentAccess.tsx";
import { PdfViewer } from "../components/PdfViewer.tsx";
import { tooLargeMb, useMaxFileBytes, useMaxFileMb } from "../lib/blobs.ts";
import { useOnline } from "../lib/doc-open.ts";
import { type FileKind, fileKind, isPdf, useDocumentKindLabels } from "../lib/documents.tsx";
import {
  grantCandidates,
  type RestrictedDocumentDetail,
  type RestrictedRevision,
  restrictedFileUrl,
  useRestrictedDocsApi,
} from "../lib/restricted-documents.ts";
import { isNativeShell } from "../lib/server.ts";
import { getSessionToken } from "../lib/session.ts";
import { usePersonNames, useSiteNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor, useReplica } from "../sync/replica.ts";
import { isSyncError } from "../sync/transport.ts";
import { formatBytes, formatDateTime } from "./settings/shared.tsx";

type Loaded =
  | { state: "loading" }
  | { state: "ready"; detail: RestrictedDocumentDetail }
  | { state: "error"; status: number | null; code: string | null };

export function RestrictedDocumentPage() {
  const { t } = useLingui();
  const { id = "" } = useParams();
  const actor = useActor();
  const online = useOnline();
  const api = useRestrictedDocsApi();
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [generation, setGeneration] = useState(0);
  const reload = useCallback(() => setGeneration((g) => g + 1), []);
  const sync = useSync();
  // Asked only once the person is known to be a technician or up somewhere (contracts §68.2): an
  // operator or a viewer (or a person whose role is not known yet) never sends the request.
  const mayAsk =
    actor !== null &&
    siteRoleGroups(actor).some((g) => ["technician", "manager", "admin"].includes(g.role));

  // biome-ignore lint/correctness/useExhaustiveDependencies: `generation` asks for a fresh read
  useEffect(() => {
    if (!online || !mayAsk) return;
    let live = true;
    setLoaded((prev) =>
      prev.state === "ready" && prev.detail.document.id === id ? prev : { state: "loading" },
    );
    api
      .get(id)
      .then((detail) => {
        if (live) setLoaded({ state: "ready", detail });
      })
      .catch((e: unknown) => {
        if (!live) return;
        setLoaded(
          isSyncError(e)
            ? { state: "error", status: e.status, code: e.code }
            : { state: "error", status: null, code: null },
        );
      });
    return () => {
      live = false;
    };
  }, [api, id, online, mayAsk, generation]);

  const back = (
    <Link to="/documents" className="ui-btn ui-btn--secondary">
      {t`Back to documents`}
    </Link>
  );
  const notFound = (
    <>
      <PageHeader title={t`Document`} />
      <EmptyState
        title={<Trans>Document not found</Trans>}
        description={
          <Trans>
            It may belong to another site, it was deleted, or it has not reached this device yet.
          </Trans>
        }
        action={back}
      />
    </>
  );
  if (actor === null && sync.state.lastSyncAt === null && !sync.state.lastError) {
    return (
      <p className="shell-note ui-muted" aria-live="polite">
        <Trans>Waiting for the first sync…</Trans>
      </p>
    );
  }
  // An operator never learns of a restricted document (plan 4.3 item 11).
  if (!mayAsk) return notFound;
  if (!online || (loaded.state === "error" && loaded.status === null)) {
    return (
      <>
        <PageHeader title={t`Restricted document`} />
        <EmptyState
          title={<Trans>Available online only</Trans>}
          description={
            <Trans>
              A restricted document is kept on the server only and never stored on this device.
              Connect to open it.
            </Trans>
          }
          action={back}
        />
      </>
    );
  }
  if (loaded.state === "loading") {
    return (
      <p className="shell-note ui-muted" aria-live="polite">
        <Trans>Loading…</Trans>
      </p>
    );
  }
  if (loaded.state === "error") {
    if (loaded.status === 403) {
      return (
        <>
          <PageHeader title={t`Restricted document`} />
          <EmptyState
            title={<Trans>You do not have access to this document</Trans>}
            description={<Trans>An administrator grants access to restricted documents.</Trans>}
            action={back}
          />
        </>
      );
    }
    return notFound;
  }
  return (
    <RestrictedScreen detail={loaded.detail} admin={actor?.role === "admin"} onChanged={reload} />
  );
}

type Panel = "upload" | "grant" | null;

function RestrictedScreen({
  detail,
  admin,
  onChanged,
}: {
  detail: RestrictedDocumentDetail;
  admin: boolean;
  onChanged: () => void;
}) {
  const { t, i18n } = useLingui();
  const locale = i18n.locale;
  const kinds = useDocumentKindLabels();
  const names = usePersonNames();
  const sites = useSiteNames();
  const ids = { revisions: useId(), grants: useId(), viewer: useId() };
  const { document: doc, revisions } = detail;
  const [viewing, setViewing] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const [panel, setPanel] = useState<Panel>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const viewed = viewing ? (revisions.find((r) => r.id === viewing) ?? null) : null;
  const current = doc.current_revision;
  const api = useRestrictedDocsApi();

  const revisionName = (r: { label: string | null; at: number }) =>
    r.label ?? new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(r.at);

  async function run(action: () => Promise<unknown>): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await action();
      return true;
    } catch (e) {
      setError(
        isSyncError(e)
          ? t`The server refused the request (${e.code}).`
          : t`Could not reach the server. Check the connection and try again.`,
      );
      return false;
    } finally {
      setBusy(false);
    }
  }

  /**
   * A revision in the viewer: from its row, in the page (scrolled to, below the top rail —
   * `scroll-margin-top` of `.doc-viewer-section`); from the bottom bar's Open, a PDF straight in
   * Full screen (contracts §60.4: on the phone that Open looked like it did nothing).
   */
  function openRevision(revisionId: string, inFull = false): void {
    setViewing(revisionId);
    setFull(inFull);
    if (inFull) return;
    globalThis.requestAnimationFrame?.(() =>
      document.getElementById(ids.viewer)?.scrollIntoView?.({ block: "start" }),
    );
  }

  return (
    <div className="wo" data-testid="restricted-document">
      <PageHeader
        title={doc.title}
        label={kinds[doc.kind] ?? doc.kind}
        actions={
          <StatusBadge tone="warn" data-testid="restricted-lamp">
            {t`Restricted`}
          </StatusBadge>
        }
      />
      <OnlineOnlyNote />
      <dl className="wo__facts">
        <dt>{t`Site`}</dt>
        <dd>{sites.get(doc.site_id) ?? "—"}</dd>
        <dt>{t`Current revision`}</dt>
        <dd data-testid="restricted-current">
          {current ? (
            `${revisionName(current)} · ${current.file_name} · ${formatBytes(current.size, locale)}`
          ) : (
            <span className="ui-muted">{t`No file yet`}</span>
          )}
        </dd>
        <dt>{t({ message: "Updated", context: "document" })}</dt>
        <dd>{formatDateTime(doc.updated_at, locale)}</dd>
      </dl>
      {doc.description ? <p className="wo__desc">{doc.description}</p> : null}

      {viewed ? (
        <section id={ids.viewer} className="wo__section doc-viewer-section" aria-label={t`Viewer`}>
          <h2 className="wo__section-title">
            {revisionName(viewed)} · {viewed.file_name}
          </h2>
          <RestrictedViewer
            key={viewed.id}
            documentId={doc.id}
            revision={viewed}
            full={full}
            onFullChange={setFull}
          />
        </section>
      ) : null}

      <section className="wo__section" aria-labelledby={ids.revisions}>
        <h2 id={ids.revisions} className="wo__section-title">
          <Trans>Revisions</Trans>
        </h2>
        {panel === "upload" ? (
          <UploadPanel
            documentId={doc.id}
            onDone={() => {
              setPanel(null);
              setViewing(null);
              onChanged();
            }}
            onCancel={() => setPanel(null)}
          />
        ) : null}
        {revisions.length === 0 ? (
          <p className="ui-muted wo__desc">
            <Trans>No file yet.</Trans>
          </p>
        ) : (
          <ol className="docs-list" data-testid="restricted-revisions">
            {revisions.map((rev) => (
              <li key={rev.id} className="docs-list__item" data-testid="restricted-revision">
                <div className="docs-list__row">
                  <span className="docs-list__title">{revisionName(rev)}</span>
                  <span className="docs-list__meta ui-muted">
                    {rev.file_name} · {formatBytes(rev.size, locale)} ·{" "}
                    {names.get(rev.by) ?? t`Someone`} · {formatDateTime(rev.at, locale)}
                  </span>
                  <span className="docs-list__marks">
                    {current?.id === rev.id ? (
                      <StatusBadge tone="run">{t`Current`}</StatusBadge>
                    ) : null}
                  </span>
                  <Button size="sm" onClick={() => openRevision(rev.id)}>
                    <Trans context="verb: open the document">Open</Trans>
                  </Button>
                </div>
                {rev.note ? <p className="docs-list__note">{rev.note}</p> : null}
              </li>
            ))}
          </ol>
        )}
        {admin && panel !== "upload" ? (
          <div className="docs-section__actions">
            <Button onClick={() => setPanel("upload")}>
              <Trans>Upload new revision</Trans>
            </Button>
          </div>
        ) : null}
      </section>

      <section className="wo__section" aria-labelledby={ids.grants} data-testid="restricted-grants">
        <h2 id={ids.grants} className="wo__section-title">
          <Trans>Grants</Trans>
        </h2>
        {admin ? (
          <>
            {(doc.grants ?? []).length === 0 ? (
              <p className="ui-muted wo__desc">
                <Trans>
                  Nobody besides the administrators yet. Grant a technician or a manager of the
                  site.
                </Trans>
              </p>
            ) : (
              <ul className="docs-list">
                {(doc.grants ?? []).map((g) => (
                  <li key={g.person_id} className="docs-list__item" data-testid="restricted-grant">
                    <div className="docs-list__row">
                      <span className="docs-list__title">
                        {g.name || names.get(g.person_id) || g.person_id.slice(-6)}
                      </span>
                      <span className="docs-list__meta ui-muted">
                        {t`granted ${formatDateTime(g.granted_at, locale)}`}
                      </span>
                      <span className="docs-list__actions">
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              await api.revokeGrant(doc.id, g.person_id);
                              onChanged();
                            })
                          }
                        >
                          <Trans>Revoke</Trans>
                        </Button>
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <div className="docs-section__actions">
              <Button onClick={() => setPanel("grant")} disabled={busy}>
                <Trans>Grant access</Trans>
              </Button>
            </div>
          </>
        ) : (
          <p className="wo__desc" data-testid="restricted-you-have-access">
            <Trans>You have access.</Trans>
          </p>
        )}
      </section>

      {admin ? <DocumentAccess documentId={doc.id} current="restricted" /> : null}

      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}

      {panel === "grant" ? (
        <GrantDialog
          siteId={doc.site_id}
          granted={new Set((doc.grants ?? []).map((g) => g.person_id))}
          onClose={() => setPanel(null)}
          onGrant={async (personId) => {
            const done = await run(() => api.addGrant(doc.id, personId));
            if (done) {
              setPanel(null);
              onChanged();
            }
          }}
          busy={busy}
        />
      ) : null}

      <nav className="wo__actions" aria-label={t`Document actions`}>
        <div className="wo__buttons">
          {current ? (
            <Button
              variant="primary"
              onClick={() => openRevision(current.id, opensInFull(current.mime, current.file_name))}
            >
              <Trans context="verb: open the document">Open</Trans>
            </Button>
          ) : null}
        </div>
      </nav>
    </div>
  );
}

/**
 * Whether the viewer of this file has Full screen (the bottom bar's Open goes straight to it): a
 * PDF anywhere; an image or plain text in the phone app (contracts §61.1).
 */
function opensInFull(mime: string, fileName: string): boolean {
  const kind = fileKind(mime, fileName);
  return kind === "pdf" || (isNativeShell() && (kind === "image" || kind === "text"));
}

/**
 * The file. On the web by its server URL (`?token=`): a PDF in the in-app frame with Full screen
 * and "Open in a new tab" (`PdfViewer`, shared with general documents), anything else as a
 * download. In the phone app (contracts §60.4, §61.1) never a `?token=` URL — the app would hand it
 * to Safari: a PDF, an image or plain text comes once by the bearer header into memory and is shown
 * in the page and in Full screen; any other type is named with the line that it opens on a
 * computer, no download and no share sheet. The server answers `no-store`; no Cache Storage. Full
 * screen keeps the same frame: one viewing, one load, one audit row.
 */
function RestrictedViewer({
  documentId,
  revision,
  full,
  onFullChange,
}: {
  documentId: string;
  revision: RestrictedRevision;
  full: boolean;
  onFullChange: (full: boolean) => void;
}) {
  const { t } = useLingui();
  const token = getSessionToken();
  if (!token) {
    return (
      <p className="doc-viewer__note" role="status">
        <Trans>Sign in again to open this document.</Trans>
      </p>
    );
  }
  const name = revision.file_name;
  if (isNativeShell()) {
    return (
      <RestrictedFile
        documentId={documentId}
        revision={revision}
        webUrl={null}
        full={full}
        onFullChange={onFullChange}
      />
    );
  }
  const url = restrictedFileUrl(documentId, revision.id, token);
  if (isPdf(revision.mime, name)) {
    // The same viewer as a general document, Full screen included.
    return (
      <RestrictedFile
        documentId={documentId}
        revision={revision}
        webUrl={url}
        full={full}
        onFullChange={onFullChange}
      />
    );
  }
  return (
    <div className="doc-viewer" data-testid="restricted-viewer" data-source="server">
      <a
        href={url}
        download={name}
        target="_blank"
        rel="noopener noreferrer"
        className="ui-btn ui-btn--primary"
      >
        {t`Download ${name}`}
      </a>
    </div>
  );
}

type FileSource =
  | { state: "loading" }
  | { state: "ready"; url: string }
  /** A type the app does not show: opened on the server (one audit row), nothing kept. */
  | { state: "opened" }
  /** `code`: the server's refusal (`no_grant` after a revoke…), null when it was not reached. */
  | { state: "failed"; code: string | null };

/** The type the bytes are shown as in memory: the frame or the `<img>` reads it from the URL. */
function blobType(kind: FileKind, mime: string, fetched: string): string {
  if (kind === "pdf") return "application/pdf";
  if (kind === "text") return "text/plain; charset=utf-8";
  return mime.startsWith("image/") ? mime : fetched;
}

/**
 * Where the viewer loads the file from. On the web: the server URL with `?token=` (one load of
 * the frame). In the phone app (contracts §60.4, §61.1): one request with the bearer header — a
 * PDF, an image or text held in memory as a `blob:` URL (the path a general document takes there),
 * revoked when the viewer goes; any other type opened and dropped unread. Never in Cache Storage,
 * the document cache or the replica, and never a `?token=` URL that the app could hand to Safari.
 */
function useRestrictedFile(
  documentId: string,
  revision: RestrictedRevision,
  kind: FileKind,
  webUrl: string | null,
): FileSource {
  const api = useRestrictedDocsApi();
  const [file, setFile] = useState<FileSource>({ state: "loading" });
  const revisionId = revision.id;
  const mime = revision.mime;
  useEffect(() => {
    if (webUrl !== null) return;
    const abort = new AbortController();
    let url: string | null = null;
    setFile({ state: "loading" });
    const done = (e: unknown) => {
      if (!abort.signal.aborted) setFile({ state: "failed", code: isSyncError(e) ? e.code : null });
    };
    if (kind === "other") {
      api
        .recordOpening(documentId, revisionId, abort.signal)
        .then(() => {
          if (!abort.signal.aborted) setFile({ state: "opened" });
        })
        .catch(done);
    } else {
      api
        .file(documentId, revisionId, abort.signal)
        .then((blob) => {
          if (abort.signal.aborted) return;
          url = URL.createObjectURL(new Blob([blob], { type: blobType(kind, mime, blob.type) }));
          setFile({ state: "ready", url });
        })
        .catch(done);
    }
    return () => {
      abort.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [api, webUrl, kind, mime, documentId, revisionId]);
  return webUrl === null ? file : { state: "ready", url: webUrl };
}

function RestrictedFile({
  documentId,
  revision,
  webUrl,
  full,
  onFullChange,
}: {
  documentId: string;
  revision: RestrictedRevision;
  /** The `?token=` URL on the web; null in the phone app. */
  webUrl: string | null;
  full: boolean;
  onFullChange: (full: boolean) => void;
}) {
  const { t, i18n } = useLingui();
  const kind = fileKind(revision.mime, revision.file_name);
  const file = useRestrictedFile(documentId, revision, kind, webUrl);
  if (file.state === "loading") {
    return (
      <p className="ui-muted doc-viewer__note" aria-live="polite" data-testid="restricted-viewer">
        <Trans>Opening…</Trans>
      </p>
    );
  }
  if (file.state === "failed") {
    return (
      <p className="doc-viewer__note" role="status" data-testid="restricted-viewer">
        {file.code === null
          ? t`Could not reach the server. Check the connection and try again.`
          : t`The server refused the request (${file.code}).`}
      </p>
    );
  }
  if (file.state === "opened" || kind === "other") {
    return (
      <div className="doc-viewer" data-testid="restricted-viewer" data-source="server">
        <p className="doc-viewer__file">
          <span className="doc-viewer__file-name">{revision.file_name}</span>
          <span className="ui-muted">
            {revision.mime || "—"} · {formatBytes(revision.size, i18n.locale)}
          </span>
        </p>
        <p className="doc-viewer__note" role="status" data-testid="restricted-not-on-phone">
          <Trans>
            This file can't be shown on the phone. Open it on a computer signed in to LineKeeper Up.
          </Trans>
        </p>
      </div>
    );
  }
  return (
    <PdfViewer
      url={file.url}
      name={revision.file_name}
      source="server"
      testId="restricted-viewer"
      full={full}
      onFullChange={onFullChange}
      kind={kind}
    />
  );
}

/** A new revision (admin): the file, a label and a note, one multipart request. */
function UploadPanel({
  documentId,
  onDone,
  onCancel,
}: {
  documentId: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const api = useRestrictedDocsApi();
  const ids = { file: useId(), label: useId(), note: useId() };
  const [file, setFile] = useState<File | null>(null);
  const [label, setLabel] = useState("");
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Contracts §74.1: the org's file limit; the server's 413 names its own (it wins).
  const maxBytes = useMaxFileBytes();
  const localMb = useMaxFileMb();

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (!file) {
      setProblem(t`Choose the file.`);
      return;
    }
    if (file.size > maxBytes) {
      const maxMb = localMb;
      setProblem(t`The file is larger than ${maxMb} MB.`);
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      await api.uploadRevision(documentId, {
        file,
        label: label.trim() || undefined,
        note: note.trim() || undefined,
      });
      onDone();
    } catch (e) {
      const maxMb = isSyncError(e, "too_large") ? tooLargeMb(e.body, localMb) : localMb;
      setProblem(
        isSyncError(e, "too_large")
          ? t`The file is larger than ${maxMb} MB.`
          : isSyncError(e)
            ? t`The server refused the request (${e.code}).`
            : t`Could not reach the server. Check the connection and try again.`,
      );
      setBusy(false);
    }
  }

  return (
    <form
      className="docs-panel"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={t`Upload new revision`}
      data-testid="restricted-upload"
    >
      <Field label={t`File`} htmlFor={ids.file} error={problem ?? undefined}>
        <input
          id={ids.file}
          type="file"
          className="docs-form__file"
          onChange={(e) => {
            setFile(e.target.files?.[0] ?? null);
            setProblem(null);
          }}
          disabled={busy}
        />
      </Field>
      <Field label={t`Revision label`} htmlFor={ids.label} optional={t`optional`}>
        <Input
          id={ids.label}
          value={label}
          maxLength={DOCUMENT_LABEL_MAX}
          onChange={(e) => setLabel(e.target.value)}
          disabled={busy}
          autoComplete="off"
        />
      </Field>
      <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`}>
        <Textarea
          id={ids.note}
          value={note}
          rows={2}
          maxLength={DOCUMENT_NOTE_MAX}
          onChange={(e) => setNote(e.target.value)}
          disabled={busy}
        />
      </Field>
      <div className="docs-link__actions">
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? <Trans>Uploading…</Trans> : <Trans>Upload</Trans>}
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </form>
  );
}

/** Grant access to a technician or a manager of the document's site (from the replica). */
function GrantDialog({
  siteId,
  granted,
  busy,
  onGrant,
  onClose,
}: {
  siteId: string;
  granted: ReadonlySet<string>;
  busy: boolean;
  onGrant: (personId: string) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const people = useReplica("person");
  const memberships = useReplica("membership");
  const selectId = useId();
  const candidates = useMemo(
    () => grantCandidates(people, memberships, siteId).filter((c) => !granted.has(c.person_id)),
    [people, memberships, siteId, granted],
  );
  const [choice, setChoice] = useState("");
  const personId = choice || candidates[0]?.person_id || "";
  return (
    <Dialog
      title={t`Grant access`}
      closeLabel={t`Close`}
      onClose={onClose}
      busy={busy}
      data-testid="grant-dialog"
      actions={
        <>
          <Button
            variant="primary"
            disabled={busy || personId === ""}
            onClick={() => void onGrant(personId)}
          >
            <Trans>Grant access</Trans>
          </Button>
          <Button disabled={busy} onClick={onClose}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      {candidates.length === 0 ? (
        <p>
          <Trans>Every technician and manager of this site has access already.</Trans>
        </p>
      ) : (
        <Field
          label={t`Technician or manager of the site`}
          htmlFor={selectId}
          hint={t`They open it online; it never reaches their phone.`}
        >
          <Select
            id={selectId}
            value={personId}
            onChange={(e) => setChoice(e.target.value)}
            disabled={busy}
          >
            {candidates.map((c) => (
              <option key={c.person_id} value={c.person_id}>
                {c.name}
              </option>
            ))}
          </Select>
        </Field>
      )}
    </Dialog>
  );
}
