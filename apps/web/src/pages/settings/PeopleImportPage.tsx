// `/settings/people/import` (plan 4.2, 5.5; contracts §21), admin, online only: name, email,
// role and site (code or name) from a CSV; each clean row is the same `person` + `membership`
// creates as "Add person". Invites are issued from the people list afterwards, as for one person.
// Contracts §71: "When a record already exists" — report it (the default) or update the person
// with that email from the file (name, locale, the role at the row's site).

import "../assets.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { canWrite, ROLES, type Role } from "@lkup/schema";
import { Button, Field, PageHeader, Select } from "@lkup/ui";
import { useId, useMemo, useState } from "react";
import { Link } from "react-router";
import {
  ActionCountsLine,
  ColumnMapping,
  CsvSource,
  ImportActionCell,
  ImportFailed,
  ImportModeChoice,
  ImportProblemList,
  ImportProgress,
  useImportRunner,
} from "../../components/CsvImport.tsx";
import { toSiteRow } from "../../lib/assets.tsx";
import { formatCsv } from "../../lib/csv.ts";
import { templateRows } from "../../lib/import-templates.ts";
import { countActions, type ImportMode } from "../../lib/import-upsert.ts";
import {
  autoMapPeopleColumns,
  PEOPLE_IMPORT_FIELDS,
  type PeopleImportField,
  type PeopleImportPlan,
  type PeopleMapping,
  type PersonRowNote,
  type PersonRowProblem,
  peopleWrites,
  planPeopleImport,
} from "../../lib/people-import.ts";
import { useSync } from "../../sync/context.tsx";
import { fieldString, isRole, useActor, useLive, useReplica } from "../../sync/replica.ts";
import { AdminGate, useRoleLabels } from "./shared.tsx";

export function PeopleImportPage() {
  return (
    <AdminGate>
      <PeopleImportScreen />
    </AdminGate>
  );
}

function useFieldLabels(): Record<PeopleImportField, string> {
  const { t } = useLingui();
  return { name: t`Name`, email: t`Email`, role: t`Role`, site: t`Site`, locale: t`Locale` };
}

function useProblemText(): (p: PersonRowProblem) => string {
  const { t } = useLingui();
  const fields = useFieldLabels();
  return (p) => {
    switch (p.kind) {
      case "name_missing":
        return t`The name is missing.`;
      case "too_long":
        return t`The name is too long.`;
      case "invalid_email": {
        const value = p.value;
        return t`"${value}" is not an email address.`;
      }
      case "duplicate_email": {
        const email = p.email;
        const rows = p.rows.join(", ");
        return t`${email} appears more than once (rows ${rows}).`;
      }
      case "email_exists": {
        const email = p.email;
        return t`Someone with ${email} is already in the organization.`;
      }
      case "unknown_value": {
        const field = fields[p.field];
        const value = p.value;
        return t`${field}: unknown value "${value}".`;
      }
      case "invalid_locale": {
        const value = p.value;
        return t`"${value}" is not a locale such as es or en-US.`;
      }
      case "deleted_exists": {
        const email = p.email;
        return t`The person with ${email} was removed — restore them first.`;
      }
      case "not_allowed": {
        const site = p.site;
        return t`Not allowed on ${site}.`;
      }
    }
  };
}

function useNoteText(): (n: PersonRowNote) => string {
  const { t } = useLingui();
  return (n) => {
    switch (n.kind) {
      case "own_role":
        return t`Your own row: the role is not changed here.`;
    }
  };
}

const TEMPLATE = formatCsv(templateRows("people"));

