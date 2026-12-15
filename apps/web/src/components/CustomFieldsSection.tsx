// The Details section of an asset or work order page (contracts §41): the live custom field
// definitions of the entity with the record's values; whoever may update the record edits a
// field inline — a small form per field, one `custom_field_value` op (a create for the first
// value, a patch of `value` afterwards) through `useSync().write`. Nothing shows while the
// organization has no fields for the entity.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { type FormEvent, useEffect, useId, useState } from "react";
import {
  type CustomEntity,
  type CustomFieldDef,
  type CustomValueRow,
  draftOf,
  valueFromDraft,
  valueWrite,
} from "../lib/custom-fields.ts";
import {
  useCustomFieldDefs,
  useCustomValues,
  useCustomValueText,
  useDraftProblemText,
} from "../lib/custom-fields.tsx";
import { useSync } from "../sync/context.tsx";
import { CustomFieldInput } from "./CustomFieldInput.tsx";

export function CustomFieldsSection({
  entity,
  entityId,
  siteId,
  mayEdit,
  title,
}: {
  entity: CustomEntity;
  entityId: string;
  siteId: string;
  mayEdit: boolean;
  /** The heading; "Details" by default (a request's page has its own Details). */
  title?: string;
}) {
  const defs = useCustomFieldDefs().live(entity);
  const values = useCustomValues(entity, entityId);
  const [error, setError] = useState<string | null>(null);
  if (defs.length === 0) return null;
  return (
    <section
      className="wo__section custom-fields"
      aria-labelledby="custom-fields-title"
      data-testid="custom-fields"
    >
      <h2 id="custom-fields-title" className="wo__section-title">
        {title ?? <Trans>Details</Trans>}
      </h2>
      <dl className="wo__facts custom-fields__facts">
        {defs.map((def) => (
          <CustomFieldRow
            key={def.id}
            def={def}
            current={values.get(def.id)}
            record={{ entity, id: entityId, site_id: siteId }}
            mayEdit={mayEdit}
            onError={setError}
          />
        ))}
      </dl>
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </section>
  );
}

function CustomFieldRow({
  def,
  current,
  record,
  mayEdit,
  onError,
}: {
  def: CustomFieldDef;
  current: CustomValueRow | undefined;
  record: { entity: CustomEntity; id: string; site_id: string };
  mayEdit: boolean;
  onError: (message: string | null) => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const inputId = useId();
  const valueText = useCustomValueText();
  const problemText = useDraftProblemText();
  const stored = draftOf(def, current?.value);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(stored);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // A value that arrives from elsewhere shows unless this person is editing it.
  useEffect(() => {
    if (!editing) setDraft(stored);
  }, [stored, editing]);

  function open(): void {
    setDraft(stored);
    setProblem(null);
    setEditing(true);
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const parsed = valueFromDraft(def, draft);
    if (!parsed.ok) {
      setProblem(problemText(parsed.problem));
      return;
    }
    const write = valueWrite(record, def, current, parsed.value);
    if (!write) {
      setEditing(false);
      return;
    }
    setBusy(true);
    onError(null);
    try {
      await sync.write(write);
      setEditing(false);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const label = def.label;
  return (
    <>
      <dt>{editing ? <label htmlFor={inputId}>{label}</label> : label}</dt>
      <dd data-testid="custom-field" data-key={def.key} data-editing={editing || undefined}>
        {editing ? (
          <form
            className="custom-fields__edit"
            onSubmit={(e) => void save(e)}
            noValidate
            aria-label={t`Edit ${label}`}
          >
            <CustomFieldInput
              id={inputId}
              def={def}
              draft={draft}
              disabled={busy}
              invalid={problem !== null}
              onChange={(next) => {
                setDraft(next);
                setProblem(null);
              }}
            />
            <Button type="submit" size="sm" variant="primary" disabled={busy}>
              <Trans>Save</Trans>
            </Button>
            <Button size="sm" disabled={busy} onClick={() => setEditing(false)}>
              <Trans>Cancel</Trans>
            </Button>
            {problem ? (
              <span className="ui-field__error" role="alert">
                {problem}
              </span>
            ) : null}
          </form>
        ) : (
          <span className="custom-fields__value">
            <span
              className={current?.value == null || current.value === "" ? "ui-muted" : undefined}
              data-testid="custom-field-value"
            >
              {valueText(def, current?.value)}
            </span>
            {mayEdit ? (
              <Button size="sm" onClick={open} aria-label={t`Edit ${label}`}>
                <Trans>Edit</Trans>
              </Button>
            ) : null}
          </span>
        )}
      </dd>
    </>
  );
}
