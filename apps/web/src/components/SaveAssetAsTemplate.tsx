// **Save as template…** on an asset page (contracts §85.2; a manager at the asset's site): a dialog
// that asks the name and the scope — this site, or all sites when the person may keep org-wide
// templates and nothing included is of this site only (else it says what keeps the template on
// the site) — and, ticked, «Include its PM schedules» and «Include its bill of materials». One
// `asset_template` create through the sync queue (`assetTemplateFromAsset`): the asset's kind,
// category, manufacturer, model, criticality and custom values as they are now, its live active
// schedules as PM lines and its BOM lines; nothing links the asset to it.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { ASSET_TEMPLATE_NAME_MAX, ASSET_TEMPLATE_PM_MAX } from "@lkup/schema";
import { Button, Dialog, Field, Input, type PageMenuItem, Select } from "@lkup/ui";
import { type ReactNode, useId, useMemo, useState } from "react";
import {
  assetTemplateBlockers,
  assetTemplateFromAsset,
  assetTemplateScopes,
  maySaveAssetTemplateAt,
  type TemplateRef,
  useAssetTemplates,
  useRefSiteOf,
} from "../lib/asset-templates.ts";
import type { AssetRow } from "../lib/asset-tree.ts";
import { machineBom } from "../lib/bom.ts";
import { useCategories } from "../lib/categories.tsx";
import { useCustomFieldDefs, useCustomValues } from "../lib/custom-fields.tsx";
import { type MeterRow, toMeter } from "../lib/meters.ts";
import { usePartData } from "../lib/parts.tsx";
import { type TemplateNameProblem, templateNameProblem } from "../lib/wo-templates.ts";
import { useSiteNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor, useLive } from "../sync/replica.ts";

/** The scope select's value for all sites (a site id is a ULID, never this). */
const ORG = "org";