function PeopleImportScreen() {
  const { t } = useLingui();
  const sync = useSync();
  const roleLabels = useRoleLabels();
  const labels = useFieldLabels();
  const problemText = useProblemText();
  const noteText = useNoteText();
  const siteStates = useLive("site");
  const people = useReplica("person");
  const sites = useMemo(() => siteStates.map(toSiteRow), [siteStates]);
  const ids = { site: useId(), role: useId() };
  const [rows, setRows] = useState<string[][] | null>(null);
  const [mapping, setMapping] = useState<PeopleMapping>([]);
  const [defaultSite, setDefaultSite] = useState(sites[0]?.id ?? "");
  const [defaultRole, setDefaultRole] = useState<Role>("technician");
  const [started, setStarted] = useState<PeopleImportPlan | null>(null);
  const [mode, setMode] = useState<ImportMode>("report");
  const actor = useActor();
  const membershipStates = useLive("membership");
  const { state, run, status } = useImportRunner();

  const emails = useMemo(
    () =>
      people.map((p) => fieldString(p, "email")).filter((e): e is string => e !== null && e !== ""),
    [people],
  );
  const plan = useMemo(
    () =>
      rows
        ? planPeopleImport(rows, mapping, {
            sites,
            defaultSiteId: sites.some((s) => s.id === defaultSite)
              ? defaultSite
              : (sites[0]?.id ?? ""),
            emails,
            defaultRole,
            mode,
            selfId: sync.personId,
            people: people
              .filter((p) => p.cls === "editable")
              .map((p) => ({
                id: p.entity_id,
                email: fieldString(p, "email"),
                name: fieldString(p, "name") ?? "",
                locale: fieldString(p, "locale"),
                deleted: p.cls === "editable" && p.fields.deleted_at != null,
              })),
            memberships: membershipStates.flatMap((m) => {
              const role = m.fields.role;
              const person_id = fieldString(m, "person_id");
              const site_id = fieldString(m, "site_id");
              const custom_role_id = fieldString(m, "custom_role_id");
              return isRole(role) && person_id && site_id
                ? [{ id: m.entity_id, person_id, site_id, role, custom_role_id }]
                : [];
            }),
            mayWrite: (entity, action, row, patch) =>
              actor !== null && canWrite(actor, entity, action, row, patch).ok,
          })
        : null,
    [
      rows,
      mapping,
      sites,
      defaultSite,
      emails,
      defaultRole,
      mode,
      people,
      membershipStates,
      actor,
      sync.personId,
    ],
  );
  const shown = started ?? plan;

  function onRows(next: string[][]): void {
    setRows(next);
    setMapping(autoMapPeopleColumns(next[0] ?? []));
    setStarted(null);
  }

  async function start(): Promise<void> {
    if (!plan || !sync.node || plan.people.length + plan.updates.length === 0) return;
    const node = sync.node;
    setStarted(plan);
    await run(peopleWrites(plan, () => node.node.newId()));
  }

  const actions = shown ? countActions(shown.rows) : null;
  const problems = actions?.problem ?? 0;
  const clean = shown ? shown.rows.length - problems : 0;
  // what Import writes: the new people and the changed ones (contracts §71.3)
  const writing = shown ? shown.people.length + shown.updates.length : 0;
  const changeLabel = { name: labels.name, locale: labels.locale, role: labels.role };
  const noName = rows !== null && !mapping.includes("name");

  return (
    <>
      <PageHeader
        title={t`Import people`}
        description={t`Add many people at once from a spreadsheet; invite them from the people list afterwards.`}
      />
      {!started ? (
        <>
          <p className="ui-muted csv-help">
            <Trans>
              Columns in English or Spanish are recognised: name, email, role (operator, technician,
              manager, admin), site (its name or code) and locale (such as es or en-US).
            </Trans>
          </p>
          <CsvSource
            sheetHint={[
              "people",
              "person",
              "persona",
              "gente",
              "user",
              "usuario",
              "team",
              "equipo",
            ]}
            onRows={onRows}
            placeholder="name,email,role,site"
            template={{ name: "people-template.csv", text: TEMPLATE }}
          />
        </>
      ) : null}

      {rows && shown ? (
        <>
          {!started ? (
            <section className="wo__section" aria-labelledby="pimp-map-title">
              <h2 id="pimp-map-title" className="wo__section-title">
                <Trans>Columns</Trans>
              </h2>
              <div className="settings__inline">
                <Field label={t`Role for rows without one`} htmlFor={ids.role}>
                  <Select
                    id={ids.role}
                    value={defaultRole}
                    onChange={(e) => setDefaultRole(e.target.value as Role)}
                  >
                    {ROLES.map((r) => (
                      <option key={r} value={r}>
                        {roleLabels[r]}
                      </option>
                    ))}
                  </Select>
                </Field>
                {sites.length > 1 ? (
                  <Field label={t`Site for rows without one`} htmlFor={ids.site}>
                    <Select
                      id={ids.site}
                      value={defaultSite}
                      onChange={(e) => setDefaultSite(e.target.value)}
                    >
                      {sites.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </Select>
                  </Field>
                ) : null}
              </div>
              <ImportModeChoice
                value={mode}
                onChange={setMode}
                hint={
                  <Trans>
                    A person is found by their email (any case), which never changes; the role
                    changes at the row's site only when the role cell is filled.
                  </Trans>
                }
              />
              <ColumnMapping
                header={rows[0] ?? []}
                sample={rows[1]}
                mapping={mapping}
                fields={PEOPLE_IMPORT_FIELDS.map((f) => ({ value: f, label: labels[f] }))}
                onChange={setMapping}
              />
              {noName ? (
                <p className="asset__error" role="alert">
                  <Trans>Choose the column that holds the names.</Trans>
                </p>
              ) : null}
            </section>
          ) : null}

          <section className="wo__section" aria-labelledby="pimp-preview-title">
            <h2 id="pimp-preview-title" className="wo__section-title">
              <Trans>Preview</Trans>
            </h2>
            <ul className="csv-counts" data-testid="import-counts">
              <li>
                <Plural value={shown.rows.length} one="# row" other="# rows" />
              </li>
              <li data-testid="import-ready">
                <Plural value={clean} one="# ready to import" other="# ready to import" />
              </li>
              <li data-testid="import-problems" data-count={problems}>
                <Plural
                  value={problems}
                  one="# with problems (skipped)"
                  other="# with problems (skipped)"
                />
              </li>
            </ul>
            {mode === "update" && actions ? <ActionCountsLine counts={actions} /> : null}
            <div className="ui-table-scroll csv-preview">
              <table className="ui-table" data-testid="import-preview">
                <caption className="ui-visually-hidden">{t`Rows of the file`}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t`Row`}</th>
                    <th scope="col">{t`Name`}</th>
                    <th scope="col">{t`Email`}</th>
                    <th scope="col">{t`Role`}</th>
                    <th scope="col">{t`Site`}</th>
                    <th scope="col">{t`Action`}</th>
                    <th scope="col">{t`Check`}</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.rows.map((r) => (
                    <tr key={r.row} data-problems={r.problems.length}>
                      <td className="ui-mono">{r.row}</td>
                      <td>{r.values.name}</td>
                      <td>{r.values.email ?? "—"}</td>
                      <td>{roleLabels[r.values.role]}</td>
                      <td>{sites.find((s) => s.id === r.values.site_id)?.name ?? "—"}</td>
                      <ImportActionCell
                        action={r.action}
                        changes={r.changes.map((c) => ({
                          label: changeLabel[c.field],
                          from: c.field === "role" && isRole(c.from) ? roleLabels[c.from] : c.from,
                          to: c.field === "role" && isRole(c.to) ? roleLabels[c.to] : c.to,
                        }))}
                      />
                      <td>
                        {r.problems.length === 0 ? (
                          <>
                            <span className="csv-ok">{t`Ready`}</span>
                            {r.notes?.map((n) => (
                              <p key={n.kind} className="ui-muted" data-testid="import-note">
                                {noteText(n)}
                              </p>
                            ))}
                          </>
                        ) : (
                          <ul className="csv-problems">
                            {r.problems.map((p, i) => (
                              // biome-ignore lint/suspicious/noArrayIndexKey: problems of one row, in order
                              <li key={i}>{problemText(p)}</li>
                            ))}
                          </ul>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="wo__section" aria-label={t`Import`} data-testid="import-run">
            {state.phase === "idle" || state.phase === "offline" ? (
              <>
                <Button
                  variant="primary"
                  disabled={writing === 0 || noName}
                  onClick={() => void start()}
                >
                  <Plural value={writing} one="Import # person" other="Import # people" />
                </Button>
                {state.phase === "offline" ? (
                  <p className="asset__error" role="alert">
                    <Trans>
                      The import needs a connection to the server. Connect and try again.
                    </Trans>
                  </p>
                ) : null}
              </>
            ) : null}
            {state.phase === "checking" ? (
              <p className="ui-muted" aria-live="polite">
                <Trans>Checking the connection…</Trans>
              </p>
            ) : null}
            {state.phase === "writing" ? (
              <ImportProgress done={state.done} total={state.total} />
            ) : null}
            {state.phase === "failed" ? (
              <ImportFailed done={state.done} total={state.total} error={state.error} />
            ) : null}
            {state.phase === "written" && status ? (
              <div className="csv-summary" data-testid="import-summary">
                <h3 className="asset__subtitle">
                  <Trans>Imported</Trans>
                </h3>
                {mode === "update" && actions ? <ActionCountsLine counts={actions} /> : null}
                <p>
                  <Plural
                    value={shown.people.length}
                    one="# person added."
                    other="# people added."
                  />{" "}
                  {shown.updates.length > 0 ? (
                    <>
                      <span data-testid="import-updated">
                        <Plural
                          value={shown.updates.length}
                          one="# person updated."
                          other="# people updated."
                        />
                      </span>{" "}
                    </>
                  ) : null}
                  {problems > 0 ? (
                    <Plural value={problems} one="# row skipped." other="# rows skipped." />
                  ) : null}
                </p>
                <ImportProblemList rows={shown.rows} text={problemText} />
                <p aria-live="polite" data-testid="import-server">
                  {status.waiting > 0 ? (
                    <Plural
                      value={status.waiting}
                      one="Waiting for the server: # change."
                      other="Waiting for the server: # changes."
                    />
                  ) : status.refused > 0 ? (
                    <Plural
                      value={status.refused}
                      one="The server refused # change: see Sync → Needs attention."
                      other="The server refused # changes: see Sync → Needs attention."
                    />
                  ) : (
                    <Trans>The server has confirmed everything.</Trans>
                  )}
                </p>
                <div className="settings__form-actions">
                  <Link to="/settings/people" className="ui-btn ui-btn--primary">
                    {t`Open the people list`}
                  </Link>
                </div>
              </div>
            ) : null}
          </section>
        </>
      ) : null}
    </>
  );
}
