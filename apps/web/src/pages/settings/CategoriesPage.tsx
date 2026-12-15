// `/settings/categories` (plan 3.5, 4.2; contracts §28), manager and up: the org-wide category
// lists, one for assets and one for work orders — add, rename, delete (with "N assets use it").
// Every change is one `category` op through the sync queue. A deleted category stays in the
// replica, so assets and work orders that carry it keep its name; the forms stop offering it.
// Contracts §65.3: a work-order category may name a responsible person (technician and up), told
// of a new request in it and pre-filled as the assignee when the request is accepted.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { CATEGORY_NAME_MAX, type CategoryScope } from "@lkup/schema";
import { Button, Dialog, Field, Input, PageHeader, Select } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { Link } from "react-router";
import { GlCodeSelect } from "../../components/GlCodeSelect.tsx";
import { glCodeLabel, mayMapGlCodes, useGlCodes } from "../../lib/budgets.ts";
import { type CategoryRow, findCategory, useCategories } from "../../lib/categories.tsx";
import { usePersonNames } from "../../lib/work-orders.tsx";
import { useSync } from "../../sync/context.tsx";
import { fieldString, useActor, useLive, usePendingKeys } from "../../sync/replica.ts";
import { AdminTable, RoleGate, SyncStateBadge } from "./shared.tsx";

export function CategoriesPage() {
  return (
    <RoleGate minimum="manager">
      <CategoriesScreen />
    </RoleGate>
  );
}

function CategoriesScreen() {
  const { t } = useLingui();
  return (
    <>
      <PageHeader
        title={t`Categories`}
        description={t`Your own groups for assets, work orders and parts, shared by every site.`}
      />
      <CategoryList scope="asset" />
      <CategoryList scope="work_order" />
      <CategoryList scope="part" />
    </>
  );
}

/** Live records per category id: what "N assets use it" counts. */
function useUsage(scope: CategoryScope): Map<string, number> {
  const records = useLive(scope === "asset" ? "asset" : scope === "part" ? "part" : "work_order");
  return useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of records) {
      const id = r.fields.category_id;
      if (typeof id === "string") counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }, [records]);
}

const RESPONSIBLE_ROLES = new Set(["technician", "manager", "admin"]);

