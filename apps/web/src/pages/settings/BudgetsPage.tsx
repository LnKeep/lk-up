// `/settings/budgets` (contracts §122.9; plan 6.1 П4; parity A6 «GL-код у категории; бюджет
// площадка/год»), manager and up: the general-ledger codes costs are booked to, the month the fiscal
// year starts in, and a site's budget for a fiscal year — a total and, if wanted, an amount per code.
// A GL code is never deleted: **Deactivate** stops the forms offering it, and every row that names it
// stays valid and counted. Save on the budgets is one `writeMany`: a create per new amount, an update
// per changed one, a delete per cleared one. Money is in the site's currency; a person sees a site's
// budget where costs are shown to them (§118.5).

import { Trans, useLingui } from "@lingui/react/macro";
import { type BudgetRow, GL_CODE_MAX, GL_NAME_MAX, moneySiteIds, roleAt } from "@lkup/schema";
import { Button, Field, Input, PageHeader, Select, StatusBadge } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import {
  currentFiscalYear,
  fiscalYearLabel,
  type GlCodeRow,
  glCodeLabel,
  glCodeScopes,
  liveBudgetRows,
  mayMapGlCodes,
  mayWriteBudget,
  useFiscalStartMonth,
  useGlCodes,
  useSiteZone,
} from "../../lib/budgets.ts";
import { parseMoney } from "../../lib/purchasing.ts";
import { useSiteNames } from "../../lib/work-orders.tsx";
import { useSync } from "../../sync/context.tsx";
import { fieldString, useActor, useLive, usePendingKeys, useReplica } from "../../sync/replica.ts";
import { AdminTable, RoleGate, SyncStateBadge } from "./shared.tsx";

/** The scope select's value for the whole organization (a site id is a ULID, never this). */
const ORG = "org";

export function BudgetsPage() {
  return (
    <RoleGate minimum="manager">
      <BudgetsScreen />
    </RoleGate>
  );
}

function BudgetsScreen() {
  const { t } = useLingui();
  return (
    <>
      <PageHeader
        title={t`GL codes and budgets`}
        description={t`The accounting codes costs are booked to, and a budget per site and year.`}
      />
      <GlCodes />
      <FiscalStart />
      <Budgets />
    </>
  );
}

// ----- the fiscal year -----

/** The month names of the device's language, January first. */
function useMonthNames(): string[] {
  const { i18n } = useLingui();
  return useMemo(
    () =>
      Array.from({ length: 12 }, (_, i) =>
        new Intl.DateTimeFormat(i18n.locale, { month: "long", timeZone: "UTC" }).format(
          new Date(Date.UTC(2026, i, 1)),
        ),
      ),
    [i18n.locale],
  );
}

