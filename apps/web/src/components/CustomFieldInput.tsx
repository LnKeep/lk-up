// One input for a custom field (contracts §41), by the definition's kind: a text box, a number, a
// date, a checkbox, a select of the options (a stored value no longer among them is kept as an
// option until changed). The forms, the Details section and the Done sheet share it; the value it
// holds is a draft string (`lib/custom-fields.ts`), converted on save.

import { useLingui } from "@lingui/react/macro";
import { Input, Select } from "@lkup/ui";
import type { CustomFieldDef } from "../lib/custom-fields.ts";

export function CustomFieldInput({
  id,
  def,
  draft,
  onChange,
  disabled,
  invalid,
  required,
}: {
  id: string;
  def: CustomFieldDef;
  draft: string;
  onChange: (draft: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  /** A required boolean must be checked (contracts §41). */
  required?: boolean;
}) {
  const { t } = useLingui();
  switch (def.kind) {
    case "boolean":
      return (
        <input
          id={id}
          type="checkbox"
          className="custom-field__check"
          checked={draft === "true"}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          aria-required={required || undefined}
          onChange={(e) => onChange(e.target.checked ? "true" : "")}
          data-kind="boolean"
        />
      );
    case "number":
      return (
        <Input
          id={id}
          type="number"
          inputMode="decimal"
          step="any"
          value={draft}
          disabled={disabled}
          invalid={invalid}
          onChange={(e) => onChange(e.target.value)}
          data-kind="number"
        />
      );
    case "date":
      return (
        <Input
          id={id}
          type="date"
          value={draft}
          disabled={disabled}
          invalid={invalid}
          onChange={(e) => onChange(e.target.value)}
          data-kind="date"
        />
      );
    case "select": {
      const kept = draft !== "" && !def.options.includes(draft);
      return (
        <Select
          id={id}
          value={draft}
          disabled={disabled}
          invalid={invalid}
          onChange={(e) => onChange(e.target.value)}
          data-kind="select"
        >
          <option value="">{t`Not set`}</option>
          {kept ? <option value={draft}>{t`${draft} (removed)`}</option> : null}
          {def.options.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </Select>
      );
    }
    default:
      return (
        <Input
          id={id}
          value={draft}
          maxLength={2_000}
          disabled={disabled}
          invalid={invalid}
          onChange={(e) => onChange(e.target.value)}
          data-kind="text"
        />
      );
  }
}
