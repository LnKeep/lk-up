// The procedure library's small pieces (contracts §53), placed by the work order form, the PM form,
// the schedule page and the procedure page: the **Procedure** pick (active procedures of the site
// and the org-wide ones), the read-only preview of a procedure (its title linked, the version,
// the items) and the read-only list of a checklist's items with sections as headings and each
// condition in words.

import "./procedures.css";
import { useLingui } from "@lingui/react/macro";
import type { ChecklistItem } from "@lkup/schema";
import { Field, Select } from "@lkup/ui";
import { Link } from "react-router";
import { checklistOf, formatLimits } from "../lib/pm.ts";
import { usePmLabels } from "../lib/pm-labels.tsx";
import { procedureOptions } from "../lib/procedures.ts";
import { fieldString, useLive, useRecord } from "../sync/replica.ts";
import { onlyWithModule } from "./ModuleOnly.tsx";

/** The **Procedure** select: `""` = none (the record's own checklist, or no checklist). */
function ProcedurePickerBody({
  id,
  siteId,
  value,
  onChange,
  disabled,
  hint,
  noneLabel,
}: {
  id: string;
  siteId: string;
  value: string;
  onChange: (procedureId: string) => void;
  disabled?: boolean;
  hint?: string;
  noneLabel?: string;
}) {
  const { t } = useLingui();
  const procedures = useLive("procedure");
  const options = procedureOptions(procedures, siteId);
  const current = useRecord("procedure", value || undefined);
  const unknown = value !== "" && !options.some((o) => o.id === value);
  return (
    <Field label={t`Procedure`} htmlFor={id} optional={t`optional`} hint={hint}>
      <Select
        id={id}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        data-testid="procedure-picker"
      >
        <option value="">{noneLabel ?? t`No procedure`}</option>
        {unknown ? (
          <option value={value}>
            {current
              ? t`${fieldString(current, "title") ?? ""} (not available here)`
              : t`A procedure not on this device`}
          </option>
        ) : null}
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.orgWide ? t`${o.title} · all sites` : o.title}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/** The procedure a schedule or a form points at: its title (a link), version and items. */
export function ProcedurePreview({ procedureId }: { procedureId: string }) {
  const { t } = useLingui();
  const procedure = useRecord("procedure", procedureId);
  if (!procedure) {
    return (
      <p className="ui-muted wo__desc" data-testid="procedure-preview">
        {t`The procedure is not on this device yet.`}
      </p>
    );
  }
  const checklist = checklistOf(procedure.fields.checklist);
  const title = fieldString(procedure, "title") ?? "";
  const version = checklist?.version ?? 1;
  const inactive = procedure.fields.active === false || procedure.fields.deleted_at != null;
  return (
    <div className="procedure-preview" data-testid="procedure-preview">
      <p className="procedure-preview__head">
        <Link to={`/procedures/${procedureId}`}>{title}</Link>{" "}
        <span className="ui-muted">
          {t`v${version}`}
          {inactive ? ` · ${t`inactive: the schedule's own checklist is used`}` : ""}
        </span>
      </p>
      <ChecklistPreview items={checklist?.items ?? []} />
    </div>
  );
}

/** A checklist read-only: sections as headings, each item's kind, limits, flags and condition. */
export function ChecklistPreview({ items }: { items: readonly ChecklistItem[] }) {
  const { t } = useLingui();
  const labels = usePmLabels();
  if (items.length === 0) {
    return <p className="ui-muted wo__desc">{t`No items.`}</p>;
  }
  return (
    <ol className="checklist-preview" data-testid="checklist-preview">
      {items.map((item) => {
        if (item.kind === "section") {
          return (
            <li key={item.id} className="checklist-preview__section" data-kind="section">
              {item.label}
            </li>
          );
        }
        const target = item.show_if ? items.find((i) => i.id === item.show_if?.item) : undefined;
        const n = target ? items.indexOf(target) + 1 : 0;
        const name = target?.label ?? "";
        return (
          <li key={item.id} data-kind={item.kind}>
            {item.label}{" "}
            <span className="ui-muted">
              · {labels.kind[item.kind]}
              {item.kind === "number" && formatLimits(item) !== ""
                ? ` · ${formatLimits(item)}`
                : ""}
              {item.required ? ` · ${t`required`}` : ""}
              {item.kind === "pass_fail" && item.fail_creates_wo
                ? ` · ${t`work order on fail`}`
                : ""}
            </span>
            {item.show_if ? (
              <span className="ui-muted checklist-preview__cond">
                {item.show_if.answer === "fail"
                  ? t`Shown only when ${n}. ${name} is Fail`
                  : t`Shown only when ${n}. ${name} is Pass`}
              </span>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

/** Contracts §95.1: only while the procedures module is on. */
export const ProcedurePicker = onlyWithModule("procedures", ProcedurePickerBody);
