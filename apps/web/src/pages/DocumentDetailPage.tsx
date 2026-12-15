// `/documents/:id` (plan 4.2, 4.3 item 3; contracts §27; docs/DESIGN_NAV.md item 5): one long
// page — the header (title, kind, "On this device" / "Online only"), the facts, the description,
// the viewer, the revisions (newest first: label or date, file name, size, author, note; Upload
// new revision; open an older one), the links (asset, location or work order with Pin / Unpin and
// Unlink; Link to… an asset or a location of the site), Edit (title, kind, description) as a patch
// and Delete (manager and up) — and a sticky action bar: Open, Upload new revision, Edit, Delete.
// Admins also get Access (contracts §50): Restricted takes the document off every phone.

import "./documents.css";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  DOCUMENT_DESCRIPTION_MAX,
  DOCUMENT_KINDS,
  DOCUMENT_LABEL_MAX,
  DOCUMENT_NOTE_MAX,
  type DocumentKind,
} from "@lkup/schema";
import type { Payload } from "@lkup/sync";
import {
  Button,
  EmptyState,
  Field,
  Input,
  PageHeader,
  Select,
  StatusBadge,
  Textarea,
} from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { DocumentAccess } from "../components/DocumentAccess.tsx";
import { DocumentViewer } from "../components/DocumentViewer.tsx";
import {
  LinkTargetSelect,
  parseTargetValue,
  targetValue,
  useTargetInfo,
  useTargetKindLabels,
} from "../components/LinkTargetSelect.tsx";
import { usePinRefusal } from "../components/OfflineRoom.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { BlobTooLargeError, useAttachRevision } from "../lib/blobs.ts";
import { useOfflineAvailability } from "../lib/doc-open.ts";
import {
  currentRevisionOf,
  type DocumentIndex,
  type DocumentRow,
  isDocumentKind,
  isPdf,
  linksOf,
  linkWrite,
  mayDeleteDocument,
  mayWriteDocuments,
  pinWrite,
  revisionName,
  unlinkWrite,
  useDocumentIndex,
  useDocumentKindLabels,
} from "../lib/documents.tsx";
import { usePersonNames, useSiteNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor } from "../sync/replica.ts";
import { DOC_TITLE_MAX } from "./DocumentNewPage.tsx";
import { formatBytes, formatDateTime } from "./settings/shared.tsx";

export function DocumentDetailPage() {
  const { t } = useLingui();
  const { id = "" } = useParams();
  const sync = useSync();
  const index = useDocumentIndex();
  const doc = index.byId.get(id);
  if (!doc) {
    if (!sync.ready) {
      return <OpeningDatabase />;
    }
    return (
      <>
        <PageHeader title={t`Document`} />
        <EmptyState
          title={<Trans>Document not found</Trans>}
          description={
            <Trans>
              It may belong to another site, it was deleted, or it has not reached this device yet.
            </Trans>
          }
          action={
            <Link to="/documents" className="ui-btn ui-btn--secondary">
              {t`Back to documents`}
            </Link>
          }
        />
      </>
    );
  }
  return <DocumentScreen doc={doc} index={index} />;
}

type Panel = "upload" | "edit" | "link" | "delete" | null;

