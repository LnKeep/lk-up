// The GL code pick of the forms that carry one (contracts §122.10): a category (org-wide codes), an
// order line and an additional cost (codes org-wide or of the record's site). It shows only when an
// active code is in reach; its first option is the inherited one, written as null — «No GL code» on
// a category, «From the part — 6200 Spare parts» on a line, «From the work order — …» on a cost —
// then the codes in reach (the current one too when it is inactive).

import { useLingui } from "@lingui/react/macro";
import { Field, Select } from "@lkup/ui";
import { glCodeLabel, glCodesInReach, hasActiveCodeInReach, useGlCodes } from "../lib/budgets.ts";

export type GlInherits = "none" | "part" | "work_order";

/**
 * `value` is a GL code id, or `""` to inherit. `siteId` is the record's scope (null: the
 * organization, a category's). `inheritedId` is the code the record would take if it inherits, for
 * the first option's words.
 */
export function GlCodeSelect({
  id,
  value,
  onChange,
  siteId,
  inherits,
  inheritedId = null,
  label,
  field,
  testId,
  disabled,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  siteId: string | null;
  inherits: GlInherits;
  inheritedId?: string | null;
  /** The accessible name of a select that sits in a table row (no visible label). */
  label?: string;
  /** The visible label: the select is then wrapped in a field of its own. */
  field?: string;
  testId: string;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const codes = useGlCodes();
  if (!hasActiveCodeInReach(codes.all, siteId)) return null;
  const options = glCodesInReach(codes.all, siteId, value || null);
  const inherited = glCodeLabel(inheritedId ? codes.byId.get(inheritedId) : undefined);
  const first =
    inherits === "none"
      ? t`No GL code`
      : inherits === "part"
        ? inherited
          ? t`From the part — ${inherited}`
          : t`From the part — no GL code`
        : inherited
          ? t`From the work order — ${inherited}`
          : t`From the work order — no GL code`;
  // A code that is no longer in reach (a record moved, a replica behind): keep it visible.
  const kept = value !== "" && !options.some((c) => c.id === value);
  const keptRow = kept ? codes.byId.get(value) : undefined;
  const select = (
    <Select
      id={id}
      value={value}
      disabled={disabled}
      aria-label={field ? undefined : label}
      data-testid={testId}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">{first}</option>
      {kept ? <option value={value}>{glCodeLabel(keptRow) || t`Unknown GL code`}</option> : null}
      {options.map((c) => (
        <option key={c.id} value={c.id}>
          {glCodeLabel(c)}
          {c.active ? "" : ` (${t`inactive`})`}
        </option>
      ))}
    </Select>
  );
  return field ? (
    <Field label={field} htmlFor={id} optional={t`optional`}>
      {select}
    </Field>
  ) : (
    select
  );
}
