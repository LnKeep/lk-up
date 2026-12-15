// `/settings/failure-codes` (contracts §55; plan 6.1 П1; parity A4), managers and up: the org-wide
// failure codes in three tabs — problems, causes, actions — add, edit, deactivate (an inactive code
// stays on the work orders that carry it and is no longer offered). While there is no code at
// all, **Load the starter set** writes the thirty-one codes of ISO 14224-lite as one `writeMany`
// with derived ids, so two managers loading it offline converge instead of doubling the list; once
// there are codes, **Add the missing starter codes** writes the starter codes whose derived id is
// absent (a plant that loaded the thirty gets `NFF`, contracts §144). A code is unique in its kind
// in any case (the authority's `failure_code_duplicate`).

import "../../components/failure-codes.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  FAILURE_CODE_DESCRIPTION_MAX,
  FAILURE_CODE_KINDS,
  FAILURE_CODE_MAX,
  FAILURE_CODE_NAME_MAX,
  type FailureCodeKind,
} from "@lkup/schema";
import type { Payload } from "@lkup/sync";
import { Button, Field, Input, PageHeader, StatusBadge } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import {
  type FailureCodeRow,
  findCode,
  starterWrites,
  useCodeKindLabels,
  useCodeName,
  useFailureCodes,
  useMissingStarterCodes,
} from "../../lib/failure-codes.tsx";
import { useSync } from "../../sync/context.tsx";
import { usePendingKeys, useReplica } from "../../sync/replica.ts";
import { AdminTable, RoleGate, SyncStateBadge } from "./shared.tsx";

export function FailureCodesPage() {
  return (
    <RoleGate minimum="manager">
      <FailureCodesScreen />
    </RoleGate>
  );
}

type Problem =
  | "code_empty"
  | "code_long"
  | "code_space"
  | "code_taken"
  | "name_empty"
  | "name_long";

/** What is wrong with a draft, or null; `self` is the code being edited. */
export function draftProblem(
  draft: { code: string; name: string },
  kind: FailureCodeKind,
  all: readonly FailureCodeRow[],
  self: string | null,
): Problem | null {
  const code = draft.code.trim();
  if (code === "") return "code_empty";
  if (code.length > FAILURE_CODE_MAX) return "code_long";
  if (/\s/.test(code)) return "code_space";
  const clash = findCode(all, kind, code);
  if (clash && clash.id !== self) return "code_taken";
  const name = draft.name.trim();
  if (name === "") return "name_empty";
  if (name.length > FAILURE_CODE_NAME_MAX) return "name_long";
  return null;
}

function FailureCodesScreen() {
  const { t } = useLingui();
  const sync = useSync();
  const data = useFailureCodes();
  // Every row the replica holds, removed ones too: the derived ids are taken once loaded.
  const anyRow = useReplica("failure_code").length > 0;
  const missing = useMissingStarterCodes();
  const labels = useCodeKindLabels();
  const [tab, setTab] = useState<FailureCodeKind>("problem");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadStarter(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.writeMany(await starterWrites(missing ?? undefined));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        title={t`Failure codes`}
        description={t`What went wrong, why, and what was done: the codes a work order is finished with, shared by every site.`}
      />
      {!anyRow ? (
        <section className="wo__section" data-testid="failure-codes-starter">
          <p className="settings__note">
            <Trans>
              No codes yet. Start from thirty-one common ones (ISO 14224): eleven problems, ten
              causes and ten actions. You can rename, add and deactivate them afterwards.
            </Trans>
          </p>
          <Button variant="primary" disabled={busy} onClick={() => void loadStarter()}>
            <Trans>Load the starter set</Trans>
          </Button>
        </section>
      ) : missing !== null && missing.length > 0 ? (
        <section className="wo__section" data-testid="failure-codes-missing">
          <p className="settings__note">
            <Trans>
              The starter set has codes that are not in your list. Adding them leaves your own codes
              as they are.
            </Trans>
          </p>
          <Button variant="primary" disabled={busy} onClick={() => void loadStarter()}>
            <Plural
              value={missing.length}
              one="Add the missing starter code"
              other="Add the # missing starter codes"
            />
          </Button>
        </section>
      ) : null}
      <div className="wo-list__modes req-tabs" role="tablist" aria-label={t`Kind of code`}>
        {FAILURE_CODE_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            role="tab"
            id={`fc-tab-${kind}`}
            aria-selected={tab === kind}
            aria-controls="fc-tabpanel"
            className="wo-list__mode"
            onClick={() => setTab(kind)}
          >
            {labels[kind]}
            <span className="req-tabs__count">
              {data.all.filter((c) => c.kind === kind && !c.deleted).length}
            </span>
          </button>
        ))}
      </div>
      <div id="fc-tabpanel" role="tabpanel" aria-labelledby={`fc-tab-${tab}`}>
        <CodeList key={tab} kind={tab} />
      </div>
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </>
  );
}

