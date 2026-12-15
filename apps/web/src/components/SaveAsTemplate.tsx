// **Save as template…** on a work order card (contracts §77.3; a manager at the work order's
// site): a dialog that asks the name and the scope — this site, or all sites when the person may
// keep org-wide templates and nothing on the card is of this site only (else it says which field
// keeps the template on the site) — and «Include the asset». One `work_order_template` create
// through the sync queue (`templateFromWorkOrder`): the card's fields and custom values as they
// are now; nothing links the work order to it.

import { Trans, useLingui } from "@lingui/react/macro";
import type { EditableState } from "@lkup/sync";
import { Button, Dialog, Field, Input, type PageMenuItem, Select } from "@lkup/ui";
import { type ReactNode, useId, useState } from "react";
import { useCategories } from "../lib/categories.tsx";
import { useCustomFieldDefs, useCustomValues } from "../lib/custom-fields.tsx";
import {
  maySaveTemplateAt,
  type ScopeField,
  scopeBlockers,
  type TemplateNameProblem,
  templateFromWorkOrder,
  templateNameProblem,
  templateScopes,
  useSiteOf,
  useTemplates,
  WO_TEMPLATE_NAME_MAX,
} from "../lib/wo-templates.ts";
import { useSiteNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor } from "../sync/replica.ts";

/** The scope select's value for all sites (a site id is a ULID, never this). */
const ORG = "org";

/** The header button and its dialog; nothing for a person who may not keep a template here. */
export function SaveAsTemplateButton({ wo }: { wo: EditableState }) {
  const actor = useActor();
  const [open, setOpen] = useState(false);
  const siteId = fieldString(wo, "site_id");
  if (!maySaveTemplateAt(actor, siteId)) return null;
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)} data-testid="wo-save-template">
        <Trans>Save as template…</Trans>
      </Button>
      {open ? <SaveAsTemplateDialog wo={wo} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/**
 * **Save as template…** as an item of the page's ⋯ menu (contracts §182.7, §184.1); the dialog
 * comes back as `element`. No item for a person who may not keep a template here.
 */
export function useSaveAsTemplateItem(wo: EditableState) {
  const { t } = useLingui();
  const actor = useActor();
  const [open, setOpen] = useState(false);
  const may = maySaveTemplateAt(actor, fieldString(wo, "site_id"));
  const items: PageMenuItem[] = may
    ? [
        {
          key: "save-template",
          label: t`Save as template…`,
          onSelect: () => setOpen(true),
          testId: "wo-save-template",
        },
      ]
    : [];
  const element: ReactNode =
    may && open ? <SaveAsTemplateDialog wo={wo} onClose={() => setOpen(false)} /> : null;
  return { items, element };
}

function SaveAsTemplateDialog({ wo, onClose }: { wo: EditableState; onClose: () => void }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const templates = useTemplates();
  const siteOf = useSiteOf();
  const categories = useCategories();
  const defs = useCustomFieldDefs().live("work_order");
  const values = useCustomValues("work_order", wo.entity_id);
  const sites = useSiteNames();
  const ids = { name: useId(), scope: useId(), asset: useId() };
  const siteId = fieldString(wo, "site_id") ?? "";
  const assetId = fieldString(wo, "asset_id");
  const [name, setName] = useState(fieldString(wo, "title") ?? "");
  const [scope, setScope] = useState<string | null>(siteId);
  const [includeAsset, setIncludeAsset] = useState(false);
  const [problem, setProblem] = useState<TemplateNameProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const orgAllowed = templateScopes(actor).includes(null);
  // What keeps an org-wide template on this site: a procedure or a team of the site only.
  const blockers = scopeBlockers(
    {
      procedure_id: fieldString(wo, "procedure_id"),
      team_id: fieldString(wo, "team_id"),
    },
    null,
    siteOf,
  );
  const blockerName: Record<ScopeField, string> = {
    procedure_id: t`the procedure`,
    team_id: t`the team`,
    asset_id: t`the asset`,
  };
  const blockerText = blockers.map((b) => blockerName[b]).join(", ");
  const siteName = sites.get(siteId) ?? t`This site`;
  const problemText: Record<TemplateNameProblem, string> = {
    empty: t`The name cannot be empty.`,
    too_long: t`At most ${WO_TEMPLATE_NAME_MAX} characters.`,
    taken: t`There is already a template with this name here.`,
  };

  async function save(): Promise<void> {
    if (busy) return;
    const found = templateNameProblem(name, templates.all, scope, null);
    setProblem(found);
    if (found) return;
    setBusy(true);
    setFailure(null);
    try {
      const payload = templateFromWorkOrder(
        wo.fields,
        { name, scope, includeAsset: includeAsset && scope !== null },
        {
          siteOf,
          defs,
          values,
          categoryLive: (id) => categories.live("work_order").some((c) => c.id === id),
        },
      );
      await sync.write({ entity: "work_order_template", kind: "create", payload });
      onClose();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={t`Save as template`}
      onClose={onClose}
      closeLabel={t`Cancel`}
      busy={busy}
      data-testid="wo-save-template-dialog"
      actions={
        <>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void save()}
            data-testid="wo-save-template-save"
          >
            <Trans>Save template</Trans>
          </Button>
          <Button disabled={busy} onClick={onClose}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <p className="ui-muted">
        <Trans>
          New work orders can start from it. Later changes to the template do not touch work orders
          made from it.
        </Trans>
      </p>
      <Field label={t`Name`} htmlFor={ids.name} error={problem ? problemText[problem] : undefined}>
        <Input
          id={ids.name}
          value={name}
          maxLength={WO_TEMPLATE_NAME_MAX}
          invalid={problem !== null}
          disabled={busy}
          data-testid="wo-save-template-name"
          onChange={(e) => {
            setName(e.target.value);
            setProblem(null);
            setFailure(null);
          }}
        />
      </Field>
      {orgAllowed ? (
        <Field
          label={t`Scope`}
          htmlFor={ids.scope}
          hint={
            blockers.length > 0 ? t`Only for this site, kept here by ${blockerText}.` : undefined
          }
        >
          <Select
            id={ids.scope}
            value={scope ?? ORG}
            disabled={busy}
            data-testid="wo-save-template-scope"
            onChange={(e) => {
              setScope(e.target.value === ORG ? null : e.target.value);
              setProblem(null);
            }}
          >
            <option value={siteId}>{siteName}</option>
            <option value={ORG} disabled={blockers.length > 0}>
              {t`All sites`}
            </option>
          </Select>
        </Field>
      ) : null}
      {assetId && scope !== null ? (
        <label className="settings__check" htmlFor={ids.asset}>
          <input
            id={ids.asset}
            type="checkbox"
            checked={includeAsset}
            disabled={busy}
            data-testid="wo-save-template-asset"
            onChange={(e) => setIncludeAsset(e.target.checked)}
          />
          <Trans>Include the asset</Trans>
        </label>
      ) : null}
      {failure ? (
        <p className="ui-field__error" role="alert">
          <Trans>The template could not be saved: {failure}</Trans>
        </p>
      ) : null}
    </Dialog>
  );
}
