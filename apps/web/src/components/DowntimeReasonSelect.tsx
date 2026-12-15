// The **Reason** select of a stop that ends without one (contracts §144): the built-in reasons in
// order, then **Your reasons** (the site's and the organization's own, §86), "Not specified"
// preselected by the caller. A value is a built-in code or `def:<id>`; `reasonChoiceFields` turns
// it into the fields a patch writes. Used beside **Machine running again** (asset page) and in the
// Done sheet's **Machine is running again**.

import { useLingui } from "@lingui/react/macro";
import { DOWNTIME_REASONS } from "@lkup/schema";
import { Field, Select } from "@lkup/ui";
import { useId } from "react";
import { useDowntimeReasonLabels } from "../lib/downtime-hooks.ts";
import {
  DOWNTIME_DEF_PREFIX,
  downtimeReasonsInScope,
  useDowntimeReasonDefs,
} from "../lib/downtime-reasons.ts";

export function DowntimeReasonSelect({
  value,
  onChange,
  siteId,
  disabled,
  testId = "downtime-end-reason",
}: {
  value: string;
  onChange(value: string): void;
  /** The stop's site, for the site's own reasons. */
  siteId: string | null;
  disabled?: boolean;
  testId?: string;
}) {
  const { t } = useLingui();
  const id = useId();
  const labels = useDowntimeReasonLabels();
  const defs = useDowntimeReasonDefs();
  const own = downtimeReasonsInScope(defs.live, siteId);
  return (
    <Field label={t`Reason`} htmlFor={id} className="downtime__end-reason">
      <Select
        id={id}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        data-testid={testId}
      >
        {DOWNTIME_REASONS.map((r) => (
          <option key={r} value={r}>
            {labels[r]}
          </option>
        ))}
        {own.length > 0 ? (
          <optgroup label={t`Your reasons`}>
            {own.map((def) => (
              <option key={def.id} value={`${DOWNTIME_DEF_PREFIX}${def.id}`}>
                {def.label}
              </option>
            ))}
          </optgroup>
        ) : null}
      </Select>
    </Field>
  );
}