function DocumentScreen({ doc, index }: { doc: DocumentRow; index: DocumentIndex }) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const navigate = useNavigate();
  const kinds = useDocumentKindLabels();
  const names = usePersonNames();
  const sites = useSiteNames();
  const available = useOfflineAvailability();
  const pinRefusal = usePinRefusal();
  const targetInfo = useTargetInfo();
  const targetKinds = useTargetKindLabels();
  const ids = { revisions: useId(), links: useId(), viewer: useId(), linkTo: useId() };
  const [viewing, setViewing] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const [panel, setPanel] = useState<Panel>(null);
  const [linkChoice, setLinkChoice] = useState("");
  const [linkPin, setLinkPin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const locale = i18n.locale;
  const revisions = index.revisionsOf.get(doc.id) ?? [];
  const current = currentRevisionOf(doc, index);
  const links = linksOf(index, doc.id);
  const mayWrite = mayWriteDocuments(actor, doc.site_id);
  const mayDelete = mayDeleteDocument(actor, doc);
  const offline = available(current?.blob_sha);
  const viewed = viewing ? (revisions.find((r) => r.id === viewing) ?? null) : null;
  const linked = new Set(links.map((l) => targetValue({ entity: l.entity, id: l.entity_id })));

  async function run(action: () => Promise<unknown>): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await action();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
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

  async function linkTo(): Promise<void> {
    const target = parseTargetValue(linkChoice);
    if (!target) return;
    const write = linkWrite(index, doc, target, linkPin);
    const done = await run(async () => {
      if (linkPin) await refuseWithoutRoom();
      if (write) await sync.write(write);
    });
    if (done) {
      setPanel(null);
      setLinkChoice("");
      setLinkPin(false);
    }
  }

  /** Contracts §74.2: a pin that does not fit this device's room throws the refusal (shown). */
  async function refuseWithoutRoom(): Promise<void> {
    if (!current) return;
    const refusal = await pinRefusal({ sha: current.blob_sha, size: current.size });
    if (refusal !== null) throw new Error(refusal);
  }

  async function remove(): Promise<void> {
    const done = await run(() =>
      sync.write({ entity: "document", entity_id: doc.id, kind: "delete", payload: {} }),
    );
    if (done) navigate("/documents");
  }

  return (
    <div className="wo" data-testid="document">
      <PageHeader
        title={doc.title}
        label={kinds[doc.kind]}
        actions={
          current ? (
            <StatusBadge tone={offline ? "run" : "neutral"} data-testid="doc-availability">
              {offline ? t`On this device` : t`Online only`}
            </StatusBadge>
          ) : undefined
        }
      />
      <dl className="wo__facts">
        <dt>{t`Site`}</dt>
        <dd>{sites.get(doc.site_id) ?? "—"}</dd>
        <dt>{t`Current revision`}</dt>
        <dd data-testid="doc-current">
          {current ? (
            `${revisionName(current, locale)} · ${current.file_name} · ${formatBytes(current.size, locale)}`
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
            {revisionName(viewed, locale)} · {viewed.file_name}
          </h2>
          <DocumentViewer key={viewed.id} revision={viewed} full={full} onFullChange={setFull} />
        </section>
      ) : null}

      {panel === "edit" ? (
        <EditPanel
          doc={doc}
          busy={busy}
          onCancel={() => setPanel(null)}
          onSave={async (patch) => {
            const done = await run(async () => {
              if (Object.keys(patch).length > 0) {
                await sync.write({
                  entity: "document",
                  entity_id: doc.id,
                  kind: "update",
                  payload: patch,
                });
              }
            });
            if (done) setPanel(null);
          }}
        />
      ) : null}

      {panel === "delete" ? (
        <div className="docs-panel" data-testid="doc-delete">
          <p>
            <Trans>
              Delete this document? It disappears from every record it is linked to, on every
              device.
            </Trans>
          </p>
          <div className="docs-link__actions">
            <Button variant="danger" disabled={busy} onClick={() => void remove()}>
              <Trans>Delete document</Trans>
            </Button>
            <Button disabled={busy} onClick={() => setPanel(null)}>
              <Trans>Keep it</Trans>
            </Button>
          </div>
        </div>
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
            }}
            onCancel={() => setPanel(null)}
          />
        ) : null}
        {revisions.length === 0 ? (
          <p className="ui-muted wo__desc">
            <Trans>No file yet.</Trans>
          </p>
        ) : (
          <ol className="docs-list" data-testid="doc-revisions">
            {revisions.map((rev) => (
              <li key={rev.id} className="docs-list__item" data-testid="doc-revision">
                <div className="docs-list__row">
                  <span className="docs-list__title">{revisionName(rev, locale)}</span>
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
      </section>

      <section className="wo__section" aria-labelledby={ids.links}>
        <h2 id={ids.links} className="wo__section-title">
          <Trans>Linked to</Trans>
        </h2>
        {links.length === 0 ? (
          <p className="ui-muted wo__desc">
            <Trans>Not linked to any asset, location or work order yet.</Trans>
          </p>
        ) : (
          <ul className="docs-list" data-testid="doc-links">
            {links.map((link) => {
              const info = targetInfo({ entity: link.entity, id: link.entity_id });
              return (
                <li key={link.id} className="docs-list__item" data-testid="doc-link">
                  <div className="docs-list__row">
                    {info ? (
                      <Link to={info.href} className="docs-list__title">
                        {info.label}
                      </Link>
                    ) : (
                      <span className="docs-list__title ui-muted">{t`Not on this device`}</span>
                    )}
                    <span className="docs-list__meta ui-muted">{targetKinds[link.entity]}</span>
                    <span className="docs-list__marks">
                      {link.pinned ? (
                        <StatusBadge tone="neutral">
                          {t({ message: "Pinned", context: "document link" })}
                        </StatusBadge>
                      ) : null}
                    </span>
                    {mayWrite ? (
                      <span className="docs-list__actions">
                        <Button
                          size="sm"
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              if (!link.pinned) await refuseWithoutRoom();
                              await sync.write(pinWrite(link, !link.pinned));
                            })
                          }
                        >
                          {link.pinned ? <Trans>Unpin</Trans> : <Trans>Pin</Trans>}
                        </Button>
                        <Button
                          size="sm"
                          disabled={busy}
                          onClick={() => void run(() => sync.write(unlinkWrite(link)))}
                        >
                          <Trans>Unlink</Trans>
                        </Button>
                      </span>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {mayWrite && panel !== "link" ? (
          <div className="docs-section__actions">
            <Button size="sm" onClick={() => setPanel("link")}>
              <Trans>Link to…</Trans>
            </Button>
          </div>
        ) : null}
        {panel === "link" ? (
          <div className="docs-link" data-testid="doc-link-to">
            <label className="ui-field__label" htmlFor={ids.linkTo}>
              {t`Asset or location`}
            </label>
            <LinkTargetSelect
              id={ids.linkTo}
              siteId={doc.site_id}
              value={linkChoice}
              onChange={setLinkChoice}
              exclude={linked}
              disabled={busy}
              noneLabel={t`Choose an asset or a location`}
            />
            <label className="docs-link__pin">
              <input
                type="checkbox"
                checked={linkPin}
                onChange={(e) => setLinkPin(e.target.checked)}
                disabled={busy}
              />{" "}
              <Trans>Pin: keep it on every device offline</Trans>
            </label>
            <div className="docs-link__actions">
              <Button
                variant="primary"
                size="sm"
                disabled={busy || linkChoice === ""}
                onClick={() => void linkTo()}
              >
                <Trans>Link</Trans>
              </Button>
              <Button size="sm" disabled={busy} onClick={() => setPanel(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </div>
          </div>
        ) : null}
      </section>

      {actor?.role === "admin" ? <DocumentAccess documentId={doc.id} current="general" /> : null}

      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}

      <nav className="wo__actions" aria-label={t`Document actions`} data-testid="doc-actions">
        <div className="wo__buttons">
          {current ? (
            <Button
              variant="primary"
              onClick={() => openRevision(current.id, isPdf(current.mime, current.file_name))}
            >
              <Trans context="verb: open the document">Open</Trans>
            </Button>
          ) : null}
          {mayWrite ? (
            <Button onClick={() => setPanel("upload")}>
              <Trans>Upload new revision</Trans>
            </Button>
          ) : null}
          {mayWrite ? (
            <Button onClick={() => setPanel("edit")}>
              <Trans>Edit</Trans>
            </Button>
          ) : null}
          {mayDelete ? (
            <Button variant="danger" onClick={() => setPanel("delete")}>
              <Trans>Delete</Trans>
            </Button>
          ) : null}
        </div>
      </nav>
    </div>
  );
}

/** Title, kind and description; saves only what changed (a patch, never the whole form). */
function EditPanel({
  doc,
  busy,
  onCancel,
  onSave,
}: {
  doc: DocumentRow;
  busy: boolean;
  onCancel: () => void;
  onSave: (patch: Payload) => Promise<void>;
}) {
  const { t } = useLingui();
  const kinds = useDocumentKindLabels();
  const ids = { title: useId(), kind: useId(), description: useId() };
  const [title, setTitle] = useState(doc.title);
  const [kind, setKind] = useState<DocumentKind>(doc.kind);
  const [description, setDescription] = useState(doc.description ?? "");
  const [titleError, setTitleError] = useState(false);

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (title.trim() === "") {
      setTitleError(true);
      return;
    }
    const patch: Payload = {};
    if (title.trim() !== doc.title) patch.title = title.trim();
    if (kind !== doc.kind) patch.kind = kind;
    const nextDescription = description.trim() === "" ? null : description.trim();
    if (nextDescription !== doc.description) patch.description = nextDescription;
    void onSave(patch);
  }

  return (
    <form
      className="docs-panel"
      onSubmit={submit}
      noValidate
      aria-label={t`Edit document`}
      data-testid="doc-edit"
    >
      <Field
        label={t`Title`}
        htmlFor={ids.title}
        error={titleError ? t`Give the document a title.` : undefined}
      >
        <Input
          id={ids.title}
          value={title}
          invalid={titleError}
          maxLength={DOC_TITLE_MAX}
          onChange={(e) => {
            setTitle(e.target.value);
            setTitleError(false);
          }}
          disabled={busy}
          autoComplete="off"
        />
      </Field>
      <Field label={t`Kind`} htmlFor={ids.kind}>
        <Select
          id={ids.kind}
          value={kind}
          onChange={(e) => {
            if (isDocumentKind(e.target.value)) setKind(e.target.value);
          }}
          disabled={busy}
        >
          {DOCUMENT_KINDS.map((k) => (
            <option key={k} value={k}>
              {kinds[k]}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Description`} htmlFor={ids.description} optional={t`optional`}>
        <Textarea
          id={ids.description}
          value={description}
          rows={3}
          maxLength={DOCUMENT_DESCRIPTION_MAX}
          onChange={(e) => setDescription(e.target.value)}
          disabled={busy}
        />
      </Field>
      <div className="docs-link__actions">
        <Button type="submit" variant="primary" disabled={busy}>
          <Trans>Save changes</Trans>
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </form>
  );
}

/** A new revision: the file, a label and a note, through `attachRevision` (works offline). */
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
  const attachRevision = useAttachRevision();
  const ids = { file: useId(), label: useId(), note: useId() };
  const [file, setFile] = useState<File | null>(null);
  const [label, setLabel] = useState("");
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (!file) {
      setProblem(t`Choose the file.`);
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      await attachRevision({ document_id: documentId, file, label, note });
      onDone();
    } catch (e) {
      const maxMb = e instanceof BlobTooLargeError ? e.maxMb : 0;
      setProblem(
        e instanceof BlobTooLargeError
          ? t`The file is larger than ${maxMb} MB.`
          : e instanceof Error
            ? e.message
            : String(e),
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
      data-testid="doc-upload"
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
