// `/documents/new` (plan 4.2; contracts §27): title, kind, description, the file (the first
// revision, with an optional label) and an optional link — `?asset=`, `?location=` or
// `?work_order=` preselects it — which may be pinned. Submit = one `document` create, the revision
// through `attachRevision` (the append with the bytes queued beside it, then the update of
// `current_revision_id`), and the link; everything goes through the sync queue, so it works
// offline. Technicians and up (the matrix).

import "./documents.css";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  DOCUMENT_DESCRIPTION_MAX,
  DOCUMENT_KINDS,
  DOCUMENT_LABEL_MAX,
  type DocumentKind,
} from "@lkup/schema";
import { Button, EmptyState, Field, Input, PageHeader, Select, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import {
  LinkTargetSelect,
  parseTargetValue,
  targetValue,
  useTargetInfo,
} from "../components/LinkTargetSelect.tsx";
import { usePinRefusal } from "../components/OfflineRoom.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import {
  BlobTooLargeError,
  useAttachRevision,
  useMaxFileBytes,
  useMaxFileMb,
} from "../lib/blobs.ts";
import {
  type LinkTarget,
  mayAddDocuments,
  mayWriteDocuments,
  useDocumentKindLabels,
} from "../lib/documents.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";

/** A document's title is 1–200 characters (`ShortText`). */
export const DOC_TITLE_MAX = 200;

function preselected(params: URLSearchParams): LinkTarget | null {
  for (const entity of ["asset", "location", "work_order"] as const) {
    const id = params.get(entity);
    if (id) return { entity, id };
  }
  return null;
}

export function DocumentNewPage() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const [params] = useSearchParams();
  if (!sync.ready) {
    return <OpeningDatabase />;
  }
  if (actor === null && sync.state.lastSyncAt === null && !sync.state.lastError) {
    return (
      <p className="shell-note ui-muted" aria-live="polite">
        <Trans>Waiting for the first sync…</Trans>
      </p>
    );
  }
  if (!mayAddDocuments(actor)) {
    return (
      <>
        <PageHeader title={t`Add document`} />
        <EmptyState
          title={<Trans>Technicians and up add documents</Trans>}
          description={<Trans>You can read and open every document of your sites.</Trans>}
          action={
            <Link to="/documents" className="ui-btn ui-btn--secondary">
              {t`Documents`}
            </Link>
          }
        />
      </>
    );
  }
  return <NewDocumentForm initialTarget={preselected(params)} />;
}

type Problem = "title" | "file" | "too_large";