/** Administrators pick the month the fiscal year starts in; everyone else reads the sentence. */
function FiscalStart() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const org = useLive("org")[0];
  const pending = usePendingKeys();
  const start = useFiscalStartMonth();
  const months = useMonthNames();
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const month = months[start - 1] ?? "";

  async function change(next: number): Promise<void> {
    if (!org || busy || next === start) return;
    setBusy(true);
    setError(null);
    try {
      const raw = org.fields.settings;
      const settings: Record<string, unknown> =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? { ...(raw as Record<string, unknown>) }
          : {};
      // January is the default: the key goes away.
      if (next === 1) delete settings.fiscal_year_start_month;
      else settings.fiscal_year_start_month = next;
      await sync.write({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: Object.keys(settings).length > 0 ? settings : null },
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="wo__section" aria-labelledby="fiscal-title">
      <h2 id="fiscal-title" className="wo__section-title">
        <Trans>Fiscal year</Trans>
      </h2>
      {actor?.role === "admin" ? (
        <Field label={t`The fiscal year starts in`} htmlFor={id}>
          <Select
            id={id}
            value={String(start)}
            disabled={busy || !org}
            data-testid="fiscal-start"
            onChange={(e) => void change(Number(e.target.value))}
          >
            {months.map((name, i) => (
              <option key={name} value={String(i + 1)}>
                {name}
              </option>
            ))}
          </Select>
        </Field>
      ) : (
        <p className="settings__note" data-testid="fiscal-start">
          <Trans>The fiscal year starts in {month}. An administrator can change it.</Trans>
        </p>
      )}
      <p className="ui-muted settings__note">
        <Trans>
          A fiscal year is named by the year it starts in; budgets and the Budget report follow it.
        </Trans>{" "}
        {org && pending.has(`org/${org.entity_id}`) ? <SyncStateBadge pending /> : null}
      </p>
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </section>
  );
}

// ----- the codes -----

type CodeProblem = "code_empty" | "code_long" | "name_empty" | "name_long" | "taken";

/**
 * What is wrong with a code typed for a scope (null = the whole organization), or null: the
 * authority's `gl_code_taken` before it is asked — no two equal keys (trimmed, any case) where either
 * is org-wide or both are of one site, an inactive code counting. `self` is the code being edited.
 */
export function glCodeProblem(
  draft: { code: string; name: string },
  all: readonly GlCodeRow[],
  scope: string | null,
  self: string | null,
): CodeProblem | null {
  const code = draft.code.trim();
  if (code === "") return "code_empty";
  if (code.length > GL_CODE_MAX) return "code_long";
  const name = draft.name.trim();
  if (name === "") return "name_empty";
  if (name.length > GL_NAME_MAX) return "name_long";
  const key = code.toLowerCase();
  for (const other of all) {
    if (other.deleted || other.id === self) continue;
    const reach = scope === null || other.site_id === null || other.site_id === scope;
    if (reach && other.code.trim().toLowerCase() === key) return "taken";
  }
  return null;
}

function GlCodes() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const codes = useGlCodes();
  const sites = useSiteNames();
  const pending = usePendingKeys();
  const scopes = glCodeScopes(actor);
  const ids = { code: useId(), name: useId(), scope: useId() };
  const [form, setForm] = useState<{
    editing: string | null;
    code: string;
    name: string;
    scope: string | null;
  } | null>(null);
  const [problem, setProblem] = useState<CodeProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scopeName = (siteId: string | null) =>
    siteId === null ? t`All sites` : (sites.get(siteId) ?? t`Another site`);
  const problemText: Record<CodeProblem, string> = {
    code_empty: t`The code cannot be empty.`,
    code_long: t`At most ${GL_CODE_MAX} characters.`,
    name_empty: t`The name cannot be empty.`,
    name_long: t`At most ${GL_NAME_MAX} characters.`,
    taken: t`There is already a GL code like this.`,
  };
  /** A code of a site is a manager's there; an org-wide one an administrator's (contracts §122.7, review M4). */
  const mayEdit = (row: GlCodeRow): boolean =>
    actor !== null &&
    (row.site_id === null ? mayMapGlCodes(actor) : mayWriteBudget(actor, row.site_id));

  async function run(action: () => Promise<void>): Promise<boolean> {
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

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!form) return;
    const found = glCodeProblem(form, codes.all, form.scope, form.editing);
    setProblem(found);
    if (found) return;
    const code = form.code.trim();
    const name = form.name.trim().replace(/\s+/g, " ");
    const ok = await run(async () => {
      if (form.editing) {
        await sync.write({
          entity: "gl_code",
          entity_id: form.editing,
          kind: "update",
          payload: { code, name },
        });
      } else {
        // `active` always travels: the replica keeps what the op carried, not the column default.
        await sync.write({
          entity: "gl_code",
          kind: "create",
          payload: { site_id: form.scope, code, name, active: true },
        });
      }
    });
    if (ok) setForm(null);
  }

  async function setActive(row: GlCodeRow, active: boolean): Promise<void> {
    await run(async () => {
      await sync.write({
        entity: "gl_code",
        entity_id: row.id,
        kind: "update",
        payload: { active },
      });
    });
  }

  return (
    <section className="wo__section" aria-labelledby="gl-codes-title" data-testid="gl-codes">
      <h2 id="gl-codes-title" className="wo__section-title">
        <Trans>GL codes</Trans>
      </h2>
      <p className="ui-muted settings__note">
        <Trans>
          A code is never deleted: deactivate it and no form offers it, while every cost and order
          line that names it stays valid.
        </Trans>
      </p>
      {mayMapGlCodes(actor) ? null : (
        <p className="ui-muted settings__note" data-testid="gl-code-admins-note">
          <Trans>
            Codes for all sites are kept by administrators; you change the codes of the sites you
            manage.
          </Trans>
        </p>
      )}
      {scopes.length > 0 && form === null ? (
        <p className="settings__form-actions">
          <Button
            variant="primary"
            data-testid="gl-code-add"
            onClick={() => {
              setProblem(null);
              setForm({ editing: null, code: "", name: "", scope: scopes[0] ?? null });
            }}
          >
            <Trans>Add GL code</Trans>
          </Button>
        </p>
      ) : null}
      {form ? (
        <form
          className="settings__form"
          onSubmit={(e) => void save(e)}
          noValidate
          aria-label={form.editing ? t`Edit GL code` : t`New GL code`}
          data-testid="gl-code-form"
        >
          <Field
            label={t`Code`}
            htmlFor={ids.code}
            error={
              problem === "code_empty" || problem === "code_long" || problem === "taken"
                ? problemText[problem]
                : undefined
            }
          >
            <Input
              id={ids.code}
              className="ui-mono"
              value={form.code}
              maxLength={GL_CODE_MAX}
              placeholder={t`e.g. 6100`}
              invalid={problem === "code_empty" || problem === "code_long" || problem === "taken"}
              disabled={busy}
              data-testid="gl-code-code"
              onChange={(e) => {
                setForm({ ...form, code: e.target.value });
                setProblem(null);
              }}
            />
          </Field>
          <Field
            label={t`Name`}
            htmlFor={ids.name}
            error={
              problem === "name_empty" || problem === "name_long" ? problemText[problem] : undefined
            }
          >
            <Input
              id={ids.name}
              value={form.name}
              maxLength={GL_NAME_MAX}
              placeholder={t`e.g. Maintenance and repairs`}
              invalid={problem === "name_empty" || problem === "name_long"}
              disabled={busy}
              data-testid="gl-code-name"
              onChange={(e) => {
                setForm({ ...form, name: e.target.value });
                setProblem(null);
              }}
            />
          </Field>
          <Field label={t`Where`} htmlFor={ids.scope}>
            <Select
              id={ids.scope}
              value={form.scope ?? ORG}
              disabled={busy || form.editing !== null}
              data-testid="gl-code-scope"
              onChange={(e) => {
                setForm({ ...form, scope: e.target.value === ORG ? null : e.target.value });
                setProblem(null);
              }}
            >
              {scopes.map((s) => (
                <option key={s ?? ORG} value={s ?? ORG}>
                  {scopeName(s)}
                </option>
              ))}
            </Select>
          </Field>
          <div className="settings__form-actions">
            <Button type="submit" variant="primary" disabled={busy} data-testid="gl-code-save">
              <Trans>Save</Trans>
            </Button>
            <Button disabled={busy} onClick={() => setForm(null)}>
              <Trans>Cancel</Trans>
            </Button>
          </div>
        </form>
      ) : null}
      <AdminTable
        caption={t`GL codes`}
        empty={t`No GL codes yet.`}
        rows={codes.all.filter((c) => !c.deleted)}
        rowKey={(r) => r.id}
        columns={[
          {
            key: "code",
            header: t`Code`,
            render: (r) => (
              <span className="ui-mono" data-testid="gl-code-row" data-code={r.code}>
                {r.code}
                {pending.has(`gl_code/${r.id}`) ? <SyncStateBadge pending /> : null}
              </span>
            ),
          },
          { key: "name", header: t`Name`, render: (r) => r.name },
          { key: "scope", header: t`Sites`, render: (r) => scopeName(r.site_id) },
          {
            key: "active",
            header: t`Active`,
            render: (r) =>
              r.active ? (
                <StatusBadge tone="run">{t`Active`}</StatusBadge>
              ) : (
                <StatusBadge>{t`Inactive`}</StatusBadge>
              ),
          },
          {
            key: "actions",
            header: t`Actions`,
            actions: true,
            render: (r) =>
              !mayEdit(r) ? null : (
                <span className="settings__badges">
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      setProblem(null);
                      setForm({ editing: r.id, code: r.code, name: r.name, scope: r.site_id });
                    }}
                  >
                    <Trans>Edit</Trans>
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy}
                    data-testid="gl-code-active"
                    onClick={() => void setActive(r, !r.active)}
                  >
                    {r.active ? <Trans>Deactivate</Trans> : <Trans>Activate</Trans>}
                  </Button>
                </span>
              ),
          },
        ]}
      />
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </section>
  );
}

