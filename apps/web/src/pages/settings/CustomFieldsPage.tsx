// `/settings/custom-fields` (plan 4.2, 4.4; contracts §41), administrators: the org-wide custom
// fields, one list for assets and one for work orders — add (the key follows the label until it
// is typed, and is fixed once the field exists), edit the label, the options and the
// required-on-close flag, move up and down (position patches), delete (soft: the values stay in
// the export). Every change is one `custom_field_def` op through `useSync().write`; a
// required-on-close change also writes `org.settings.required_close_fields`, so the Organization
// page and the Done sheet see the same thing. Contracts §65.2: a third list, request fields, with
// "Show on the report page" (`on_report`) and "Required when reporting" (`required`).

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  CUSTOM_FIELD_KINDS,
  CUSTOM_FIELD_LABEL_MAX,
  CUSTOM_FIELD_OPTION_MAX,
  CUSTOM_FIELD_OPTIONS_MAX,
  type CustomFieldKind,
  customCloseRef,
  customFieldKey,
  isCustomFieldKey,
} from "@lkup/schema";
import type { EditableState, Payload } from "@lkup/sync";
import { Button, Dialog, Field, Input, PageHeader, Select, StatusBadge, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import {
  type CustomEntity,
  type CustomFieldDef,
  requiredCloseNames,
  toggleCloseName,
} from "../../lib/custom-fields.ts";
import { useCustomFieldDefs, useKindLabels } from "../../lib/custom-fields.tsx";
import { useSync } from "../../sync/context.tsx";
import { useLive, usePendingKeys, useReplica } from "../../sync/replica.ts";
import { AdminTable, RoleGate, SyncStateBadge } from "./shared.tsx";

export function CustomFieldsPage() {
  return (
    <RoleGate minimum="admin">
      <CustomFieldsScreen />
    </RoleGate>
  );
}

function CustomFieldsScreen() {
  const { t } = useLingui();
  return (
    <>
      <PageHeader
        title={t`Custom fields`}
        description={t`Your own fields on assets, work orders and requests, shared by every site.`}
      />
      <FieldList entity="asset" />
      <FieldList entity="work_order" />
      <FieldList entity="request" />
    </>
  );
}

type Problem =
  | "label_empty"
  | "label_too_long"
  | "key_invalid"
  | "key_taken"
  | "options_empty"
  | "options_too_many"
  | "options_too_long"
  | "options_duplicate";

function useProblemText(): (p: Problem) => string {
  const { t } = useLingui();
  return (p) => {
    switch (p) {
      case "label_empty":
        return t`Give the field a name.`;
      case "label_too_long":
        return t`At most ${CUSTOM_FIELD_LABEL_MAX} characters.`;
      case "key_invalid":
        return t`A key is lower-case letters, digits and underscores, at most 40.`;
      case "key_taken":
        return t`Another field of this list already has this key.`;
      case "options_empty":
        return t`A choice field needs at least one option, one per line.`;
      case "options_too_many":
        return t`At most ${CUSTOM_FIELD_OPTIONS_MAX} options.`;
      case "options_too_long":
        return t`An option is at most ${CUSTOM_FIELD_OPTION_MAX} characters.`;
      case "options_duplicate":
        return t`Each option once.`;
    }
  };
}

/** The options as typed, one per line, trimmed, blank lines dropped. */
export function parseOptions(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

function optionsProblem(options: string[]): Problem | null {
  if (options.length === 0) return "options_empty";
  if (options.length > CUSTOM_FIELD_OPTIONS_MAX) return "options_too_many";
  if (options.some((o) => o.length > CUSTOM_FIELD_OPTION_MAX)) return "options_too_long";
  if (new Set(options).size !== options.length) return "options_duplicate";
  return null;
}

function labelProblem(label: string): Problem | null {
  const trimmed = label.trim();
  if (trimmed === "") return "label_empty";
  if (trimmed.length > CUSTOM_FIELD_LABEL_MAX) return "label_too_long";
  return null;
}

/** Live records with a value of the definition: what the delete dialog counts. */
function useUsage(): Map<string, number> {
  const values = useReplica("custom_field_value");
  return useMemo(() => {
    const counts = new Map<string, number>();
    for (const v of values) {
      if (v.cls !== "editable" || v.fields.deleted_at != null) continue;
      const id = v.fields.def_id;
      if (typeof id === "string") counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }, [values]);
}

function rawSettings(org: EditableState | undefined): Record<string, unknown> {
  const raw = org?.fields.settings;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

function FieldList({ entity }: { entity: CustomEntity }) {
  const { t } = useLingui();
  const sync = useSync();
  const data = useCustomFieldDefs();
  const kinds = useKindLabels();
  const usage = useUsage();
  const pending = usePendingKeys();
  const org = useLive("org")[0];
  const rows = data.live(entity);
  const [editing, setEditing] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<CustomFieldDef | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title =
    entity === "asset"
      ? t`Asset fields`
      : entity === "request"
        ? t`Request fields`
        : t`Work-order fields`;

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

  /** `org.settings.required_close_fields` gains or loses `cf:<id>` (kept in step, contracts §41). */
  async function writeRequired(defId: string, on: boolean): Promise<void> {
    if (!org) return;
    const names = requiredCloseNames(org.fields.settings);
    const name = customCloseRef(defId);
    if (names.includes(name) === on) return;
    const settings = rawSettings(org);
    const next = toggleCloseName(names, name, on);
    if (next.length > 0) settings.required_close_fields = next;
    else delete settings.required_close_fields;
    await sync.write({
      entity: "org",
      entity_id: org.entity_id,
      kind: "update",
      payload: { settings: Object.keys(settings).length > 0 ? settings : null },
    });
  }

  /** Swaps the row with its neighbour, then renumbers the list: one patch per row that moved. */
  async function move(row: CustomFieldDef, direction: -1 | 1): Promise<void> {
    const index = rows.indexOf(row);
    const other = rows[index + direction];
    if (!other) return;
    const order = [...rows];
    order[index] = other;
    order[index + direction] = row;
    await run(async () => {
      for (const [position, def] of order.entries()) {
        if (def.position === position) continue;
        await sync.write({
          entity: "custom_field_def",
          entity_id: def.id,
          kind: "update",
          payload: { position },
        });
      }
    });
  }

  async function remove(row: CustomFieldDef): Promise<void> {
    const ok = await run(async () => {
      await sync.write({
        entity: "custom_field_def",
        entity_id: row.id,
        kind: "delete",
        payload: {},
      });
      if (row.entity === "work_order") await writeRequired(row.id, false);
    });
    if (ok) setDeleting(null);
  }

  const deletingLabel = deleting?.label ?? "";
  const deletingUse = deleting ? (usage.get(deleting.id) ?? 0) : 0;
  return (
    <section
      className="wo__section custom-fields-list"
      aria-labelledby={`custom-fields-${entity}`}
      data-testid={`custom-fields-${entity}`}
    >
      <h2 id={`custom-fields-${entity}`} className="wo__section-title">
        {title}
      </h2>
      <DefForm
        entity={entity}
        all={data.all}
        nextPosition={rows.reduce((max, r) => Math.max(max, r.position), -1) + 1}
        busy={busy}
        onWrite={async (payload, required) => {
          const ok = await run(async () => {
            const op = await sync.write({ entity: "custom_field_def", kind: "create", payload });
            if (required) await writeRequired(op.entity_id, true);
          });
          return ok;
        }}
      />
      <AdminTable
        caption={title}
        empty={t`No custom fields yet.`}
        rows={rows}
        rowKey={(r) => r.id}
        columns={[
          {
            key: "label",
            header: t`Field`,
            render: (r) => (
              <span className="custom-fields-list__label">
                <span data-testid="def-label">{r.label}</span>
                {pending.has(`custom_field_def/${r.id}`) ? <SyncStateBadge pending /> : null}
              </span>
            ),
          },
          { key: "key", header: t`Key`, mono: true, phone: "meta", render: (r) => r.key },
          {
            key: "kind",
            header: t`Kind`,
            render: (r) => (
              <span className="settings__badges">
                {kinds[r.kind as CustomFieldKind] ?? r.kind}
                {r.kind === "select" ? (
                  <span className="ui-muted custom-fields-list__options">
                    {r.options.join(" · ")}
                  </span>
                ) : null}
                {r.required_on_close ? (
                  <StatusBadge tone="warn" data-testid="def-required">
                    {t`Required to finish`}
                  </StatusBadge>
                ) : null}
                {r.on_report ? (
                  <StatusBadge tone="neutral" data-testid="def-on-report">
                    {t`On the report page`}
                  </StatusBadge>
                ) : null}
                {r.required ? (
                  <StatusBadge tone="warn" data-testid="def-required-report">
                    {t`Required when reporting`}
                  </StatusBadge>
                ) : null}
              </span>
            ),
          },
          {
            key: "actions",
            header: t`Actions`,
            actions: true,
            render: (r) => (
              <span className="settings__badges">
                <Button
                  size="sm"
                  disabled={busy || rows.indexOf(r) === 0}
                  aria-label={t`Move ${r.label} up`}
                  onClick={() => void move(r, -1)}
                >
                  ↑
                </Button>
                <Button
                  size="sm"
                  disabled={busy || rows.indexOf(r) === rows.length - 1}
                  aria-label={t`Move ${r.label} down`}
                  onClick={() => void move(r, 1)}
                >
                  ↓
                </Button>
                <Button size="sm" disabled={busy} onClick={() => setEditing(r.id)}>
                  <Trans>Edit</Trans>
                </Button>
                <Button size="sm" variant="danger" disabled={busy} onClick={() => setDeleting(r)}>
                  <Trans>Delete</Trans>
                </Button>
              </span>
            ),
          },
        ]}
      />
      {editing ? (
        <EditForm
          def={rows.find((r) => r.id === editing) ?? data.byId.get(editing)}
          busy={busy}
          onDone={() => setEditing(null)}
          onWrite={async (id, patch, required) => {
            const ok = await run(async () => {
              if (Object.keys(patch).length > 0) {
                await sync.write({
                  entity: "custom_field_def",
                  entity_id: id,
                  kind: "update",
                  payload: patch,
                });
              }
              if (required !== undefined) await writeRequired(id, required);
            });
            if (ok) setEditing(null);
          }}
        />
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
      {deleting ? (
        <Dialog
          title={t`Delete “${deletingLabel}”?`}
          onClose={() => setDeleting(null)}
          closeLabel={t`Cancel`}
          busy={busy}
          data-testid="custom-field-delete"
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
            <Plural
              value={deletingUse}
              _0="No record has a value in it."
              one="# record has a value in it."
              other="# records have a value in it."
            />{" "}
            <Trans>The field leaves the pages and the forms; the values stay in the export.</Trans>
          </p>
        </Dialog>
      ) : null}
    </section>
  );
}

/** Adding a field: the label, its key (typed over if wanted), the kind, options, required on close. */
function DefForm({
  entity,
  all,
  nextPosition,
  busy,
  onWrite,
}: {
  entity: CustomEntity;
  all: readonly CustomFieldDef[];
  nextPosition: number;
  busy: boolean;
  onWrite: (payload: Payload, required: boolean) => Promise<boolean>;
}) {
  const { t } = useLingui();
  const kinds = useKindLabels();
  const problemText = useProblemText();
  const ids = {
    label: useId(),
    key: useId(),
    kind: useId(),
    options: useId(),
    required: useId(),
    onReport: useId(),
    requiredReport: useId(),
  };
  const [label, setLabel] = useState("");
  const [key, setKey] = useState("");
  const [keyTyped, setKeyTyped] = useState(false);
  const [kind, setKind] = useState<CustomFieldKind>("text");
  const [options, setOptions] = useState("");
  const [required, setRequired] = useState(false);
  const [onReport, setOnReport] = useState(false);
  const [requiredReport, setRequiredReport] = useState(false);
  const [problems, setProblems] = useState<Partial<Record<"label" | "key" | "options", Problem>>>(
    {},
  );
  const shownKey = keyTyped ? key : customFieldKey(label);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const found: typeof problems = {};
    const lp = labelProblem(label);
    if (lp) found.label = lp;
    if (!isCustomFieldKey(shownKey)) found.key = "key_invalid";
    else if (all.some((d) => d.entity === entity && !d.deleted && d.key === shownKey))
      found.key = "key_taken";
    const parsedOptions = kind === "select" ? parseOptions(options) : null;
    const op = parsedOptions ? optionsProblem(parsedOptions) : null;
    if (op) found.options = op;
    setProblems(found);
    if (Object.keys(found).length > 0) return;
    const payload: Payload = {
      entity,
      key: shownKey,
      label: label.trim().replace(/\s+/g, " "),
      kind,
      position: nextPosition,
    };
    if (parsedOptions) payload.options = parsedOptions;
    const wantRequired = entity === "work_order" && required;
    if (wantRequired) payload.required_on_close = true;
    if (entity === "request" && onReport) payload.on_report = true;
    if (entity === "request" && requiredReport) payload.required = true;
    const ok = await onWrite(payload, wantRequired);
    if (ok) {
      setLabel("");
      setKey("");
      setKeyTyped(false);
      setKind("text");
      setOptions("");
      setRequired(false);
      setOnReport(false);
      setRequiredReport(false);
    }
  }

  return (
    <form
      className="settings__form custom-fields-list__add"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={
        entity === "asset"
          ? t`New asset field`
          : entity === "request"
            ? t`New request field`
            : t`New work-order field`
      }
    >
      <Field
        label={t`Label`}
        htmlFor={ids.label}
        error={problems.label ? problemText(problems.label) : undefined}
      >
        <Input
          id={ids.label}
          value={label}
          maxLength={CUSTOM_FIELD_LABEL_MAX}
          invalid={problems.label !== undefined}
          disabled={busy}
          placeholder={
            entity === "asset"
              ? t`e.g. Voltage`
              : entity === "request"
                ? t`e.g. Line speed`
                : t`e.g. Safety permit`
          }
          onChange={(e) => {
            setLabel(e.target.value);
            setProblems((p) => ({ ...p, label: undefined, key: undefined }));
          }}
        />
      </Field>
      <Field
        label={t`Key`}
        htmlFor={ids.key}
        hint={t`Made from the label; the column name in exports. Fixed once the field exists.`}
        error={problems.key ? problemText(problems.key) : undefined}
      >
        <Input
          id={ids.key}
          className="ui-mono"
          value={shownKey}
          maxLength={40}
          invalid={problems.key !== undefined}
          disabled={busy}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => {
            setKey(e.target.value);
            setKeyTyped(true);
            setProblems((p) => ({ ...p, key: undefined }));
          }}
        />
      </Field>
      <Field label={t`Kind`} htmlFor={ids.kind}>
        <Select
          id={ids.kind}
          value={kind}
          disabled={busy}
          onChange={(e) => setKind(e.target.value as CustomFieldKind)}
        >
          {CUSTOM_FIELD_KINDS.map((k) => (
            <option key={k} value={k}>
              {kinds[k]}
            </option>
          ))}
        </Select>
      </Field>
      {kind === "select" ? (
        <Field
          label={t`Options`}
          htmlFor={ids.options}
          hint={t`One per line, in the order they are offered.`}
          error={problems.options ? problemText(problems.options) : undefined}
        >
          <Textarea
            id={ids.options}
            rows={4}
            value={options}
            invalid={problems.options !== undefined}
            disabled={busy}
            onChange={(e) => {
              setOptions(e.target.value);
              setProblems((p) => ({ ...p, options: undefined }));
            }}
          />
        </Field>
      ) : null}
      {entity === "work_order" ? (
        <label className="settings__check" htmlFor={ids.required}>
          <input
            id={ids.required}
            type="checkbox"
            checked={required}
            disabled={busy}
            onChange={(e) => setRequired(e.target.checked)}
          />
          <Trans>Required to finish a work order</Trans>
        </label>
      ) : null}
      {entity === "request" ? (
        <RequestFlags
          ids={{ onReport: ids.onReport, required: ids.requiredReport }}
          onReport={onReport}
          required={requiredReport}
          busy={busy}
          onChange={(next) => {
            setOnReport(next.onReport);
            setRequiredReport(next.required);
          }}
        />
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy}>
          <Trans>Add field</Trans>
        </Button>
      </div>
    </form>
  );
}

/** Editing a field: the label, the options, the flag; the key and the kind stay. */
function EditForm({
  def,
  busy,
  onDone,
  onWrite,
}: {
  def: CustomFieldDef | undefined;
  busy: boolean;
  onDone: () => void;
  onWrite: (id: string, patch: Payload, required: boolean | undefined) => Promise<void>;
}) {
  const { t } = useLingui();
  const kinds = useKindLabels();
  const problemText = useProblemText();
  const ids = {
    label: useId(),
    options: useId(),
    required: useId(),
    onReport: useId(),
    requiredReport: useId(),
  };
  const [label, setLabel] = useState(def?.label ?? "");
  const [options, setOptions] = useState(def?.options.join("\n") ?? "");
  const [required, setRequired] = useState(def?.required_on_close ?? false);
  const [onReport, setOnReport] = useState(def?.on_report ?? false);
  const [requiredReport, setRequiredReport] = useState(def?.required ?? false);
  const [problems, setProblems] = useState<Partial<Record<"label" | "options", Problem>>>({});
  if (!def) return null;

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!def) return;
    const found: typeof problems = {};
    const lp = labelProblem(label);
    if (lp) found.label = lp;
    const parsedOptions = def.kind === "select" ? parseOptions(options) : null;
    const op = parsedOptions ? optionsProblem(parsedOptions) : null;
    if (op) found.options = op;
    setProblems(found);
    if (Object.keys(found).length > 0) return;
    const patch: Payload = {};
    const nextLabel = label.trim().replace(/\s+/g, " ");
    if (nextLabel !== def.label) patch.label = nextLabel;
    if (parsedOptions && parsedOptions.join("\n") !== def.options.join("\n"))
      patch.options = parsedOptions;
    const requiredChanged = def.entity === "work_order" && required !== def.required_on_close;
    if (requiredChanged) patch.required_on_close = required;
    if (def.entity === "request" && onReport !== def.on_report) patch.on_report = onReport;
    if (def.entity === "request" && requiredReport !== def.required)
      patch.required = requiredReport;
    if (Object.keys(patch).length === 0) {
      onDone();
      return;
    }
    await onWrite(def.id, patch, requiredChanged ? required : undefined);
  }

  const kindLabel = kinds[def.kind as CustomFieldKind] ?? def.kind;
  return (
    <form
      className="settings__form settings__panel custom-fields-list__edit"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={t`Edit field`}
      data-testid="custom-field-edit"
    >
      <h3 className="settings__subtitle">
        <Trans>Edit field</Trans> <span className="ui-mono ui-muted">{def.key}</span>{" "}
        <span className="ui-muted">· {kindLabel}</span>
      </h3>
      <Field
        label={t`Label`}
        htmlFor={ids.label}
        error={problems.label ? problemText(problems.label) : undefined}
      >
        <Input
          id={ids.label}
          value={label}
          maxLength={CUSTOM_FIELD_LABEL_MAX}
          invalid={problems.label !== undefined}
          disabled={busy}
          autoFocus
          onChange={(e) => {
            setLabel(e.target.value);
            setProblems((p) => ({ ...p, label: undefined }));
          }}
        />
      </Field>
      {def.kind === "select" ? (
        <Field
          label={t`Options`}
          htmlFor={ids.options}
          hint={t`One per line, in the order they are offered.`}
          error={problems.options ? problemText(problems.options) : undefined}
        >
          <Textarea
            id={ids.options}
            rows={4}
            value={options}
            invalid={problems.options !== undefined}
            disabled={busy}
            onChange={(e) => {
              setOptions(e.target.value);
              setProblems((p) => ({ ...p, options: undefined }));
            }}
          />
        </Field>
      ) : null}
      {def.entity === "work_order" ? (
        <label className="settings__check" htmlFor={ids.required}>
          <input
            id={ids.required}
            type="checkbox"
            checked={required}
            disabled={busy}
            onChange={(e) => setRequired(e.target.checked)}
          />
          <Trans>Required to finish a work order</Trans>
        </label>
      ) : null}
      {def.entity === "request" ? (
        <RequestFlags
          ids={{ onReport: ids.onReport, required: ids.requiredReport }}
          onReport={onReport}
          required={requiredReport}
          busy={busy}
          onChange={(next) => {
            setOnReport(next.onReport);
            setRequiredReport(next.required);
          }}
        />
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy}>
          <Trans>Save</Trans>
        </Button>
        <Button onClick={onDone} disabled={busy}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </form>
  );
}

/** The two flags of a request field (contracts §65.2). */
function RequestFlags({
  ids,
  onReport,
  required,
  busy,
  onChange,
}: {
  ids: { onReport: string; required: string };
  onReport: boolean;
  required: boolean;
  busy: boolean;
  onChange: (next: { onReport: boolean; required: boolean }) => void;
}) {
  return (
    <>
      <label className="settings__check" htmlFor={ids.onReport}>
        <input
          id={ids.onReport}
          type="checkbox"
          checked={onReport}
          disabled={busy}
          onChange={(e) => onChange({ onReport: e.target.checked, required })}
        />
        <Trans>Show on the report page (no sign-in)</Trans>
      </label>
      <label className="settings__check" htmlFor={ids.required}>
        <input
          id={ids.required}
          type="checkbox"
          checked={required}
          disabled={busy}
          onChange={(e) => onChange({ onReport, required: e.target.checked })}
        />
        <Trans>Required when reporting</Trans>
      </label>
    </>
  );
}
