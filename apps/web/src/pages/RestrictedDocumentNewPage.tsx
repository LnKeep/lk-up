// `/documents/restricted/new` (contracts §50): the admin adds a restricted document — site, title,
// kind, description and the file (the first revision, with an optional label) — in one multipart
// request to the server, online only. Nothing goes through the queue or the replica: the document
// lives on the server and is opened from its own page. The note under the header says restricted
// is online only by itself: there is nothing to switch on.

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
import { Link, useNavigate } from "react-router";
import { OnlineOnlyNote } from "../components/DocumentAccess.tsx";
import { tooLargeMb, useMaxFileBytes, useMaxFileMb } from "../lib/blobs.ts";
import { useOnline } from "../lib/doc-open.ts";
import { useDocumentKindLabels } from "../lib/documents.tsx";
import { useRestrictedDocsApi } from "../lib/restricted-documents.ts";
import { fieldString, useLive } from "../sync/replica.ts";
import { isSyncError } from "../sync/transport.ts";
import { DOC_TITLE_MAX } from "./DocumentNewPage.tsx";
import { AdminGate } from "./settings/shared.tsx";

export function RestrictedDocumentNewPage() {
  return (
    <AdminGate>
      <NewRestrictedForm />
    </AdminGate>
  );
}

type Problem = "title" | "file" | "too_large";

function NewRestrictedForm() {
  const { t } = useLingui();
  const api = useRestrictedDocsApi();
  const online = useOnline();
  const navigate = useNavigate();
  const kinds = useDocumentKindLabels();
  const siteStates = useLive("site");
  const ids = {
    site: useId(),
    title: useId(),
    kind: useId(),
    description: useId(),
    file: useId(),
    label: useId(),
  };
  const sites = useMemo(
    () =>
      siteStates
        .map((s) => ({ id: s.entity_id, name: fieldString(s, "name") ?? s.entity_id }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [siteStates],
  );
  const [chosenSite, setChosenSite] = useState("");
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<DocumentKind>("manual");
  const [description, setDescription] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [label, setLabel] = useState("");
  const [problems, setProblems] = useState<Set<Problem>>(new Set());
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const siteId = chosenSite || sites[0]?.id || "";
  // Contracts §74.1: the org's file limit; the server's 413 names its own (it wins).
  const maxBytes = useMaxFileBytes();
  const localMb = useMaxFileMb();
  const [serverMb, setServerMb] = useState<number | null>(null);
  const maxMb = serverMb ?? localMb;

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
    try {
      const created = await api.create({
        site_id: siteId,
        title: title.trim(),
        kind,
        description: description.trim() || undefined,
        file,
        label: label.trim() || undefined,
      });
      navigate(`/documents/restricted/${created.id}`);
    } catch (e) {
      if (isSyncError(e, "too_large")) {
        setServerMb(tooLargeMb(e.body, localMb));
        setProblems(new Set<Problem>(["too_large"]));
      } else if (isSyncError(e)) setFailure(t`The server refused the request (${e.code}).`);
      else setFailure(t`Could not reach the server. Check the connection and try again.`);
      setBusy(false);
    }
  }

  const fileError = problems.has("file")
    ? t`Choose the file.`
    : problems.has("too_large")
      ? t`The file is larger than ${maxMb} MB.`
      : undefined;

  if (!online) {
    return (
      <>
        <PageHeader title={t`Add restricted document`} />
        <EmptyState
          title={<Trans>Available online only</Trans>}
          description={
            <Trans>A restricted document is kept on the server only. Connect to add one.</Trans>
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

  return (
    <>
      <PageHeader
        title={t`Add restricted document`}
        description={t`Kept on the server and opened by admins and the people you grant.`}
      />
      <OnlineOnlyNote />
      <form
        className="settings__form wo-form"
        onSubmit={(e) => void submit(e)}
        noValidate
        aria-label={t`Restricted document`}
        data-testid="restricted-form"
      >
        <Field label={t`Site`} htmlFor={ids.site}>
          <Select
            id={ids.site}
            value={siteId}
            onChange={(e) => setChosenSite(e.target.value)}
            disabled={busy}
          >
            {sites.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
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
            data-testid="restricted-file"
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
        {failure ? (
          <p className="ui-field__error wo-form__wide" role="alert">
            {failure}
          </p>
        ) : null}
        <div className="settings__form-actions">
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? <Trans>Saving…</Trans> : <Trans>Add restricted document</Trans>}
          </Button>
          <Link to="/documents" className="ui-btn ui-btn--secondary">
            {t`Cancel`}
          </Link>
        </div>
      </form>
    </>
  );
}
