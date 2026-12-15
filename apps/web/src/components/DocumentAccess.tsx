// Access of a document (contracts §50), the admin's only: General or Restricted with the warning
// "Restricted removes this document from every phone; General makes it visible to everyone in the
// site". One `PATCH /api/admin/documents/:id` online; the authority then sends `forget` (or the
// document again) to every device at its next pull. On the general page it restricts, on the
// restricted page it hands the document back to sync; either way the app moves to the other page.
// `OnlineOnlyNote` says that restricted is online only by itself — there is no separate "online
// only" setting (the owner looked for one after the phone check of 0.13.0): on the general page
// under this switch, on the restricted page and on the page that adds one.

import "../pages/documents.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Lamp } from "@lkup/ui";
import { useId, useState } from "react";
import { useNavigate } from "react-router";
import { useOnline } from "../lib/doc-open.ts";
import { useRestrictedDocsApi } from "../lib/restricted-documents.ts";
import { useSync } from "../sync/context.tsx";
import { isSyncError } from "../sync/transport.ts";

type AccessClass = "general" | "restricted";

/** Restricted is online only by nature: never stored on a phone, every opening recorded. */
export function OnlineOnlyNote() {
  return (
    <p className="docs-online-note" data-testid="online-only-note">
      <Lamp state="warn" />
      <span>
        <Trans>
          Restricted means online only — there is nothing else to switch on. It is never stored on a
          phone, and every opening is recorded.
        </Trans>
      </span>
    </p>
  );
}

export function DocumentAccess({
  documentId,
  current,
}: {
  documentId: string;
  current: AccessClass;
}) {
  const { t } = useLingui();
  const api = useRestrictedDocsApi();
  const sync = useSync();
  const navigate = useNavigate();
  const online = useOnline();
  const headingId = useId();
  const name = useId();
  const [choice, setChoice] = useState<AccessClass>(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(): Promise<void> {
    if (busy || choice === current) return;
    setBusy(true);
    setError(null);
    try {
      await api.update(documentId, { access_class: choice });
    } catch (e) {
      setError(
        isSyncError(e)
          ? t`The server refused the request (${e.code}).`
          : t`Could not reach the server. Check the connection and try again.`,
      );
      setBusy(false);
      return;
    }
    // The next round brings the `forget` (or the document again) to this device.
    void sync.syncNow().catch(() => undefined);
    navigate(
      choice === "restricted" ? `/documents/restricted/${documentId}` : `/documents/${documentId}`,
    );
  }

  return (
    <section className="wo__section" aria-labelledby={headingId} data-testid="document-access">
      <h2 id={headingId} className="wo__section-title">
        <Trans>Access</Trans>
      </h2>
      <fieldset className="docs-access" disabled={busy || !online}>
        <legend className="ui-visually-hidden">{t`Who may read this document`}</legend>
        <label className="docs-access__choice">
          <input
            type="radio"
            name={name}
            value="general"
            checked={choice === "general"}
            onChange={() => setChoice("general")}
          />{" "}
          <Trans>General</Trans>
        </label>
        <label className="docs-access__choice">
          <input
            type="radio"
            name={name}
            value="restricted"
            checked={choice === "restricted"}
            onChange={() => setChoice("restricted")}
          />{" "}
          <Trans>Restricted</Trans>
        </label>
      </fieldset>
      <p className="docs-access__warning" role="note" data-testid="access-warning">
        <Trans>
          Restricted removes this document from every phone; General makes it visible to everyone in
          the site.
        </Trans>
      </p>
      {/* The restricted page says it at the top already. */}
      {current === "general" ? <OnlineOnlyNote /> : null}
      {!online ? (
        <p className="ui-muted wo__desc">
          <Trans>Available online only.</Trans>
        </p>
      ) : null}
      {online && choice !== current ? (
        <div className="docs-section__actions">
          <Button variant="primary" disabled={busy} onClick={() => void save()}>
            {choice === "general" ? (
              <Trans>Make it general</Trans>
            ) : (
              <Trans>Make it restricted</Trans>
            )}
          </Button>
          <Button disabled={busy} onClick={() => setChoice(current)}>
            {current === "restricted" ? (
              <Trans>Keep it restricted</Trans>
            ) : (
              <Trans>Keep it general</Trans>
            )}
          </Button>
        </div>
      ) : null}
      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
