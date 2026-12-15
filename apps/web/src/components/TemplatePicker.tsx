// **From template…** on the new work order form (contracts §77.2): a button that opens a small
// search over the live templates in scope of the form's site (org-wide ones and that site's); a
// pick hands the template to the form, which fills the fields nobody typed (`wo-form-template.ts`).
// Once picked, the form shows «Template: <name>» with **Change** and **Remove** (Remove only
// unlinks: the fields stay as they are), and the notes of what the template could not fill here.
// `TemplatePickerView` is the same picker over any templates (the new asset form's, §85.2).

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, Input } from "@lkup/ui";
import { useId, useState } from "react";
import type { TemplateDrop } from "../lib/wo-form-template.ts";
import {
  type ScopedTemplate,
  type TemplateRow,
  templatesInScope,
  useTemplates,
} from "../lib/wo-templates.ts";

export function TemplatePicker({
  siteId,
  template,
  dropped,
  onPick,
  onRemove,
  disabled,
}: {
  siteId: string;
  /** The template the form was filled from; null for none. */
  template: TemplateRow | null;
  /** What the last pick could not fill here. */
  dropped: readonly TemplateDrop[];
  onPick: (template: TemplateRow) => void;
  onRemove: () => void;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const data = useTemplates();
  const fieldName: Record<Extract<TemplateDrop, { kind: "field" }>["field"], string> = {
    category_id: t`category`,
    procedure_id: t`procedure`,
    team_id: t`team`,
    asset_id: t`asset`,
    require_scan: t`scan at the machine`,
  };
  const droppedText = dropped
    .map((d) => (d.kind === "field" ? fieldName[d.field] : d.label))
    .join(", ");
  return (
    <TemplatePickerView
      templates={data.live}
      siteId={siteId}
      template={template}
      droppedText={droppedText}
      onPick={onPick}
      onRemove={onRemove}
      disabled={disabled}
      subtitle={(tpl) => tpl.title}
      testIdPrefix="wo-template"
      className="wo-form__wide wo-template"
    />
  );
}

/** The picker over `templates` (live ones; the view keeps those in scope of `siteId`). */
export function TemplatePickerView<T extends ScopedTemplate>({
  templates,
  siteId,
  template,
  droppedText,
  onPick,
  onRemove,
  disabled,
  subtitle,
  testIdPrefix,
  className,
}: {
  templates: readonly T[];
  siteId: string;
  /** The template the form was filled from; null for none. */
  template: T | null;
  /** What the last pick could not fill here, in words ("" for nothing). */
  droppedText: string;
  onPick: (template: T) => void;
  onRemove: () => void;
  disabled?: boolean;
  /** A line beside each option's name (a work order template's title). */
  subtitle?: (template: T) => string | null;
  testIdPrefix: string;
  className?: string;
}) {
  const { t } = useLingui();
  const searchId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const inScope = templatesInScope(templates, siteId);
  const shown = templatesInScope(templates, siteId, query);
  if (inScope.length === 0 && template === null) return null;
  const templateName = template?.name ?? "";
  const id = (suffix: string) => `${testIdPrefix}-${suffix}`;

  return (
    <div className={className ?? "wo-template"} data-testid={testIdPrefix}>
      {template && !open ? (
        <p className="wo-template__chosen">
          <span data-testid={id("chosen")}>
            <Trans>Template: {templateName}</Trans>
          </span>{" "}
          <Button size="sm" disabled={disabled} onClick={() => setOpen(true)}>
            <Trans>Change</Trans>
          </Button>{" "}
          <Button size="sm" disabled={disabled} onClick={onRemove} data-testid={id("remove")}>
            <Trans>Remove</Trans>
          </Button>
        </p>
      ) : null}
      {!template && !open ? (
        <Button
          size="sm"
          disabled={disabled}
          onClick={() => setOpen(true)}
          data-testid={id("open")}
        >
          <Trans>From template…</Trans>
        </Button>
      ) : null}
      {open ? (
        <div className="settings__panel" data-testid={id("list")}>
          <Field label={t`Find a template`} htmlFor={searchId} optional={t`name`}>
            <Input
              id={searchId}
              type="search"
              value={query}
              autoComplete="off"
              disabled={disabled}
              onChange={(e) => setQuery(e.target.value)}
              data-testid={id("search")}
            />
          </Field>
          {shown.length === 0 ? (
            <p className="ui-muted">
              <Trans>No template matches.</Trans>
            </p>
          ) : (
            <ul className="wo-template__options">
              {shown.map((tpl) => (
                <li key={tpl.id}>
                  <Button
                    size="sm"
                    disabled={disabled}
                    data-testid={id("option")}
                    onClick={() => {
                      setOpen(false);
                      setQuery("");
                      onPick(tpl);
                    }}
                  >
                    {tpl.name}
                  </Button>
                  {subtitle?.(tpl) ? <span className="ui-muted"> · {subtitle(tpl)}</span> : null}
                </li>
              ))}
            </ul>
          )}
          <Button size="sm" disabled={disabled} onClick={() => setOpen(false)}>
            {t`Cancel`}
          </Button>
        </div>
      ) : null}
      {template && droppedText !== "" ? (
        <p className="ui-muted" role="status" data-testid={id("dropped")}>
          <Trans>Not filled from the template, not available here: {droppedText}.</Trans>
        </p>
      ) : null}
    </div>
  );
}