/** People who may be a category's responsible person: a live technician-or-up membership. */
function useResponsibleCandidates(): Array<{ id: string; name: string }> {
  const names = usePersonNames();
  const memberships = useLive("membership");
  return useMemo(() => {
    const ids = new Set<string>();
    for (const m of memberships) {
      const person = fieldString(m, "person_id");
      if (person && RESPONSIBLE_ROLES.has(String(m.fields.role)) && names.has(person)) {
        ids.add(person);
      }
    }
    return [...ids]
      .map((id) => ({ id, name: names.get(id) ?? id }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [memberships, names]);
}

type NameProblem = "empty" | "too_long" | "taken";

function nameProblem(
  name: string,
  all: readonly CategoryRow[],
  scope: CategoryScope,
  self: string | null,
): NameProblem | null {
  const trimmed = name.trim();
  if (trimmed === "") return "empty";
  if (trimmed.length > CATEGORY_NAME_MAX) return "too_long";
  const clash = findCategory(all, scope, trimmed);
  return clash && clash.id !== self ? "taken" : null;
}

function CategoryList({ scope }: { scope: CategoryScope }) {
  const { t } = useLingui();
  const sync = useSync();
  const data = useCategories();
  const usage = useUsage(scope);
  const pending = usePendingKeys();
  const actor = useActor();
  const glCodes = useGlCodes();
  // Review M4 of §122: an administrator maps a category to an account; a manager reads the map.
  const mayMap = mayMapGlCodes(actor);
  const rows = data.live(scope);
  const addId = useId();
  const renameId = useId();
  const [name, setName] = useState("");
  const [addProblem, setAddProblem] = useState<NameProblem | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [renameProblem, setRenameProblem] = useState<NameProblem | null>(null);
  const [deleting, setDeleting] = useState<CategoryRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const candidates = useResponsibleCandidates();
  const names = usePersonNames();

  const title =
    scope === "asset"
      ? t`Asset categories`
      : scope === "part"
        ? t`Part categories`
        : t`Work-order categories`;
  const problemText: Record<NameProblem, string> = {
    empty: t`The name cannot be empty.`,
    too_long: t`At most ${CATEGORY_NAME_MAX} characters.`,
    taken: t`There is already a category with this name.`,
  };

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

  async function add(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const problem = nameProblem(name, data.all, scope, null);
    setAddProblem(problem);
    if (problem) return;
    const ok = await run(async () => {
      await sync.write({
        entity: "category",
        kind: "create",
        payload: { name: name.trim().replace(/\s+/g, " "), applies_to: scope },
      });
    });
    if (ok) setName("");
  }

  async function rename(row: CategoryRow): Promise<void> {
    const next = draft.trim().replace(/\s+/g, " ");
    if (next === row.name) {
      setEditing(null);
      return;
    }
    const problem = nameProblem(next, data.all, scope, row.id);
    setRenameProblem(problem);
    if (problem) return;
    const ok = await run(async () => {
      await sync.write({
        entity: "category",
        entity_id: row.id,
        kind: "update",
        payload: { name: next },
      });
    });
    if (ok) setEditing(null);
  }

  async function setResponsible(row: CategoryRow, personId: string): Promise<void> {
    const next = personId === "" ? null : personId;
    if (next === row.responsible_id) return;
    await run(async () => {
      await sync.write({
        entity: "category",
        entity_id: row.id,
        kind: "update",
        payload: { responsible_id: next },
      });
    });
  }

  /** Contracts §122.2: the org-wide GL code the category's costs are booked to (none = null); an administrator's (review M4). */
  async function setGlCode(row: CategoryRow, glId: string): Promise<void> {
    const next = glId === "" ? null : glId;
    if (next === row.gl_code_id) return;
    await run(async () => {
      await sync.write({
        entity: "category",
        entity_id: row.id,
        kind: "update",
        payload: { gl_code_id: next },
      });
    });
  }

  async function remove(row: CategoryRow): Promise<void> {
    const ok = await run(async () => {
      await sync.write({ entity: "category", entity_id: row.id, kind: "delete", payload: {} });
    });
    if (ok) setDeleting(null);
  }

  const deletingName = deleting?.name ?? "";
  const deletingUse = deleting ? (usage.get(deleting.id) ?? 0) : 0;
  return (
    <section
      className="wo__section categories"
      aria-labelledby={`categories-${scope}`}
      data-testid={`categories-${scope}`}
    >
      <h2 id={`categories-${scope}`} className="wo__section-title">
        {title}
      </h2>
      <form
        className="categories__add"
        onSubmit={(e) => void add(e)}
        noValidate
        aria-label={
          scope === "asset"
            ? t`New asset category`
            : scope === "part"
              ? t`New part category`
              : t`New work-order category`
        }
      >
        <Field
          label={t`New category`}
          htmlFor={addId}
          error={addProblem ? problemText[addProblem] : undefined}
          className="categories__name"
        >
          <Input
            id={addId}
            value={name}
            maxLength={CATEGORY_NAME_MAX}
            invalid={addProblem !== null}
            disabled={busy}
            placeholder={
              scope === "asset"
                ? t`e.g. Packaging`
                : scope === "part"
                  ? t`e.g. Bearings`
                  : t`e.g. Electrical`
            }
            onChange={(e) => {
              setName(e.target.value);
              setAddProblem(null);
            }}
          />
        </Field>
        <Button type="submit" variant="primary" disabled={busy}>
          <Trans>Add</Trans>
        </Button>
      </form>
      <AdminTable
        caption={title}
        empty={t`No categories yet.`}
        rows={rows}
        rowKey={(r) => r.id}
        columns={[
          {
            key: "name",
            header: t`Name`,
            render: (r) =>
              editing === r.id ? (
                <span className="categories__rename">
                  <label className="ui-visually-hidden" htmlFor={renameId}>
                    {t`New name`}
                  </label>
                  <Input
                    id={renameId}
                    value={draft}
                    maxLength={CATEGORY_NAME_MAX}
                    invalid={renameProblem !== null}
                    disabled={busy}
                    autoFocus
                    onChange={(e) => {
                      setDraft(e.target.value);
                      setRenameProblem(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void rename(r);
                      if (e.key === "Escape") setEditing(null);
                    }}
                  />
                  {renameProblem ? (
                    <span className="ui-field__error" role="alert">
                      {problemText[renameProblem]}
                    </span>
                  ) : null}
                </span>
              ) : (
                <span className="categories__label">
                  {r.name}
                  {pending.has(`category/${r.id}`) ? <SyncStateBadge pending /> : null}
                </span>
              ),
          },
          ...(scope === "work_order"
            ? [
                {
                  key: "responsible",
                  header: t`Responsible`,
                  render: (r: CategoryRow) => {
                    const name = r.name;
                    const kept =
                      r.responsible_id !== null &&
                      !candidates.some((p) => p.id === r.responsible_id);
                    return (
                      <Select
                        aria-label={t`Responsible for ${name}`}
                        data-testid="category-responsible"
                        value={r.responsible_id ?? ""}
                        disabled={busy}
                        onChange={(e) => void setResponsible(r, e.target.value)}
                      >
                        <option value="">{t`Nobody`}</option>
                        {kept && r.responsible_id ? (
                          <option value={r.responsible_id}>
                            {names.get(r.responsible_id) ?? t`Unknown person`}
                          </option>
                        ) : null}
                        {candidates.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </Select>
                    );
                  },
                },
              ]
            : []),
          // Contracts §122.2, §122.10: work-order and part categories carry a GL code (an org-wide
          // one — a category is the organization's); the select shows once an active code exists.
          ...(scope === "work_order" || scope === "part"
            ? [
                {
                  key: "gl",
                  header: t`GL code`,
                  render: (r: CategoryRow) => {
                    const name = r.name;
                    if (!mayMap) {
                      const current = r.gl_code_id ? glCodes.byId.get(r.gl_code_id) : undefined;
                      return (
                        <span data-testid="category-gl-text">
                          {current ? glCodeLabel(current) : "—"}
                        </span>
                      );
                    }
                    return (
                      <GlCodeSelect
                        value={r.gl_code_id ?? ""}
                        onChange={(v) => void setGlCode(r, v)}
                        siteId={null}
                        inherits="none"
                        testId="category-gl"
                        label={t`GL code of ${name}`}
                        disabled={busy}
                      />
                    );
                  },
                },
              ]
            : []),
          {
            key: "use",
            header: scope === "asset" ? t`Assets` : scope === "part" ? t`Parts` : t`Work orders`,
            phone: "end",
            align: "end",
            render: (r) => <span className="ui-mono">{usage.get(r.id) ?? 0}</span>,
          },
          {
            key: "actions",
            header: t`Actions`,
            actions: true,
            render: (r) =>
              editing === r.id ? (
                <span className="settings__badges">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    onClick={() => void rename(r)}
                  >
                    <Trans>Save</Trans>
                  </Button>
                  <Button size="sm" disabled={busy} onClick={() => setEditing(null)}>
                    <Trans>Cancel</Trans>
                  </Button>
                </span>
              ) : (
                <span className="settings__badges">
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      setEditing(r.id);
                      setDraft(r.name);
                      setRenameProblem(null);
                    }}
                  >
                    <Trans>Rename</Trans>
                  </Button>
                  <Button size="sm" variant="danger" disabled={busy} onClick={() => setDeleting(r)}>
                    <Trans>Delete</Trans>
                  </Button>
                </span>
              ),
          },
        ]}
      />
      {/* Contracts §119.21: the responsible person stays; routing by machine or site is a rule. */}
      {scope === "work_order" ? (
        <p className="ui-muted settings__note" data-testid="category-automations-hint">
          <Trans>
            To route by asset or site, use <Link to="/settings/automations">Automations</Link>.
          </Trans>
        </p>
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
      {deleting ? (
        <Dialog
          title={t`Delete “${deletingName}”?`}
          onClose={() => setDeleting(null)}
          closeLabel={t`Cancel`}
          busy={busy}
          data-testid="category-delete"
          actions={
            <>
              <Button variant="danger" disabled={busy} onClick={() => void remove(deleting)}>
                <Trans>Delete</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setDeleting(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            {scope === "asset" ? (
              <Plural
                value={deletingUse}
                _0="No asset uses it."
                one="# asset uses it."
                other="# assets use it."
              />
            ) : scope === "part" ? (
              <Plural
                value={deletingUse}
                _0="No part uses it."
                one="# part uses it."
                other="# parts use it."
              />
            ) : (
              <Plural
                value={deletingUse}
                _0="No work order uses it."
                one="# work order uses it."
                other="# work orders use it."
              />
            )}{" "}
            <Trans>
              They keep its name, marked as removed; new assets and work orders can no longer pick
              it.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </section>
  );
}
