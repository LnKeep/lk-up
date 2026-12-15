// The Restricted section of `/documents` (contracts §50): technicians and up only. Fetched from
// the server while online — the admin's are every restricted document of the org, a technician's
// or manager's those granted to them — and "Available online only" offline. Nothing is kept on
// the device: not in the replica, not in the document cache. The admin also gets Add restricted
// document. An operator's Documents page never renders this.

import "../pages/documents.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { siteRoleGroups } from "@lkup/schema";
import { Lamp } from "@lkup/ui";
import { useEffect, useId, useState } from "react";
import { Link } from "react-router";
import { useOnline } from "../lib/doc-open.ts";
import { useDocumentKindLabels } from "../lib/documents.tsx";
import { type RestrictedDocument, useRestrictedDocsApi } from "../lib/restricted-documents.ts";
import { useActor } from "../sync/replica.ts";
import { isSyncError } from "../sync/transport.ts";

type Loaded =
  | { state: "loading" }
  | { state: "ready"; documents: RestrictedDocument[] }
  | { state: "error"; code: string | null };

export function RestrictedDocumentsSection() {
  const actor = useActor();
  // Contracts §50, §68.2: for whoever may open one somewhere — a technician, a manager or an
  // admin at some site (operators and viewers never; the server lists by the document's site).
  if (!actor) return null;
  const opens = siteRoleGroups(actor).some((g) =>
    ["technician", "manager", "admin"].includes(g.role),
  );
  if (!opens) return null;
  return <RestrictedList admin={actor.role === "admin"} />;
}

function RestrictedList({ admin }: { admin: boolean }) {
  const { t, i18n } = useLingui();
  const api = useRestrictedDocsApi();
  const online = useOnline();
  const kinds = useDocumentKindLabels();
  const titleId = useId();
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });

  useEffect(() => {
    if (!online) return;
    let live = true;
    setLoaded({ state: "loading" });
    api
      .list()
      .then((documents) => {
        if (live) setLoaded({ state: "ready", documents });
      })
      .catch((e: unknown) => {
        if (live) setLoaded({ state: "error", code: isSyncError(e) ? e.code : null });
      });
    return () => {
      live = false;
    };
  }, [api, online]);

  let body: React.ReactNode;
  if (!online || (loaded.state === "error" && loaded.code === null)) {
    body = (
      <p className="ui-muted wo__desc" role="status" data-testid="restricted-offline">
        <Trans>Available online only.</Trans>
      </p>
    );
  } else if (loaded.state === "loading") {
    body = (
      <p className="ui-muted wo__desc" aria-live="polite">
        <Trans>Loading…</Trans>
      </p>
    );
  } else if (loaded.state === "error") {
    body = (
      <p className="ui-field__error" role="alert">
        {t`The server refused the request (${loaded.code}).`}
      </p>
    );
  } else if (loaded.documents.length === 0) {
    body = (
      <p className="ui-muted wo__desc" data-testid="restricted-empty">
        {admin ? (
          <Trans>No restricted documents yet.</Trans>
        ) : (
          <Trans>No restricted document is shared with you.</Trans>
        )}
      </p>
    );
  } else {
    body = (
      <ul className="docs-list" data-testid="restricted-list">
        {loaded.documents.map((doc) => (
          <li key={doc.id} className="docs-list__item" data-testid="restricted-row">
            <div className="docs-list__row">
              <Link to={`/documents/restricted/${doc.id}`} className="docs-list__title">
                {doc.title}
              </Link>
              <span className="docs-list__meta ui-muted">
                {kinds[doc.kind] ?? doc.kind}
                {doc.current_revision
                  ? ` · ${
                      doc.current_revision.label ??
                      new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium" }).format(
                        doc.current_revision.at,
                      )
                    }`
                  : ` · ${t`No file yet`}`}
              </span>
            </div>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <section className="wo__section" aria-labelledby={titleId} data-testid="restricted-section">
      <h2 id={titleId} className="wo__section-title docs-restricted__title">
        <Lamp state="warn" /> <Trans>Restricted (online only)</Trans>
      </h2>
      {body}
      {admin && online ? (
        <div className="docs-section__actions">
          <Link to="/documents/restricted/new" className="ui-btn ui-btn--secondary">
            {t`Add restricted document`}
          </Link>
        </div>
      ) : null}
    </section>
  );
}