function NewDocumentForm({ initialTarget }: { initialTarget: LinkTarget | null }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const navigate = useNavigate();
  const attachRevision = useAttachRevision();
  // Contracts §74.1: the org's file limit, checked before anything is queued.
  const maxMb = useMaxFileMb();
  const maxBytes = useMaxFileBytes();
  // Contracts §74.2: a pin that does not fit this device's «Keep offline up to» is refused.
  const pinRefusal = usePinRefusal();
  const kinds = useDocumentKindLabels();
  const info = useTargetInfo();
  const siteStates = useLive("site");
  const ids = {
    title: useId(),
    kind: useId(),
    description: useId(),
    site: useId(),
    file: useId(),
    label: useId(),
    target: useId(),
    pin: useId(),
  };
  const sites = useMemo(
    () =>
      siteStates
        .filter((s) => mayWriteDocuments(actor, s.entity_id))
        .map((s) => ({ id: s.entity_id, name: fieldString(s, "name") ?? s.entity_id }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [siteStates, actor],
  );
  const initialSite = initialTarget ? (info(initialTarget)?.site_id ?? null) : null;
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<DocumentKind>("manual");
  const [description, setDescription] = useState("");
  const [chosenSite, setChosenSite] = useState<string>("");
  const [file, setFile] = useState<File | null>(null);
  const [label, setLabel] = useState("");
  const [target, setTarget] = useState(targetValue(initialTarget));
  const [pin, setPin] = useState(false);
  const [problems, setProblems] = useState<Set<Problem>>(new Set());
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const siteId =
    chosenSite ||
    (initialSite && sites.some((s) => s.id === initialSite) ? initialSite : "") ||
    sites[0]?.id ||
    "";
  const chosenTarget = parseTargetValue(target);
  const extra = initialTarget?.entity === "work_order" ? initialTarget : null;

  function chooseSite(site: string): void {
    setChosenSite(site);
    // a record of another site cannot carry this document
    const current = parseTargetValue(target);
    if (current && info(current)?.site_id !== site) setTarget("");
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const found = new Set<Problem>();
    if (title.trim() === "") found.add("title");
    if (!file) found.add("file");
    else if (file.size > maxBytes) found.add("too_large");
    setProblems(found);
    if (found.size > 0 || !file || siteId === "") return;
    setBusy(true);
    setFailure(null);
    if (pin && chosenTarget) {
      const refusal = await pinRefusal({ sha: null, size: file.size });
      if (refusal !== null) {
        setFailure(refusal);
        setBusy(false);
        return;
      }
    }
    try {
      const doc = await sync.write({
        entity: "document",
        kind: "create",
        payload: {
          site_id: siteId,
          title: title.trim(),
          kind,
          description: description.trim() === "" ? null : description.trim(),
        },
      });
      await attachRevision({ document_id: doc.entity_id, file, label });
      if (chosenTarget) {
        await sync.write({
          entity: "document_link",
          kind: "create",
          payload: {
            site_id: siteId,
            document_id: doc.entity_id,
            entity: chosenTarget.entity,
            entity_id: chosenTarget.id,
            pinned: pin,
          },
        });
      }
      navigate(`/documents/${doc.entity_id}`);
    } catch (e) {
      if (e instanceof BlobTooLargeError) setProblems(new Set<Problem>(["too_large"]));
      else setFailure(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const fileError = problems.has("file")
    ? t`Choose the file.`
    : problems.has("too_large")
      ? t`The file is larger than ${maxMb} MB.`
      : undefined;

  return (
    <>
      <PageHeader title={t`Add document`} />
      <form
        className="settings__form wo-form"
        onSubmit={(e) => void submit(e)}
        noValidate
        aria-label={t`Document`}
        data-testid="doc-form"
      >
        <Field
          label={t`Title`}
          htmlFor={ids.title}
          error={problems.has("title") ? t`Give the document a title.` : undefined}
          className="wo-form__wide"
        >
          <Input
            id={ids.title}
            value={title}
            invalid={problems.has("title")}
            maxLength={DOC_TITLE_MAX}
            onChange={(e) => setTitle(e.target.value)}
            disabled={busy}
            autoComplete="off"
          />
        </Field>
        <Field label={t`Kind`} htmlFor={ids.kind}>
          <Select
            id={ids.kind}
            value={kind}
            onChange={(e) => setKind(e.target.value as DocumentKind)}
            disabled={busy}
          >
            {DOCUMENT_KINDS.map((k) => (
              <option key={k} value={k}>
                {kinds[k]}
              </option>
            ))}
          </Select>
        </Field>
        {sites.length > 1 ? (
          <Field label={t`Site`} htmlFor={ids.site}>
            <Select
              id={ids.site}
              value={siteId}
              onChange={(e) => chooseSite(e.target.value)}
              disabled={busy}
            >
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <Field
          label={t`Description`}
          htmlFor={ids.description}
          optional={t`optional`}
          className="wo-form__wide"
        >
          <Textarea
            id={ids.description}
            value={description}
            rows={3}
            maxLength={DOCUMENT_DESCRIPTION_MAX}
            onChange={(e) => setDescription(e.target.value)}
            disabled={busy}
          />
        </Field>
        <Field
          label={t`File`}
          htmlFor={ids.file}
          error={fileError}
          hint={t`Up to ${maxMb} MB. PDFs open in the app; other files download.`}
          className="wo-form__wide"
        >
          <input
            id={ids.file}
            type="file"
            className="docs-form__file"
            onChange={(e) => {
              setFile(e.target.files?.[0] ?? null);
              setProblems(new Set());
            }}
            disabled={busy}
            data-testid="doc-file"
          />
        </Field>
        <Field
          label={t`Revision label`}
          htmlFor={ids.label}
          optional={t`optional`}
          hint={t`For example Rev B or 2024-03.`}
        >
          <Input
            id={ids.label}
            value={label}
            maxLength={DOCUMENT_LABEL_MAX}
            onChange={(e) => setLabel(e.target.value)}
            disabled={busy}
            autoComplete="off"
          />
        </Field>
        <Field label={t`Link to`} htmlFor={ids.target} optional={t`optional`}>
          <LinkTargetSelect
            id={ids.target}
            siteId={siteId}
            value={target}
            onChange={setTarget}
            extra={extra}
            disabled={busy}
            noneLabel={t`No link`}
          />
        </Field>
        {chosenTarget ? (
          <label className="docs-link__pin wo-form__wide" htmlFor={ids.pin}>
            <input
              id={ids.pin}
              type="checkbox"
              checked={pin}
              onChange={(e) => setPin(e.target.checked)}
              disabled={busy}
            />{" "}
            <Trans>Pin: keep it on every device offline</Trans>
          </label>
        ) : null}
        {failure ? (
          <p className="ui-field__error wo-form__wide" role="alert">
            <Trans>The document could not be saved: {failure}</Trans>
          </p>
        ) : null}
        <div className="settings__form-actions">
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? <Trans>Saving…</Trans> : <Trans>Add document</Trans>}
          </Button>
          <Link to="/documents" className="ui-btn ui-btn--secondary">
            {t`Cancel`}
          </Link>
        </div>
      </form>
    </>
  );
}