/** The asset page's button and its dialog; nothing for a person who may not keep one here. */
export function SaveAssetAsTemplateButton({ asset }: { asset: AssetRow }) {
  const actor = useActor();
  const [open, setOpen] = useState(false);
  if (!maySaveAssetTemplateAt(actor, asset.site_id)) return null;
  return (
    <>
      <Button onClick={() => setOpen(true)} data-testid="asset-save-template">
        <Trans>Save as template…</Trans>
      </Button>
      {open ? <SaveAssetAsTemplateDialog asset={asset} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/**
 * The same action as the button, for the page's ⋯ menu (contracts §182.7, §183.3): the item
 * (nothing for a person who may not keep a template here) and the dialog it opens, which the page
 * renders as `element`.
 */
export function useSaveAssetAsTemplateItem(asset: AssetRow): {
  items: PageMenuItem[];
  element: ReactNode;
} {
  const { t } = useLingui();
  const actor = useActor();
  const [open, setOpen] = useState(false);
  const may = maySaveAssetTemplateAt(actor, asset.site_id);
  return {
    items: may
      ? [
          {
            key: "save-template",
            label: t`Save as template…`,
            onSelect: () => setOpen(true),
            testId: "asset-save-template",
          },
        ]
      : [],
    element:
      may && open ? (
        <SaveAssetAsTemplateDialog asset={asset} onClose={() => setOpen(false)} />
      ) : null,
  };
}

function SaveAssetAsTemplateDialog({ asset, onClose }: { asset: AssetRow; onClose: () => void }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const templates = useAssetTemplates();
  const siteOf = useRefSiteOf();
  const categories = useCategories();
  const defs = useCustomFieldDefs().live("asset");
  const values = useCustomValues("asset", asset.id);
  const sites = useSiteNames();
  const schedules = useLive("pm_schedule");
  const meterStates = useLive("meter");
  const parts = usePartData();
  const ids = { name: useId(), scope: useId(), pm: useId(), bom: useId() };
  const [name, setName] = useState(asset.model ?? asset.name);
  const [scope, setScope] = useState<string | null>(asset.site_id);
  const [includePm, setIncludePm] = useState(true);
  const [includeBom, setIncludeBom] = useState(true);
  const [problem, setProblem] = useState<TemplateNameProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const own = useMemo(
    () =>
      schedules
        .filter((s) => s.fields.asset_id === asset.id && s.fields.active !== false)
        .map((s) => s.fields),
    [schedules, asset.id],
  );
  const meterById = useMemo(() => {
    const map = new Map<string, MeterRow>();
    for (const s of meterStates) {
      const m = toMeter(s);
      if (m) map.set(m.id, m);
    }
    return map;
  }, [meterStates]);
  const bom = useMemo(
    () =>
      machineBom(parts, asset.id, asset.site_id).lines.map((l) => ({
        part_id: l.part.id,
        qty: l.qty,
      })),
    [parts, asset.id, asset.site_id],
  );
  const ctx = {
    siteOf,
    defs,
    values,
    categoryLive: (id: string) => categories.live("asset").some((c) => c.id === id),
    schedules: own,
    meterById,
    bom,
  };
  // What would keep an org-wide template on this site: the lines as this site's template has them.
  const full = assetTemplateFromAsset(
    asset,
    { name, scope: asset.site_id, includePm, includeBom },
    ctx,
  );
  const blockers = assetTemplateBlockers(
    {
      pm: (full.pm as never[] | undefined) ?? [],
      bom: (full.bom as never[] | undefined) ?? [],
      vendor_id: typeof full.vendor_id === "string" ? full.vendor_id : null,
    },
    null,
    siteOf,
  );
  const blockerName: Record<TemplateRef, string> = {
    procedure: t`a schedule's procedure`,
    team: t`a schedule's team`,
    part: t`a part of the bill of materials`,
    vendor: t`the vendor`,
  };
  const blockerText = blockers.map((b) => blockerName[b]).join(", ");
  const orgAllowed = assetTemplateScopes(actor).includes(null);
  const siteName = sites.get(asset.site_id) ?? t`This site`;
  const problemText: Record<TemplateNameProblem, string> = {
    empty: t`The name cannot be empty.`,
    too_long: t`At most ${ASSET_TEMPLATE_NAME_MAX} characters.`,
    taken: t`There is already a template with this name here.`,
  };
  const pmCount = Math.min(own.length, ASSET_TEMPLATE_PM_MAX);
  const bomCount = bom.length;

  async function save(): Promise<void> {
    if (busy) return;
    const found = templateNameProblem(name, templates.all, scope, null);
    setProblem(found);
    if (found) return;
    if (scope === null && blockers.length > 0) {
      setFailure(t`Not available for this scope: ${blockerText}.`);
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      const payload = assetTemplateFromAsset(asset, { name, scope, includePm, includeBom }, ctx);
      await sync.write({ entity: "asset_template", kind: "create", payload });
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
      data-testid="asset-save-template-dialog"
      actions={
        <>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void save()}
            data-testid="asset-save-template-save"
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
          New assets can start from it, with its PM schedules and bill of materials. Later changes
          to the template do not touch assets made from it.
        </Trans>
      </p>
      <Field label={t`Name`} htmlFor={ids.name} error={problem ? problemText[problem] : undefined}>
        <Input
          id={ids.name}
          value={name}
          maxLength={ASSET_TEMPLATE_NAME_MAX}
          invalid={problem !== null}
          disabled={busy}
          data-testid="asset-save-template-name"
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
            data-testid="asset-save-template-scope"
            onChange={(e) => {
              setScope(e.target.value === ORG ? null : e.target.value);
              setProblem(null);
            }}
          >
            <option value={asset.site_id}>{siteName}</option>
            <option value={ORG} disabled={blockers.length > 0}>
              {t`All sites`}
            </option>
          </Select>
        </Field>
      ) : null}
      {pmCount > 0 ? (
        <label className="settings__check" htmlFor={ids.pm}>
          <input
            id={ids.pm}
            type="checkbox"
            checked={includePm}
            disabled={busy}
            data-testid="asset-save-template-pm"
            onChange={(e) => setIncludePm(e.target.checked)}
          />
          <Plural
            value={pmCount}
            one="Include its PM schedule"
            other="Include its # PM schedules"
          />
        </label>
      ) : null}
      {bomCount > 0 ? (
        <label className="settings__check" htmlFor={ids.bom}>
          <input
            id={ids.bom}
            type="checkbox"
            checked={includeBom}
            disabled={busy}
            data-testid="asset-save-template-bom"
            onChange={(e) => setIncludeBom(e.target.checked)}
          />
          <Plural
            value={bomCount}
            one="Include its bill of materials (# line)"
            other="Include its bill of materials (# lines)"
          />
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
