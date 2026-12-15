// The request fields of a report form (contracts §65.2): one input per definition, "optional"
// unless the field is required. Shared by the signed-in `/requests/new` and the public `/report`
// (which builds its definitions from `GET /api/report/context`, the field's key as its id).

import { useLingui } from "@lingui/react/macro";
import { Field } from "@lkup/ui";
import { useId } from "react";
import type { CustomDraft, CustomFieldDef } from "../lib/custom-fields.ts";
import { CustomFieldInput } from "./CustomFieldInput.tsx";

export function RequestFieldInputs({
  defs,
  drafts,
  errors,
  disabled,
  onChange,
}: {
  defs: readonly CustomFieldDef[];
  drafts: Readonly<Record<string, CustomDraft>>;
  /** The problem to show under a field, by definition id. */
  errors: Readonly<Record<string, string>>;
  disabled?: boolean;
  onChange: (defId: string, draft: CustomDraft) => void;
}) {
  const { t } = useLingui();
  const base = useId();
  return (
    <>
      {defs.map((def) => (
        <Field
          key={def.id}
          label={def.label}
          htmlFor={`${base}-${def.id}`}
          optional={def.required ? undefined : t`optional`}
          error={errors[def.id]}
          className={def.kind === "boolean" ? "wo-form__check" : undefined}
        >
          <CustomFieldInput
            id={`${base}-${def.id}`}
            def={def}
            draft={drafts[def.id] ?? ""}
            disabled={disabled}
            invalid={errors[def.id] !== undefined}
            required={def.required}
            onChange={(draft) => onChange(def.id, draft)}
          />
        </Field>
      ))}
    </>
  );
}
