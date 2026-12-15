// `/settings/templates` (plan 6.1 П1; contracts §77.3): the work order templates a new work order
// may start from (**From template…** on the form). Managers add, edit and delete them — a template
// of one site (a manager there) or of all sites (a manager anywhere); technicians and viewers see
// the list read-only; operators read no templates. Every change is one `work_order_template` op
// through the sync queue; an edit sends only the changed fields. A deleted template stays in the
// replica, so the work orders made from it keep its name; the form stops offering it. Editing a
// template never changes the work orders made from it.

import { Trans, useLingui } from "@lingui/react/macro";
import { PRIORITIES, WO_TYPES } from "@lkup/schema";
import { Button, Dialog, Field, Input, PageHeader, Select, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { CustomFieldInput } from "../../components/CustomFieldInput.tsx";
import { EstimateField } from "../../components/EstimateField.tsx";
import { ProcedurePicker } from "../../components/ProcedurePicker.tsx";
import { RequireScanSelect, useRequireScanLabels } from "../../components/ScanConfirm.tsx";
import { CategorySelect } from "../../lib/categories.tsx";
import type { CustomDraft, DraftProblem } from "../../lib/custom-fields.ts";
import { useCustomFieldDefs, useDraftProblemText } from "../../lib/custom-fields.tsx";
import { teamsInScope, useTeams } from "../../lib/teams.ts";
import { estimateText } from "../../lib/timer.ts";
import {
  checkTemplateForm,
  emptyTemplateForm,
  formFromTemplate,
  mayEditTemplate,
  type ScopeField,
  scopeBlockers,
  type TemplateFormCheck,
  type TemplateFormValues,
  type TemplateRow,
  templatePatch,
  templatePayloadOf,
  templateScopes,
  useSiteOf,
  useTemplates,
  WO_TEMPLATE_NAME_MAX,
} from "../../lib/wo-templates.ts";
import { assetLabel, useSiteNames, useWoLabels } from "../../lib/work-orders.tsx";
import { useSync } from "../../sync/context.tsx";
import { useActor, useLive, usePendingKeys, useReadsSomewhere } from "../../sync/replica.ts";
import { AdminTable, SyncStateBadge } from "./shared.tsx";

/** The scope select's value for all sites (a site id is a ULID, never this). */
const ORG = "org";

export function TemplatesPage() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const reads = useReadsSomewhere();
  if (actor === null || reads !== true) {
    return (
      <>
        <PageHeader title={t`Templates`} />
        <p className="ui-muted settings__waiting" aria-live="polite">
          {actor === null && sync.state.lastSyncAt === null ? (
            <Trans>Waiting for the first sync…</Trans>
          ) : actor === null ? (
            <Trans>You are not on any site yet.</Trans>
          ) : (
            <Trans>Technicians, viewers and managers see the work order templates.</Trans>
          )}
        </p>
      </>
    );
  }
  return <TemplatesScreen />;
}

type Editing = { kind: "new" } | { kind: "edit"; template: TemplateRow } | null;