// ----- the budgets -----

/** The key of a budget field in the form: the site's total, or a GL code's id. */
const TOTAL = "";

function Budgets() {
  const { t, i18n } = useLingui();
  const actor = useActor();
  const sites = useLive("site");
  const start = useFiscalStartMonth();
  // The sites whose budgets the person sees: where costs are shown to them (contracts §118.5).
  const visible = useMemo(() => (actor ? moneySiteIds(actor) : []), [actor]);
  const [chosenSite, setSite] = useState<string | null>(null);
  const [chosenYear, setYear] = useState<number | null>(null);
  const siteId = chosenSite && visible.includes(chosenSite) ? chosenSite : (visible[0] ?? null);
  const zone = useSiteZone(siteId);
  const rows = liveBudgetRows(useReplica("budget"));
  const current = currentFiscalYear(Date.now(), zone, start);
  const years = useMemo(() => {
    const set = new Set<number>([current - 2, current - 1, current, current + 1]);
    for (const r of rows) if (r.site_id === siteId) set.add(r.year);
    return [...set].sort((a, b) => b - a);
  }, [current, rows, siteId]);
  const year = chosenYear !== null && years.includes(chosenYear) ? chosenYear : current;
  const ids = { site: useId(), year: useId() };
  const site = sites.find((s) => s.entity_id === siteId);

  if (siteId === null || !actor) return null;
  return (
    <section className="wo__section" aria-labelledby="budgets-title" data-testid="budgets">
      <h2 id="budgets-title" className="wo__section-title">
        <Trans>Budgets</Trans>
      </h2>
      <div className="settings__toolbar">
        {visible.length > 1 ? (
          <Field label={t`Site`} htmlFor={ids.site}>
            <Select
              id={ids.site}
              value={siteId}
              data-testid="budget-site"
              onChange={(e) => setSite(e.target.value)}
            >
              {visible.map((s) => (
                <option key={s} value={s}>
                  {fieldString(
                    sites.find((x) => x.entity_id === s),
                    "name",
                  ) ?? s}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <Field label={t`Fiscal year`} htmlFor={ids.year}>
          <Select
            id={ids.year}
            value={String(year)}
            data-testid="budget-year"
            onChange={(e) => setYear(Number(e.target.value))}
          >
            {years.map((y) => (
              <option key={y} value={String(y)}>
                {fiscalYearLabel(y, start, i18n.locale)}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <BudgetForm
        key={`${siteId}:${year}`}
        siteId={siteId}
        year={year}
        currency={fieldString(site, "currency") ?? ""}
        rows={rows.filter((r) => r.site_id === siteId && r.year === year)}
        writable={mayWriteBudget(actor, siteId) && roleAt(actor, siteId) !== null}
      />
    </section>
  );
}

function BudgetForm({
  siteId,
  year,
  currency,
  rows,
  writable,
}: {
  siteId: string;
  year: number;
  currency: string;
  rows: readonly BudgetRow[];
  writable: boolean;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const codes = useGlCodes();
  const byKey = useMemo(() => new Map(rows.map((r) => [r.gl_code_id ?? TOTAL, r])), [rows]);
  // The codes in the site's reach that are active or already have a row.
  const shown = codes.all.filter(
    (c) =>
      !c.deleted && (c.site_id === null || c.site_id === siteId) && (c.active || byKey.has(c.id)),
  );
  const initial = (key: string): string => {
    const row = byKey.get(key);
    return row ? String(row.amount) : "";
  };
  const [typed, setTyped] = useState<Record<string, string>>({});
  const value = (key: string): string => typed[key] ?? initial(key);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || !writable) return;
    const writes: Parameters<typeof sync.writeMany>[0][number][] = [];
    for (const key of [TOTAL, ...shown.map((c) => c.id)]) {
      const text = value(key).trim();
      const row = byKey.get(key);
      if (text === "") {
        if (row) writes.push({ entity: "budget", entity_id: row.id, kind: "delete", payload: {} });
        continue;
      }
      // At most two decimals and no thousands separator: «10,000» is refused, never read as 10.00
      // (review M2 of §122).
      const amount = parseMoney(text);
      if (amount === null || amount === undefined) {
        setProblem(
          t`Enter each amount as a number, 0 or more, with at most two decimals and no thousands separator (for example 10000.50).`,
        );
        return;
      }
      if (row) {
        if (row.amount !== amount) {
          writes.push({ entity: "budget", entity_id: row.id, kind: "update", payload: { amount } });
        }
      } else {
        writes.push({
          entity: "budget",
          kind: "create",
          payload: {
            site_id: siteId,
            year,
            gl_code_id: key === TOTAL ? null : key,
            amount,
          },
        });
      }
    }
    setProblem(null);
    setSaved(false);
    if (writes.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      await sync.writeMany(writes);
      setTyped({});
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const field = (key: string, label: string, testId: string, glId?: string) => (
    <Field label={label} htmlFor={`budget-${key || "total"}`} key={key || "total"}>
      <span className="budget-field">
        <Input
          id={`budget-${key || "total"}`}
          className="ui-mono"
          inputMode="decimal"
          value={value(key)}
          readOnly={!writable}
          disabled={busy}
          data-testid={testId}
          {...(glId ? { "data-gl": glId } : {})}
          onChange={(e) => {
            setTyped({ ...typed, [key]: e.target.value });
            setSaved(false);
          }}
        />
        <span className="ui-muted ui-mono">{currency}</span>
      </span>
    </Field>
  );

  return (
    <form className="settings__form" onSubmit={(e) => void save(e)} noValidate>
      <p className="ui-muted settings__note">
        {writable ? (
          <Trans>
            Leave an amount empty for none. With no site total, the sum of the codes is the budget.
          </Trans>
        ) : (
          <Trans>Only a manager of this site changes its budget.</Trans>
        )}
      </p>
      {field(TOTAL, t`Site total`, "budget-total")}
      {shown.map((c) => field(c.id, glCodeLabel(c), "budget-gl", c.id))}
      {problem ? (
        <p className="wo__error" role="alert" data-testid="budget-problem">
          {problem}
        </p>
      ) : null}
      {writable ? (
        <div className="settings__form-actions">
          <Button type="submit" variant="primary" data-testid="budget-save">
            <Trans>Save</Trans>
          </Button>
          {saved ? (
            <span className="ui-muted" role="status" data-testid="budget-saved">
              <Trans>Saved.</Trans>
            </span>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </form>
  );
}
