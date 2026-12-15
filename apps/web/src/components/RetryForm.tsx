// Retry with fields on `/sync` → Needs attention (plan 5.10; contracts §20): a form over the
// refused op's payload, one input per field chosen from the entity's payload schema
// (`lib/payload-form.ts`), the value the replica holds now beside each field ("Now: …"), the
// field the reason names highlighted and the reason spelled out in words. The fixed payload is
// validated with the same schema (and, for a work order's status, the same status machine)
// before `retry(opId, payload)`. "Edit as JSON" switches to the phase-1 editor.

import { Trans, useLingui } from "@lingui/react/macro";
import { transitionError, WO_TRANSITIONS, type WoStatus } from "@lkup/schema";
import type { AttentionItem, EntityState, Payload, ReadableStore } from "@lkup/sync";
import { Button, cx, Field, Input, Select, StatusBadge, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { recordLabel, useReasonText } from "../lib/attention-words.tsx";
import { useEnumLabels, useFieldLabels } from "../lib/field-labels.tsx";
import {
  buildPayload,
  type FieldSpec,
  fieldSpecs,
  type InputProblem,
  type InputValue,
  parseReason,
  reasonFields,
  type SchemaIssue,
  shownFields,
  toInput,
  validateRetry,
} from "../lib/payload-form.ts";
import { isWoStatus } from "../lib/work-orders.tsx";
import { formatDateTime } from "../pages/settings/shared.tsx";
import { useSync } from "../sync/context.tsx";
import { useStore } from "../sync/replica.ts";

export function hasRetryForm(item: AttentionItem): boolean {
  const specs = fieldSpecs(item.op.entity, item.op.kind);
  // A refused delete has no fields to edit, but its reason in words and "Send again" (once the
  // children are gone) are what the person needs (contracts §46).
  return specs !== null && (specs.length > 0 || item.op.kind === "delete");
}

function liveRecords(store: ReadableStore | null, entity: string): EntityState[] {
  if (!store) return [];
  return [...store.scan(entity)].filter((s) => s.cls === "editable" && !s.fields.deleted_at);
}

/** Wording of a problem with one field. */
function useProblemText(): (problem: InputProblem | SchemaIssue) => string {
  const { t } = useLingui();
  return (problem) => {
    if (typeof problem === "string") {
      switch (problem) {
        case "number":
          return t`Enter a number.`;
        case "integer":
          return t`Enter a whole number.`;
        case "decimals":
          return t`Up to 4 decimal places.`;
        case "datetime":
          return t`Enter a date and a time.`;
        default:
          return t`Enter a JSON object.`;
      }
    }
    if (problem.field === "hold_reason") return t`A hold needs a reason.`;
    switch (problem.code) {
      case "invalid_type":
        return t`This value is missing or of the wrong kind.`;
      case "too_small":
        return t`This value is too short or too small.`;
      case "too_big":
        return t`This value is too long or too large.`;
      case "invalid_value":
        return t`Choose one of the listed values.`;
      case "invalid_format":
        return t`This value is not in the expected format.`;
      case "unrecognized_keys":
        return t`This field is not part of the record.`;
      default:
        return problem.message;
    }
  };
}

export function RetryForm({
  item,
  onSend,
  onCancel,
  onJson,
}: {
  item: AttentionItem;
  onSend: (payload: Payload) => Promise<void>;
  onCancel: () => void;
  onJson: () => void;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const { op } = item;
  const fieldLabel = useFieldLabels();
  const enumLabel = useEnumLabels();
  const reasonText = useReasonText(op.entity);
  const problemText = useProblemText();
  const idPrefix = useId();
  const addId = useId();
  const reasonId = useId();
  const confirmed = useStore({ confirmed: true });
  const view = useStore();
  const specs = useMemo(() => fieldSpecs(op.entity, op.kind) ?? [], [op.entity, op.kind]);
  const info = useMemo(() => parseReason(item.reason), [item.reason]);
  const flagged = useMemo(() => new Set(reasonFields(info)), [info]);
  const current = confirmed?.get(op.entity, op.entity_id);
  const nowFields = current && current.cls === "editable" ? current.fields : null;

  /** What the replica holds now for a field, its schema default when the column is missing. */
  const nowValue = (spec: FieldSpec): unknown => nowFields?.[spec.name] ?? spec.defaultValue;
  const initialValue = (spec: FieldSpec): InputValue =>
    toInput(spec, Object.hasOwn(op.payload, spec.name) ? op.payload[spec.name] : nowValue(spec));

  const [shown, setShown] = useState<string[]>(() => {
    const names = shownFields(specs, op.payload);
    for (const name of flagged) {
      if (!names.includes(name) && specs.some((s) => s.name === name)) names.push(name);
    }
    return names;
  });
  const [inputs, setInputs] = useState<Record<string, InputValue>>(() => {
    const out: Record<string, InputValue> = {};
    for (const spec of specs) out[spec.name] = initialValue(spec);
    return out;
  });
  /** Fields whose value the form sends from its input (edited, or added after the refusal). */
  const [touched, setTouched] = useState<Set<string>>(
    () => new Set([...flagged].filter((f) => !Object.hasOwn(op.payload, f))),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const addable = specs.filter((s) => !shown.includes(s.name));

  function setInput(name: string, value: InputValue): void {
    setInputs((v) => ({ ...v, [name]: value }));
    setTouched((s) => new Set(s).add(name));
    setErrors(({ [name]: _gone, ...rest }) => rest);
    setFailure(null);
  }

  function addField(name: string): void {
    const spec = specs.find((s) => s.name === name);
    if (!spec || shown.includes(name)) return;
    setShown((list) => [...list, name]);
    setInputs((v) => ({ ...v, [name]: toInput(spec, nowValue(spec)) }));
    setTouched((s) => new Set(s).add(name));
  }

  function removeField(name: string): void {
    setShown((list) => list.filter((n) => n !== name));
    setErrors(({ [name]: _gone, ...rest }) => rest);
  }

  /** How a value reads beside its field ("Now: …"); a missing column reads as its default. */
  function display(spec: FieldSpec, raw: unknown): string {
    const value = raw === undefined ? spec.defaultValue : raw;
    if (value === null || value === undefined || value === "") return t`empty`;
    switch (spec.input.kind) {
      case "enum":
        return enumLabel(op.entity, spec.name, String(value));
      case "ref": {
        const id = String(value);
        return recordLabel(spec.input.target, view?.get(spec.input.target, id)) ?? id;
      }
      case "datetime":
        return typeof value === "number" ? formatDateTime(value, i18n.locale) : String(value);
      case "boolean":
        return value === true ? t`Yes` : t`No`;
      case "json": {
        const text = JSON.stringify(value);
        return text.length > 80 ? `${text.slice(0, 79)}…` : text;
      }
      default: {
        const text = String(value);
        return text.length > 80 ? `${text.slice(0, 79)}…` : text;
      }
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (op.kind === "update" && shown.length === 0) {
      setFailure(t`Keep at least one field to send, or discard the change.`);
      return;
    }
    const { payload, problems } = buildPayload(specs, op.payload, shown, inputs, touched);
    const found: Record<string, string> = {};
    for (const [name, problem] of Object.entries(problems)) found[name] = problemText(problem);
    let general: string | null = null;
    if (Object.keys(found).length === 0) {
      const issues = validateRetry(
        op.entity,
        op.kind,
        op.entity_id,
        payload,
        sync.personId,
        Date.now(),
      );
      const added: string[] = [];
      for (const issue of issues) {
        if (issue.field && specs.some((s) => s.name === issue.field)) {
          if (!shown.includes(issue.field) && !added.includes(issue.field)) added.push(issue.field);
          found[issue.field] ??= problemText(issue);
        } else {
          general ??= problemText(issue);
        }
      }
      for (const name of added) addField(name);
      // The status machine, where the replica knows the status now (the server checks the same).
      const to = payload.status;
      const from = nowFields?.status;
      if (
        op.entity === "work_order" &&
        op.kind === "update" &&
        isWoStatus(to) &&
        isWoStatus(from) &&
        !found.status &&
        transitionError(from, to, { hold_reason: "set" }) !== null
      ) {
        const fromLabel = enumLabel(op.entity, "status", from);
        const next = WO_TRANSITIONS[from as WoStatus]
          .map((s) => enumLabel(op.entity, "status", s))
          .join(", ");
        found.status = t`From ${fromLabel} the status can move to: ${next}.`;
      }
    }
    setErrors(found);
    setFailure(general);
    if (Object.keys(found).length > 0 || general) return;
    setBusy(true);
    try {
      await onSend(payload);
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const record = view?.get(op.entity, op.entity_id);
  const recordName = recordLabel(op.entity, record);

  return (
    <section
      className="attention__panel retry-form"
      aria-label={t`Retry change`}
      data-testid="retry-form"
    >
      <p className="retry-form__reason" id={reasonId} data-testid="retry-reason">
        <StatusBadge tone="stop">{t`Refused`}</StatusBadge> {reasonText(info)}
      </p>
      <p className="retry-form__raw ui-muted">
        <Trans>Server reason:</Trans> <span className="ui-mono">{item.reason}</span>
      </p>
      <p className="retry-form__record ui-muted">
        <span className="ui-mono">
          {op.entity} · {op.entity_id.slice(-6)} · {op.kind}
        </span>
        {recordName ? ` — ${recordName}` : null}
      </p>
      <form className="retry-form__fields" onSubmit={(e) => void submit(e)} noValidate>
        {shown.map((name) => {
          const spec = specs.find((s) => s.name === name);
          if (!spec) return null;
          const id = `${idPrefix}-${name}`;
          const isFlagged = flagged.has(name);
          const now = nowFields !== null ? display(spec, nowFields[name]) : null;
          const nowLine =
            now !== null ? (
              <span data-testid={`retry-now-${name}`}>
                <Trans>Now: {now}</Trans>
              </span>
            ) : undefined;
          return (
            <div
              key={name}
              className={cx("retry-form__field", isFlagged && "retry-form__field--flagged")}
              data-field={name}
              data-flagged={isFlagged ? "true" : undefined}
            >
              {isFlagged ? (
                <span className="retry-form__flag">
                  <Trans>The server refused this field</Trans>
                </span>
              ) : null}
              <Field label={fieldLabel(name)} htmlFor={id} hint={nowLine} error={errors[name]}>
                <FieldControl
                  id={id}
                  spec={spec}
                  entity={op.entity}
                  value={inputs[name] ?? ""}
                  invalid={errors[name] !== undefined}
                  describedBy={isFlagged ? reasonId : undefined}
                  disabled={busy}
                  store={view}
                  onChange={(v) => setInput(name, v)}
                />
              </Field>
              {op.kind === "update" ? (
                <Button
                  size="sm"
                  className="retry-form__remove"
                  disabled={busy}
                  onClick={() => removeField(name)}
                >
                  <Trans>Leave out</Trans>
                </Button>
              ) : null}
            </div>
          );
        })}
        {addable.length > 0 ? (
          <div className="retry-form__add">
            <label className="ui-field__label" htmlFor={addId}>
              {t`Add a field`}
            </label>
            <Select
              id={addId}
              value=""
              disabled={busy}
              onChange={(e) => {
                if (e.target.value) addField(e.target.value);
              }}
            >
              <option value="">{t`Choose a field…`}</option>
              {addable.map((s) => (
                <option key={s.name} value={s.name}>
                  {fieldLabel(s.name)}
                </option>
              ))}
            </Select>
          </div>
        ) : null}
        {failure ? (
          <div className="ui-field__error" role="alert">
            {failure}
          </div>
        ) : null}
        <div className="attention__panel-actions">
          <Button type="submit" variant="primary" disabled={busy}>
            <Trans>Send again</Trans>
          </Button>
          <Button onClick={onJson} disabled={busy}>
            <Trans>Edit as JSON</Trans>
          </Button>
          <Button onClick={onCancel} disabled={busy}>
            <Trans>Cancel</Trans>
          </Button>
        </div>
      </form>
    </section>
  );
}

function FieldControl({
  id,
  spec,
  entity,
  value,
  invalid,
  describedBy,
  disabled,
  store,
  onChange,
}: {
  id: string;
  spec: FieldSpec;
  entity: string;
  value: InputValue;
  invalid: boolean;
  describedBy?: string;
  disabled: boolean;
  store: ReadableStore | null;
  onChange: (value: InputValue) => void;
}) {
  const { t } = useLingui();
  const enumLabel = useEnumLabels();
  const text = typeof value === "string" ? value : "";
  const common = { id, disabled, invalid, "aria-describedby": describedBy };
  const blank = spec.nullable || spec.optional;
  switch (spec.input.kind) {
    case "enum":
      return (
        <Select {...common} value={text} onChange={(e) => onChange(e.target.value)}>
          {blank || text === "" ? <option value="">{t`— none —`}</option> : null}
          {spec.input.options.map((o) => (
            <option key={o} value={o}>
              {enumLabel(entity, spec.name, o)}
            </option>
          ))}
        </Select>
      );
    case "ref": {
      const target = spec.input.target;
      const options = liveRecords(store, target)
        .map((s) => ({ id: s.entity_id, label: recordLabel(target, s) ?? s.entity_id }))
        .sort((a, b) => a.label.localeCompare(b.label));
      const missing = text !== "" && !options.some((o) => o.id === text);
      return (
        <Select {...common} value={text} onChange={(e) => onChange(e.target.value)}>
          {blank || text === "" ? <option value="">{t`— none —`}</option> : null}
          {missing ? <option value={text}>{t`${text} (not on this device)`}</option> : null}
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </Select>
      );
    }
    case "boolean":
      return (
        <input
          id={id}
          type="checkbox"
          className="retry-form__check"
          checked={value === true}
          disabled={disabled}
          aria-describedby={describedBy}
          onChange={(e) => onChange(e.target.checked)}
        />
      );
    case "number":
      return (
        <Input
          {...common}
          type="number"
          inputMode="decimal"
          step={spec.input.integer ? 1 : "any"}
          value={text}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    case "datetime":
      return (
        <Input
          {...common}
          type="datetime-local"
          value={text}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    case "text":
      return (
        <Input
          {...common}
          value={text}
          maxLength={spec.input.maxLength ?? undefined}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    case "textarea":
      return (
        <Textarea
          {...common}
          rows={3}
          value={text}
          maxLength={spec.input.maxLength ?? undefined}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    default:
      return (
        <Textarea
          {...common}
          className="ui-mono"
          rows={4}
          spellCheck={false}
          value={text}
          onChange={(e) => onChange(e.target.value)}
        />
      );
  }
}