function TemplatesScreen() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const data = useTemplates();
  const sites = useSiteNames();
  const pending = usePendingKeys();
  const labels = useWoLabels();
  const teams = useTeams();
  const scanLabels = useRequireScanLabels();
  const scopes = templateScopes(actor);
  const [editing, setEditing] = useState<Editing>(null);
  const [deleting, setDeleting] = useState<TemplateRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scopeName = (siteId: string | null) =>
    siteId === null ? t`All sites` : (sites.get(siteId) ?? t`Another site`);

  async function remove(template: TemplateRow): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "work_order_template",
        entity_id: template.id,
        kind: "delete",
        payload: {},
      });
      setDeleting(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const deletingName = deleting?.name ?? "";
  return (
    <>
      <PageHeader
        title={t`Templates`}
        description={t`Work orders you make again and again: a new work order starts from one.`}
      />
      {scopes.length > 0 && editing === null ? (
        <p className="settings__form-actions">
          <Button
            variant="primary"
            data-testid="template-new"
            onClick={() => setEditing({ kind: "new" })}
          >
            <Trans>New template</Trans>
          </Button>
        </p>
      ) : null}
      {editing !== null ? (
        <TemplateForm
          key={editing.kind === "edit" ? editing.template.id : "new"}
          template={editing.kind === "edit" ? editing.template : null}
          scopes={scopes}
          templates={data.all}
          scopeName={scopeName}
          onDone={() => setEditing(null)}
        />
      ) : null}
      <section className="wo__section" aria-labelledby="templates-title" data-testid="templates">
        <h2 id="templates-title" className="wo__section-title">
          <Trans>Templates</Trans>
        </h2>
        <AdminTable
          caption={t`Templates`}
          empty={
            scopes.length > 0
              ? t`No templates yet. Add one, or open a work order and use Save as template.`
              : t`No templates you can see.`
          }
          rows={data.live}
          rowKey={(r) => r.id}
          columns={[
            {
              key: "name",
              header: t`Name`,
              render: (r) => (
                <span className="categories__label" data-testid="template-name-cell">
                  {r.name}
                  {pending.has(`work_order_template/${r.id}`) ? <SyncStateBadge pending /> : null}
                </span>
              ),
            },
            { key: "scope", header: t`Scope`, render: (r) => scopeName(r.site_id) },
            {
              key: "title",
              header: t`Title`,
              render: (r) => r.title ?? <span className="ui-muted">—</span>,
            },
            {
              key: "defaults",
              header: t`Fills`,
              render: (r) =>
                [
                  r.type ? labels.type[r.type] : null,
                  r.priority ? labels.priority[r.priority] : null,
                  r.estimate_min ? estimateText(r.estimate_min) : null,
                  r.team_id ? (teams.byId.get(r.team_id)?.name ?? null) : null,
                  r.require_scan ? scanLabels[r.require_scan] : null,
                ]
                  .filter(Boolean)
                  .join(" · ") || <span className="ui-muted">—</span>,
            },
            {
              key: "actions",
              header: t`Actions`,
              actions: true,
              render: (r) =>
                mayEditTemplate(actor, r) ? (
                  <span className="settings__badges">
                    <Button
                      size="sm"
                      disabled={busy || editing !== null}
                      data-testid="template-edit"
                      onClick={() => setEditing({ kind: "edit", template: r })}
                    >
                      <Trans>Edit</Trans>
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy}
                      onClick={() => setDeleting(r)}
                    >
                      <Trans>Delete</Trans>
                    </Button>
                  </span>
                ) : null,
            },
          ]}
        />
        {error ? (
          <p className="wo__error" role="alert">
            <Trans>The change could not be saved: {error}</Trans>
          </p>
        ) : null}
      </section>
      {deleting ? (
        <Dialog
          title={t`Delete “${deletingName}”?`}
          onClose={() => setDeleting(null)}
          closeLabel={t`Cancel`}
          busy={busy}
          data-testid="template-delete"
          actions={
            <>
              <Button variant="danger" disabled={busy} onClick={() => void remove(deleting)}>
                <Trans>Delete</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setDeleting(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              Work orders made from it stay as they are; new work orders can no longer start from
              it.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </>
  );
}

function TemplateForm({
  template,
  scopes,
  templates,
  scopeName,
  onDone,
}: {
  /** The template being edited; null for a new one. */
  template: TemplateRow | null;
  /** Where this person may keep a template: null = all sites, else a site id. */
  scopes: ReadonlyArray<string | null>;
  templates: readonly TemplateRow[];
  scopeName: (siteId: string | null) => string;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const labels = useWoLabels();
  const defs = useCustomFieldDefs().live("work_order");
  const draftProblemText = useDraftProblemText();
  const teams = useTeams();
  const siteOf = useSiteOf();
  const assets = useLive("asset");
  const customIds = useId();
  const ids = {
    name: useId(),
    scope: useId(),
    title: useId(),
    description: useId(),
    type: useId(),
    priority: useId(),
    category: useId(),
    procedure: useId(),
    team: useId(),
    asset: useId(),
    scan: useId(),
  };
  const firstScope = scopes.find((s) => s !== null) ?? null;
  const [values, setValues] = useState<TemplateFormValues>(() =>
    template ? formFromTemplate(template, defs) : emptyTemplateForm(firstScope, defs),
  );
  const [check, setCheck] = useState<TemplateFormCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const scope = values.site_id;
  const scopeOptions =
    template && !scopes.includes(template.site_id) ? [template.site_id, ...scopes] : scopes;
  const teamOptions = teamsInScope(teams.live, scope);
  const assetOptions = useMemo(
    () =>
      scope === null
        ? []
        : assets
            .filter((a) => a.fields.site_id === scope)
            .map((a) => ({ id: a.entity_id, label: assetLabel(a) }))
            .sort((a, b) => a.label.localeCompare(b.label)),
    [assets, scope],
  );
  const blockers = scopeBlockers(
    {
      procedure_id: values.procedure_id || null,
      team_id: values.team_id || null,
      asset_id: values.asset_id || null,
    },
    scope,
    siteOf,
  );
  const blockerName: Record<ScopeField, string> = {
    procedure_id: t`the procedure`,
    team_id: t`the team`,
    asset_id: t`the asset`,
  };
  const blockerText = blockers.map((b) => blockerName[b]).join(", ");

  const problemText = {
    empty: t`The name cannot be empty.`,
    too_long: t`At most ${WO_TEMPLATE_NAME_MAX} characters.`,
    taken: t`There is already a template with this name here.`,
    title_too_long: t`The title is at most 200 characters.`,
    estimate_invalid: t`Enter the estimate as h:mm or minutes, at most a week.`,
  };
  const problem = (key: "name" | "title" | "estimate") => {
    const p = check?.problems[key];
    return p ? problemText[p] : undefined;
  };
  const customProblem = (defId: string): string | undefined => {
    const p: DraftProblem | undefined = check?.custom[defId];
    return p ? draftProblemText(p) : undefined;
  };

  function set<K extends keyof TemplateFormValues>(key: K, value: TemplateFormValues[K]): void {
    setValues((v) => ({ ...v, [key]: value }));
    setCheck(null);
    setFailure(null);
  }

  function chooseScope(next: string | null): void {
    setValues((v) => {
      const out = { ...v, site_id: next };
      // What no longer fits the new scope leaves the form (the authority would refuse it).
      const off = new Set(
        scopeBlockers(
          {
            procedure_id: v.procedure_id || null,
            team_id: v.team_id || null,
            asset_id: v.asset_id || null,
          },
          next,
          siteOf,
        ),
      );
      if (off.has("procedure_id")) out.procedure_id = "";
      if (off.has("team_id")) out.team_id = "";
      if (off.has("asset_id") || next === null) out.asset_id = "";
      return out;
    });
    setCheck(null);
    setFailure(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const found = checkTemplateForm(values, {
      defs,
      templates,
      self: template?.id ?? null,
      ...(template ? { keep: template.custom_values } : {}),
    });
    setCheck(found);
    if (!found.payload) return;
    if (blockers.length > 0) {
      setFailure(t`Not available for this scope: ${blockerText}.`);
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      if (template === null) {
        // A create leaves the empty defaults out.
        const payload = Object.fromEntries(
          Object.entries(found.payload).filter(([, v]) => v !== null),
        );
        payload.site_id = found.payload.site_id ?? null;
        await sync.write({ entity: "work_order_template", kind: "create", payload });
      } else {
        const patch = templatePatch(templatePayloadOf(template), found.payload);
        if (Object.keys(patch).length > 0) {
          await sync.write({
            entity: "work_order_template",
            entity_id: template.id,
            kind: "update",
            payload: patch,
          });
        }
      }
      onDone();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="settings__form settings__panel"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={template ? t`Edit template` : t`New template`}
      data-testid="template-form"
    >
      <h2 className="settings__subtitle">{template ? t`Edit template` : t`New template`}</h2>
      <Field label={t`Name`} htmlFor={ids.name} error={problem("name")}>
        <Input
          id={ids.name}
          value={values.name}
          maxLength={WO_TEMPLATE_NAME_MAX}
          invalid={problem("name") !== undefined}
          disabled={busy}
          placeholder={t`e.g. Belt change`}
          data-testid="template-name"
          onChange={(e) => set("name", e.target.value)}
        />
      </Field>
      <Field
        label={t`Scope`}
        htmlFor={ids.scope}
        hint={t`A template of all sites names no asset, and only procedures and teams of all sites.`}
      >
        <Select
          id={ids.scope}
          value={scope ?? ORG}
          disabled={busy}
          data-testid="template-scope"
          onChange={(e) => chooseScope(e.target.value === ORG ? null : e.target.value)}
        >
          {scopeOptions.map((s) => (
            <option key={s ?? ORG} value={s ?? ORG}>
              {scopeName(s)}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Title`} htmlFor={ids.title} optional={t`optional`} error={problem("title")}>
        <Input
          id={ids.title}
          value={values.title}
          maxLength={200}
          disabled={busy}
          data-testid="template-title"
          onChange={(e) => set("title", e.target.value)}
        />
      </Field>
      <Field label={t`Description`} htmlFor={ids.description} optional={t`optional`}>
        <Textarea
          id={ids.description}
          value={values.description}
          rows={3}
          disabled={busy}
          onChange={(e) => set("description", e.target.value)}
        />
      </Field>
      <Field label={t`Type`} htmlFor={ids.type} optional={t`optional`}>
        <Select
          id={ids.type}
          value={values.type}
          disabled={busy}
          onChange={(e) => set("type", e.target.value as TemplateFormValues["type"])}
        >
          <option value="">{t`The form's default`}</option>
          {WO_TYPES.map((type) => (
            <option key={type} value={type}>
              {labels.type[type]}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Priority`} htmlFor={ids.priority} optional={t`optional`}>
        <Select
          id={ids.priority}
          value={values.priority}
          disabled={busy}
          data-testid="template-priority"
          onChange={(e) => set("priority", e.target.value as TemplateFormValues["priority"])}
        >
          <option value="">{t`The form's default`}</option>
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {labels.priority[p]}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Category`} htmlFor={ids.category} optional={t`optional`}>
        <CategorySelect
          id={ids.category}
          scope="work_order"
          value={values.category_id}
          onChange={(v) => set("category_id", v)}
          disabled={busy}
        />
      </Field>
      <ProcedurePicker
        id={ids.procedure}
        siteId={scope ?? ""}
        value={values.procedure_id}
        onChange={(v) => set("procedure_id", v)}
        disabled={busy}
        hint={t`A new work order copies its current checklist.`}
      />
      <EstimateField
        value={values.estimate}
        onChange={(v) => set("estimate", v)}
        error={problem("estimate")}
        disabled={busy}
      />
      <Field label={t`Team`} htmlFor={ids.team} optional={t`optional`}>
        <Select
          id={ids.team}
          value={values.team_id}
          disabled={busy}
          onChange={(e) => set("team_id", e.target.value)}
        >
          <option value="">{t`No team`}</option>
          {values.team_id !== "" && !teamOptions.some((x) => x.id === values.team_id) ? (
            <option value={values.team_id}>{t`Unknown team`}</option>
          ) : null}
          {teamOptions.map((team) => (
            <option key={team.id} value={team.id}>
              {team.name}
            </option>
          ))}
        </Select>
      </Field>
      {scope !== null ? (
        <Field label={t`Asset`} htmlFor={ids.asset} optional={t`optional`}>
          <Select
            id={ids.asset}
            value={values.asset_id}
            disabled={busy}
            onChange={(e) => set("asset_id", e.target.value)}
          >
            <option value="">{t`No asset`}</option>
            {values.asset_id !== "" && !assetOptions.some((a) => a.id === values.asset_id) ? (
              <option value={values.asset_id}>{t`Unknown asset`}</option>
            ) : null}
            {assetOptions.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      {/* Contracts §96.4: the label scan a work order made from it asks for (§89). */}
      <Field
        label={t`Scan at the machine`}
        htmlFor={ids.scan}
        hint={t`Start and Done wait for a scan of the machine's label.`}
      >
        <RequireScanSelect
          id={ids.scan}
          value={values.require_scan}
          onChange={(v) => set("require_scan", v)}
          disabled={busy}
        />
      </Field>
      {defs.map((def) => (
        <Field
          key={def.id}
          label={def.label}
          htmlFor={`${customIds}-${def.id}`}
          optional={t`optional`}
          error={customProblem(def.id)}
        >
          <CustomFieldInput
            id={`${customIds}-${def.id}`}
            def={def}
            draft={values.custom[def.id] ?? ""}
            disabled={busy}
            invalid={customProblem(def.id) !== undefined}
            onChange={(draft: CustomDraft) => set("custom", { ...values.custom, [def.id]: draft })}
          />
        </Field>
      ))}
      {failure ? (
        <p className="ui-field__error" role="alert">
          <Trans>The template could not be saved: {failure}</Trans>
        </p>
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy} data-testid="template-save">
          {template ? t`Save template` : t`Add template`}
        </Button>
        <Button disabled={busy} onClick={onDone}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}
