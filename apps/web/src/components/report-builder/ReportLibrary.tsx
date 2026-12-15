// The saved reports and dashboards above the blocks of `/reports` (contracts §91.2): one's own and
// the ones shared with one (with the owner's name), each a link; **New report** opens the builder,
// **New dashboard** asks a name and opens the new, empty dashboard.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, Field, Input } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { Link, useNavigate } from "react-router";
import {
  cleanName,
  createDashboardWrite,
  maySave,
  useDashboards,
  useSavedReports,
} from "../../lib/saved-reports.ts";
import { usePersonNames } from "../../lib/work-orders.tsx";
import { useSync } from "../../sync/context.tsx";
import { useActor } from "../../sync/replica.ts";
import "./report-builder.css";

export function ReportLibrary() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const navigate = useNavigate();
  const names = usePersonNames();
  const reports = useSavedReports().filter((r) => !r.deleted);
  const dashboards = useDashboards().filter((d) => !d.deleted);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const nameId = useId();
  const mayCreate = maySave(actor, null);

  const sharedBy = (personId: string) =>
    personId === sync.personId ? null : (names.get(personId) ?? t`Unknown person`);

  async function create(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const clean = cleanName(name);
    if (clean === "") {
      setProblem(t`Give the dashboard a name.`);
      return;
    }
    if (!sync.personId) return;
    setBusy(true);
    try {
      const op = await sync.write(
        createDashboardWrite(sync.personId, clean, null, false, [], "month"),
      );
      setNaming(false);
      navigate(`/reports/dashboards/${op.entity_id}`);
    } catch {
      setProblem(t`The dashboard could not be saved.`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rb-library" aria-labelledby="rb-library-title" data-testid="rb-library">
      <h2 id="rb-library-title" className="report__title">
        <Trans>Your reports and dashboards</Trans>
      </h2>
      <div className="rb-library__actions">
        <Link to="/reports/new" className="ui-btn ui-btn--secondary" data-testid="rb-new">
          {t`New report`}
        </Link>
        {mayCreate ? (
          <Button
            onClick={() => {
              setName("");
              setProblem(null);
              setNaming(true);
            }}
            data-testid="dash-new"
          >
            <Trans>New dashboard</Trans>
          </Button>
        ) : null}
      </div>
      <div className="rb-library__lists">
        <div>
          <h3 className="report__subtitle">
            <Trans>Saved reports</Trans>
          </h3>
          {reports.length === 0 ? (
            <p className="ui-muted rb-note">
              <Trans>None yet. Build one with New report and save it.</Trans>
            </p>
          ) : (
            <ul className="rb-library__list" data-testid="rb-saved-list">
              {reports.map((r) => {
                const by = sharedBy(r.person_id);
                return (
                  <li key={r.id}>
                    <Link to={`/reports/saved/${r.id}`}>{r.name}</Link>
                    {by ? (
                      <span className="rb-library__meta">{t`shared by ${by}`}</span>
                    ) : r.shared ? (
                      <span className="rb-library__meta">{t`shared`}</span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <div>
          <h3 className="report__subtitle">
            <Trans>Dashboards</Trans>
          </h3>
          {dashboards.length === 0 ? (
            <p className="ui-muted rb-note">
              <Trans>None yet. A dashboard puts saved reports and these blocks on one page.</Trans>
            </p>
          ) : (
            <ul className="rb-library__list" data-testid="dash-list">
              {dashboards.map((d) => {
                const by = sharedBy(d.person_id);
                return (
                  <li key={d.id}>
                    <Link to={`/reports/dashboards/${d.id}`}>{d.name}</Link>
                    {by ? (
                      <span className="rb-library__meta">{t`shared by ${by}`}</span>
                    ) : d.shared ? (
                      <span className="rb-library__meta">{t`shared`}</span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
      {naming ? (
        <Dialog
          title={<Trans>New dashboard</Trans>}
          closeLabel={t`Close`}
          busy={busy}
          onClose={() => setNaming(false)}
          data-testid="dash-new-dialog"
          actions={
            <>
              <Button type="submit" form="dash-new-form" variant="primary" disabled={busy}>
                <Trans>Create</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setNaming(false)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <form id="dash-new-form" onSubmit={create}>
            <Field label={t`Name`} htmlFor={nameId} error={problem ?? undefined}>
              <Input
                id={nameId}
                value={name}
                invalid={problem !== null}
                placeholder={t`e.g. Monday meeting`}
                data-testid="dash-name"
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
          </form>
        </Dialog>
      ) : null}
    </section>
  );
}
