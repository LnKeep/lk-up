// The Filter menu of a list (contracts §56): on the desktop web a panel under the bar, on a phone
// (the iPhone app) a bottom sheet with the same fields. A box per value of a closed set, a select
// for one pick, the presets or a range of dates for a period. Every change goes straight to the
// URL; Done closes.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, Input, Select } from "@lkup/ui";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import {
  activeFilterCount,
  filterValues,
  type ListQuery,
  toggleValue,
  withFilter,
} from "../../lib/list-query.ts";
import { formatRange, parsePeriod } from "../../lib/lists/dates.ts";
import type { FilterField, FilterOption } from "./types.ts";

/** The indented label of a tree option (no CSS reaches an `<option>`). */
function optionText(o: FilterOption): string {
  return `${"   ".repeat(o.depth ?? 0)}${o.label}`;
}

/** Options with their `<optgroup>`s, in order. */
function OptionList({ options }: { options: readonly FilterOption[] }) {
  const groups: Array<{ group: string | undefined; options: FilterOption[] }> = [];
  for (const o of options) {
    const last = groups[groups.length - 1];
    if (last && last.group === o.group) last.options.push(o);
    else groups.push({ group: o.group, options: [o] });
  }
  return (
    <>
      {groups.map((g) =>
        g.group ? (
          <optgroup key={`${g.group}:${g.options[0]?.value ?? ""}`} label={g.group}>
            {g.options.map((o) => (
              <option key={o.value} value={o.value}>
                {optionText(o)}
              </option>
            ))}
          </optgroup>
        ) : (
          g.options.map((o) => (
            <option key={o.value} value={o.value}>
              {optionText(o)}
            </option>
          ))
        ),
      )}
    </>
  );
}

function MultiField({
  field,
  query,
  onChange,
}: {
  field: FilterField;
  query: ListQuery;
  onChange: (next: ListQuery) => void;
}) {
  const values = filterValues(query, field.key);
  return (
    <fieldset className="list-panel__field list-panel__boxes" data-filter={field.key}>
      <legend className="ui-field__label">{field.label}</legend>
      {field.options.map((o) => (
        <label key={o.value} className="list-panel__box">
          <input
            type="checkbox"
            checked={values.includes(o.value)}
            onChange={() => onChange(toggleValue(query, field.key, o.value))}
          />
          <span>{o.label}</span>
        </label>
      ))}
    </fieldset>
  );
}

function SelectField({
  field,
  query,
  onChange,
}: {
  field: FilterField;
  query: ListQuery;
  onChange: (next: ListQuery) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const value = filterValues(query, field.key)[0] ?? "";
  // A value from the URL or a saved view that names nothing on this device stays visible.
  const known = value === "" || field.options.some((o) => o.value === value);
  return (
    <Field label={field.label} htmlFor={id} className="list-panel__field">
      <Select
        id={id}
        value={value}
        data-filter={field.key}
        onChange={(e) =>
          onChange(withFilter(query, field.key, e.target.value ? [e.target.value] : []))
        }
      >
        <option value="">{field.anyLabel ?? t`Any`}</option>
        {known ? null : (
          <option value={value}>{field.chip?.(value) ?? t`Not on this device`}</option>
        )}
        <OptionList options={field.options} />
      </Select>
    </Field>
  );
}

const CUSTOM = "custom";

function PeriodField({
  field,
  query,
  onChange,
}: {
  field: FilterField;
  query: ListQuery;
  onChange: (next: ListQuery) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const fromId = useId();
  const toId = useId();
  const value = filterValues(query, field.key)[0] ?? "";
  const period = value ? parsePeriod(value) : null;
  const range = period?.kind === "range" ? period : null;
  const [custom, setCustom] = useState(range !== null);
  const choice = range || (custom && value === "") ? CUSTOM : value;
  const setRange = (from: string, to: string) =>
    onChange(
      withFilter(
        query,
        field.key,
        [formatRange(from, to)].filter((v): v is string => !!v),
      ),
    );
  return (
    <div className="list-panel__field list-panel__period" data-filter={field.key}>
      <Field label={field.label} htmlFor={id}>
        <Select
          id={id}
          value={choice}
          onChange={(e) => {
            const next = e.target.value;
            setCustom(next === CUSTOM);
            if (next === CUSTOM) onChange(withFilter(query, field.key, []));
            else onChange(withFilter(query, field.key, next ? [next] : []));
          }}
        >
          <option value="">{field.anyLabel ?? t`Any time`}</option>
          <OptionList options={field.options} />
          <option value={CUSTOM}>{t`Between two dates`}</option>
        </Select>
      </Field>
      {choice === CUSTOM ? (
        <div className="list-panel__range">
          <Field label={t`From`} htmlFor={fromId}>
            <Input
              id={fromId}
              type="date"
              value={range?.from ?? ""}
              onChange={(e) => setRange(e.target.value, range?.to ?? "")}
            />
          </Field>
          <Field label={t`To`} htmlFor={toId}>
            <Input
              id={toId}
              type="date"
              value={range?.to ?? ""}
              onChange={(e) => setRange(range?.from ?? "", e.target.value)}
            />
          </Field>
        </div>
      ) : null}
    </div>
  );
}

/** A panel under the bar on the desktop, a bottom sheet on a phone; Escape and the backdrop close it. */
export function ListPopover({
  label,
  title,
  onClose,
  children,
  footer,
  className,
  testId,
}: {
  label: string;
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
  testId?: string;
}) {
  const { t } = useLingui();
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    // Focus moves in once, when the panel opens; a re-render must not take it from a field.
    panel.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className={`list-popover-root ${className ?? ""}`}>
      <button
        type="button"
        className="list-popover__backdrop"
        aria-label={t`Close`}
        tabIndex={-1}
        onClick={onClose}
      />
      <div
        ref={panel}
        tabIndex={-1}
        role="dialog"
        aria-label={label}
        className="list-popover"
        data-testid={testId}
      >
        <div className="list-popover__head">
          <h2 className="list-popover__title">{title}</h2>
          <Button size="sm" onClick={onClose}>
            {t({ message: "Done", context: "closes a menu" })}
          </Button>
        </div>
        <div className="list-popover__body">{children}</div>
        {footer ? <div className="list-popover__foot">{footer}</div> : null}
      </div>
    </div>
  );
}

export function FilterPanel({
  fields,
  query,
  onChange,
  onClose,
  top,
}: {
  fields: readonly FilterField[];
  query: ListQuery;
  onChange: (next: ListQuery) => void;
  onClose: () => void;
  /** Contracts §138.2: on a phone the sheet starts with Views, Sort and the page's own switches. */
  top?: ReactNode;
}) {
  const { t } = useLingui();
  const active = activeFilterCount(query) > 0;
  const clearFilters = () => onChange({ ...query, filters: {} });
  return (
    <ListPopover
      label={t`Filters`}
      title={<Trans>Filters</Trans>}
      onClose={onClose}
      testId="filter-panel"
      footer={
        active ? (
          <Button size="sm" onClick={clearFilters}>
            <Trans>Clear filters</Trans>
          </Button>
        ) : undefined
      }
    >
      {top ? <div className="list-panel__top">{top}</div> : null}
      {fields.map((field) =>
        field.kind === "multi" ? (
          <MultiField key={field.key} field={field} query={query} onChange={onChange} />
        ) : field.kind === "period" ? (
          <PeriodField key={field.key} field={field} query={query} onChange={onChange} />
        ) : field.options.length > 0 ? (
          <SelectField key={field.key} field={field} query={query} onChange={onChange} />
        ) : null,
      )}
    </ListPopover>
  );
}
