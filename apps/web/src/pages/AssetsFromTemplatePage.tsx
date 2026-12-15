// `/assets/from-template` — **New assets from template…** of the Assets list (contracts §85.2;
// managers): an asset template, the site, and a pasted column of names (or two columns from a
// spreadsheet, code and name) → one asset per line with its custom values, counters, PM schedules
// and BOM lines (`planAssetsFromTemplate`). Review shows how many are created and which lines are
// skipped and why; Apply writes them in §79's `writeMany` chunks of 25 assets with the progress
// «Writing 75 of 300…» (`BulkDialog`). At most 500 lines per Apply.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, PageHeader, Select, Textarea } from "@lkup/ui";
import { useId, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { BulkDialog } from "../components/BulkDialog.tsx";
import {
  type AssetTemplateRow,
  parseAssetLines,
  planAssetsFromTemplate,
  useAssetTemplates,
  useTemplateUse,
} from "../lib/asset-templates.ts";
import { ManagerGate, useAssetData, useWritableSites } from "../lib/assets.tsx";
import { useCategories } from "../lib/categories.tsx";
import { useCustomFieldDefs } from "../lib/custom-fields.tsx";
import { useActor } from "../sync/replica.ts";

export function AssetsFromTemplatePage() {
  return (
    <ManagerGate>
      <AssetsFromTemplateScreen />
    </ManagerGate>
  );
}

function AssetsFromTemplateScreen() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const actor = useActor();
  const templates = useAssetTemplates();
  const sites = useWritableSites();
  const data = useAssetData();
  const defs = useCustomFieldDefs().live("asset");
  const categories = useCategories().live("asset");
  const use = useTemplateUse();
  const ids = { template: useId(), site: useId(), lines: useId() };
  const [templateId, setTemplateId] = useState("");
  const [siteId, setSiteId] = useState(sites[0]?.id ?? "");
  const [text, setText] = useState("");
  const [review, setReview] = useState(false);

  // Templates usable at some site this person writes assets at.
  const usable = templates.live.filter(
    (tpl) => tpl.site_id === null || sites.some((s) => s.id === tpl.site_id),
  );
  const template: AssetTemplateRow | undefined = templates.byId.get(templateId);
  const siteOptions = template?.site_id ? sites.filter((s) => s.id === template.site_id) : sites;
  const site = siteOptions.some((s) => s.id === siteId) ? siteId : (siteOptions[0]?.id ?? "");
  const lines = useMemo(() => parseAssetLines(text), [text]);
  const names = useMemo(
    () => new Map(lines.map((l) => [l.id, l.code ? `${l.code} · ${l.name}` : l.name || l.id])),
    [lines],
  );
  const plan = useMemo(() => {
    if (!review || !template || site === "") return null;
    const takenCodes = new Set(
      data.allAssets
        .filter((a) => a.site_id === site && a.code !== null)
        .map((a) => (a.code ?? "").trim().toUpperCase()),
    );
    return planAssetsFromTemplate(lines, template, site, actor, {
      ...use.contextAt(site),
      defs,
      takenCodes,
      categoryLive: (id) => categories.some((c) => c.id === id),
    });
  }, [review, template, site, lines, actor, use, defs, data.allAssets, categories]);
  const count = lines.length;
  const templateName = template?.name ?? "";
  const pm = template?.pm.length ?? 0;
  const bom = template?.bom.length ?? 0;

  return (
    <>
      <PageHeader
        title={t`New assets from template`}
        essential
        description={t`Paste a column of names; each becomes an asset with the template's PM schedules and bill of materials.`}
      />
      {usable.length === 0 ? (
        <p className="ui-muted">
          <Trans>
            No asset templates yet. Add one in Settings → Asset templates, or open an asset and use
            Save as template.
          </Trans>{" "}
          <Link to="/settings/asset-templates">
            <Trans>Asset templates</Trans>
          </Link>
        </p>
      ) : (
        <form
          className="settings__form"
          aria-label={t`New assets from template`}
          data-testid="assets-from-template"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (template && site !== "" && count > 0) setReview(true);
          }}
        >
          <Field label={t`Template`} htmlFor={ids.template}>
            <Select
              id={ids.template}
              value={templateId}
              data-testid="assets-from-template-template"
              onChange={(e) => setTemplateId(e.target.value)}
            >
              <option value="">{t`Choose a template`}</option>
              {usable.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  {tpl.name}
                </option>
              ))}
            </Select>
          </Field>
          {template ? (
            <p className="ui-muted" data-testid="assets-from-template-makes">
              <Trans>
                Each asset gets <Plural value={pm} one="# PM schedule" other="# PM schedules" /> and{" "}
                <Plural value={bom} one="# BOM line" other="# BOM lines" />.
              </Trans>
            </p>
          ) : null}
          {siteOptions.length > 1 ? (
            <Field label={t`Site`} htmlFor={ids.site}>
              <Select id={ids.site} value={site} onChange={(e) => setSiteId(e.target.value)}>
                {siteOptions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          <Field
            label={t`Names, one per line`}
            htmlFor={ids.lines}
            hint={t`Paste a column from a spreadsheet. Two columns — code, then name — set the codes too; without a code the server numbers each asset.`}
          >
            <Textarea
              id={ids.lines}
              rows={8}
              value={text}
              data-testid="assets-from-template-lines"
              onChange={(e) => setText(e.target.value)}
            />
          </Field>
          <div className="settings__form-actions">
            <Button
              type="submit"
              variant="primary"
              disabled={!template || site === "" || count === 0}
              data-testid="assets-from-template-review"
            >
              <Plural value={count} one="Review # asset" other="Review # assets" />
            </Button>
          </div>
        </form>
      )}
      {review && template ? (
        <BulkDialog
          title={t`New assets from ${templateName}`}
          plan={plan}
          nameOf={(id) => names.get(id) ?? id}
          applyLabel={t`Create assets`}
          changeLabel={(n) => (
            <Plural value={n} one="# asset will be created" other="# assets will be created" />
          )}
          onClose={() => setReview(false)}
          onApplied={() => navigate("/assets")}
          testId="assets-from-template-dialog"
        >
          <p className="ui-muted">
            <Trans>Each with its custom values, PM schedules and bill of materials.</Trans>
          </p>
        </BulkDialog>
      ) : null}
    </>
  );
}