function CodeList({ kind }: { kind: FailureCodeKind }) {
  const { t } = useLingui();
  const sync = useSync();
  const data = useFailureCodes();
  const nameOf = useCodeName();
  const labels = useCodeKindLabels();
  const pending = usePendingKeys();
  const codeId = useId();
  const nameId = useId();
  const editCodeId = useId();
  const editNameId = useId();
  const editDescId = useId();
  const rows = data.all.filter((c) => c.kind === kind && !c.deleted);
  const [draft, setDraft] = useState({ code: "", name: "" });
  const [addProblem, setAddProblem] = useState<Problem | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [edit, setEdit] = useState({ code: "", name: "", description: "" });
  const [editProblem, setEditProblem] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problemText: Record<Problem, string> = {
    code_empty: t`The code cannot be empty.`,
    code_long: t`At most ${FAILURE_CODE_MAX} characters.`,
    code_space: t`A code has no spaces.`,
    code_taken: t`There is already a code like this.`,
    name_empty: t`The name cannot be empty.`,
    name_long: t`At most ${FAILURE_CODE_NAME_MAX} characters.`,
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
    const problem = draftProblem(draft, kind, data.all, null);
    setAddProblem(problem);
    if (problem) return;
    const ok = await run(async () => {
      await sync.write({
        entity: "failure_code",
        kind: "create",
        payload: {
          kind,
          code: draft.code.trim().toUpperCase(),
          name: draft.name.trim().replace(/\s+/g, " "),
          active: true,
        },
      });
    });
    if (ok) setDraft({ code: "", name: "" });
  }

  async function save(row: FailureCodeRow): Promise<void> {
    const problem = draftProblem(edit, kind, data.all, row.id);
    setEditProblem(problem);
    if (problem) return;
    const patch: Payload = {};
    const code = edit.code.trim().toUpperCase();
    const name = edit.name.trim().replace(/\s+/g, " ");
    const description = edit.description.trim();
    if (code !== row.code) patch.code = code;
    // A starter code keeps its English name (and so its translation) until the name is changed.
    if (name !== nameOf(row)) patch.name = name;
    if (description !== (row.description ?? "")) patch.description = description || null;
    if (Object.keys(patch).length === 0) {
      setEditing(null);
      return;
    }
    const ok = await run(async () => {
      await sync.write({
        entity: "failure_code",
        entity_id: row.id,
        kind: "update",
        payload: patch,
      });
    });
    if (ok) setEditing(null);
  }

  async function setActive(row: FailureCodeRow, active: boolean): Promise<void> {
    await run(async () => {
      await sync.write({
        entity: "failure_code",
        entity_id: row.id,
        kind: "update",
        payload: { active },
      });
    });
  }

  return (
    <section className="wo__section categories" data-testid={`failure-codes-${kind}`}>
      <form
        className="categories__add"
        onSubmit={(e) => void add(e)}
        noValidate
        aria-label={t`New code`}
      >
        <Field
          label={t`Code`}
          htmlFor={codeId}
          error={addProblem?.startsWith("code") ? problemText[addProblem] : undefined}
          className="failure-codes__code"
        >
          <Input
            id={codeId}
            value={draft.code}
            maxLength={FAILURE_CODE_MAX}
            invalid={addProblem?.startsWith("code") === true}
            disabled={busy}
            placeholder={t`e.g. BRG`}
            onChange={(e) => {
              setDraft((d) => ({ ...d, code: e.target.value }));
              setAddProblem(null);
            }}
          />
        </Field>
        <Field
          label={t`Name`}
          htmlFor={nameId}
          error={addProblem?.startsWith("name") ? problemText[addProblem] : undefined}
          className="categories__name"
        >
          <Input
            id={nameId}
            value={draft.name}
            maxLength={FAILURE_CODE_NAME_MAX}
            invalid={addProblem?.startsWith("name") === true}
            disabled={busy}
            placeholder={t`e.g. Bearing seized`}
            onChange={(e) => {
              setDraft((d) => ({ ...d, name: e.target.value }));
              setAddProblem(null);
            }}
          />
        </Field>
        <Button type="submit" variant="primary" disabled={busy}>
          <Trans>Add</Trans>
        </Button>
      </form>
      <AdminTable
        caption={labels[kind]}
        empty={t`No codes of this kind yet.`}
        rows={rows}
        rowKey={(r) => r.id}
        columns={[
          {
            key: "code",
            header: t`Code`,
            mono: true,
            render: (r) =>
              editing === r.id ? (
                <span className="categories__rename">
                  <label className="ui-visually-hidden" htmlFor={editCodeId}>
                    {t`Code`}
                  </label>
                  <Input
                    id={editCodeId}
                    value={edit.code}
                    maxLength={FAILURE_CODE_MAX}
                    invalid={editProblem?.startsWith("code") === true}
                    disabled={busy}
                    onChange={(e) => {
                      setEdit((d) => ({ ...d, code: e.target.value }));
                      setEditProblem(null);
                    }}
                  />
                </span>
              ) : (
                r.code
              ),
          },
          {
            key: "name",
            header: t`Name`,
            render: (r) =>
              editing === r.id ? (
                <span className="categories__rename">
                  <label className="ui-visually-hidden" htmlFor={editNameId}>
                    {t`Name`}
                  </label>
                  <Input
                    id={editNameId}
                    value={edit.name}
                    maxLength={FAILURE_CODE_NAME_MAX}
                    invalid={editProblem?.startsWith("name") === true}
                    disabled={busy}
                    onChange={(e) => {
                      setEdit((d) => ({ ...d, name: e.target.value }));
                      setEditProblem(null);
                    }}
                  />
                  <label className="ui-visually-hidden" htmlFor={editDescId}>
                    {t`Description`}
                  </label>
                  <Input
                    id={editDescId}
                    value={edit.description}
                    maxLength={FAILURE_CODE_DESCRIPTION_MAX}
                    disabled={busy}
                    placeholder={t`Description (optional)`}
                    onChange={(e) => setEdit((d) => ({ ...d, description: e.target.value }))}
                  />
                  {editProblem ? (
                    <span className="ui-field__error" role="alert">
                      {problemText[editProblem]}
                    </span>
                  ) : null}
                </span>
              ) : (
                <span className="categories__label">
                  {nameOf(r)}
                  {r.active ? null : (
                    <StatusBadge tone="neutral" className="failure-codes__inactive">
                      {t`inactive`}
                    </StatusBadge>
                  )}
                  {pending.has(`failure_code/${r.id}`) ? <SyncStateBadge pending /> : null}
                  {r.description ? (
                    <span className="ui-muted failure-codes__desc"> · {r.description}</span>
                  ) : null}
                </span>
              ),
          },
          {
            key: "actions",
            header: t`Actions`,
            actions: true,
            render: (r) =>
              editing === r.id ? (
                <span className="settings__badges">
                  <Button size="sm" variant="primary" disabled={busy} onClick={() => void save(r)}>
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
                      setEdit({ code: r.code, name: nameOf(r), description: r.description ?? "" });
                      setEditProblem(null);
                    }}
                  >
                    <Trans>Edit</Trans>
                  </Button>
                  <Button size="sm" disabled={busy} onClick={() => void setActive(r, !r.active)}>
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
