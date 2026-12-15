// Custom fields on screen (contracts §41): the hooks over the replica and the wording — the
// definitions and the values of a record, a value as a person reads it, the kinds' names, the
// name of a required close field, the problems of an input.

import { useLingui } from "@lingui/react/macro";
import { type CustomFieldKind, type CustomValue, parseCloseRef } from "@lkup/schema";
import { useMemo } from "react";
import { useLive, useReplica } from "../sync/replica.ts";
import {
  type CustomEntity,
  type CustomFieldDef,
  type CustomValueRow,
  type DraftProblem,
  defsOf,
  liveDefs,
  valuesOf,
} from "./custom-fields.ts";
import { useFieldLabels } from "./field-labels.tsx";

export interface CustomFieldData {
  /** Every definition, deleted ones included. */
  all: CustomFieldDef[];
  byId: Map<string, CustomFieldDef>;
  live(entity: CustomEntity): CustomFieldDef[];
}

/** The custom field definitions in the replica's view. */
export function useCustomFieldDefs(): CustomFieldData {
  const states = useReplica("custom_field_def");
  return useMemo(() => {
    const all = defsOf(states);
    return {
      all,
      byId: new Map(all.map((d) => [d.id, d])),
      live: (entity: CustomEntity) => liveDefs(all, entity),
    };
  }, [states]);
}

/** The live values of one record, by definition id. */
export function useCustomValues(
  entity: CustomEntity,
  entityId: string,
): Map<string, CustomValueRow> {
  const states = useReplica("custom_field_value");
  return useMemo(() => valuesOf(states, entity, entityId), [states, entity, entityId]);
}

/** `org.settings` of the plant's org (the first live one), or null. */
export function useOrgSettings(): unknown {
  const org = useLive("org")[0];
  return org?.fields.settings ?? null;
}

export function useKindLabels(): Record<CustomFieldKind, string> {
  const { t } = useLingui();
  return {
    text: t`Text`,
    number: t`Number`,
    date: t`Date`,
    boolean: t`Yes / no`,
    select: t`Choice`,
  };
}

/** A value as a person reads it: a date in the device's locale, a box as Yes / No, "—" for none. */
export function useCustomValueText(): (
  def: Pick<CustomFieldDef, "kind">,
  value: CustomValue | undefined,
) => string {
  const { t, i18n } = useLingui();
  return (def, value) => {
    if (value === null || value === undefined || value === "") return "—";
    switch (def.kind) {
      case "boolean":
        return value === true ? t`Yes` : t`No`;
      case "date":
        return typeof value === "number"
          ? new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium" }).format(value)
          : String(value);
      case "number":
        return typeof value === "number"
          ? new Intl.NumberFormat(i18n.locale, { maximumFractionDigits: 3 }).format(value)
          : String(value);
      default:
        return String(value);
    }
  };
}

/** The name of a required close field as a person reads it: the column's label or the field's. */
export function useCloseFieldLabel(defs: CustomFieldData): (name: string) => string {
  const fieldLabel = useFieldLabels();
  const { t } = useLingui();
  return (name) => {
    const ref = parseCloseRef(name);
    if (!ref) return name;
    if (ref.kind === "builtin") return fieldLabel(ref.field);
    const def = defs.byId.get(ref.def_id);
    return def ? def.label : t`Removed field`;
  };
}

export function useDraftProblemText(): (problem: DraftProblem) => string {
  const { t } = useLingui();
  return (problem) => {
    switch (problem) {
      case "number":
        return t`Enter a number.`;
      case "date":
        return t`Enter a date.`;
      case "option":
        return t`Choose one of the options.`;
    }
  };
}
