// `/work-orders/new` and `/work-orders/:id/edit` (plan 4.2, 5.10; contracts §20): one form for
// both. Create = one `work_order` create through `useSync().write` with `status: "open"`, then
// the work order's page (the number reads "pending" until the authority's receipt brings it);
// `?asset=<id>` preselects the asset (the asset page links here); `?from=<id>` makes a follow-up
// of that work order (contracts §45): its site, asset, category and priority are prefilled and
// the create carries `source_work_order_id`. Edit = one update op with only
// the changed fields; the status moves only through the action bar of the page. Who may do
// either is the permission matrix (`canWrite`), repeated here so the screen never offers what
// the server refuses. The organization's custom fields (contracts §41) follow the built-in ones:
// on a create their values are written right after the work order, on an edit only the changed
// ones (a create for the first value, a patch of `value` afterwards). Contracts §53: a new work
// order may take a **Procedure** (active ones of its site and the org-wide ones); its copy travels
// in the create op as `checklist_snapshot`. Contracts §62 (rounds): "Assets" adds the round's other
// assets after the main one, in order (`RoundAssetsField.tsx`) — on a create and while the work
// order is open; the work order and its `work_order_asset` rows go in one `writeMany`.
// Contracts §77.2: a new work order may start **From template…** (`TemplatePicker.tsx`): the
// fields nobody typed take the template's values (`wo-form-template.ts`), and the create records
// `template_id`; nothing else links the work order to the template.
// Contracts §166.7: `?remark=<id>` makes the work order from an operator's remark («Make a work
// order» on the remark's page and on the machine's landing): the site, machine, title and text are
// prefilled — for a floor-only remark the machine alone, the title «From a floor remark» and the
// managers' hint — and the save is the Accept path's one `writeMany` (the create naming
// `source_request_id`, the remark `accepted` with the work order, the machine's stops linked to the
// request given the work order).
// Contracts §154: on a create, a machine fixed lately shows `RepeatNotice` under the asset, and
// **Same as last time** copies the earlier fix — its estimate into the form, its codes and cause
// into the create, the parts it used as reservations, and a `related` link to it — in the one
// `writeMany` of the save.

import { Trans, useLingui } from "@lingui/react/macro";
import { PRIORITIES, roleAtLeast, WO_TYPES } from "@lkup/schema";
import { type EditableState, type LocalWrite, ulid } from "@lkup/sync";
import { Button, EmptyState, Field, Input, PageHeader, Select, Textarea } from "@lkup/ui";
import { type FormEvent, type ReactNode, useId, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { CustomFieldInput } from "../components/CustomFieldInput.tsx";
import { EstimateField } from "../components/EstimateField.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { ProcedurePicker } from "../components/ProcedurePicker.tsx";
import { RepeatNotice, useRepeatCopier, useRepeatSummary } from "../components/RepeatNotice.tsx";
import { RoundAssetsField } from "../components/RoundAssetsField.tsx";
import { RequireScanSelect } from "../components/ScanConfirm.tsx";
import { AssignWarnings, RequiredSkillsField } from "../components/SkillsField.tsx";
import { TemplatePicker } from "../components/TemplatePicker.tsx";
import { CategorySelect, useCategories } from "../lib/categories.tsx";
import {
  type CustomDraft,
  type CustomFieldDef,
  type DraftProblem,
  draftsOf,
  draftWrites,
} from "../lib/custom-fields.ts";
import { useCustomFieldDefs, useCustomValues, useDraftProblemText } from "../lib/custom-fields.tsx";
import { acceptPatches } from "../lib/downtime.ts";
import { useDowntimeEvents } from "../lib/downtime-hooks.ts";
import { useModuleEnabled } from "../lib/modules.ts";
import { procedureCopy, procedureFits } from "../lib/procedures.ts";
import {
  isFloorOnlyState,
  mayMakeWorkOrder,
  remarksListPath,
  remarkWorkOrderValues,
} from "../lib/remarks.ts";
import { type RepeatCopy, repeatPayload, repeatRiders } from "../lib/repeat.ts";
import { cleanRound, listedAssetIds, roundWrites } from "../lib/rounds.ts";
import { type SkillData, skillsFromText, skillsText, useSkills } from "../lib/skills.ts";
import { teamFits, teamsInScope, useTeams } from "../lib/teams.ts";
import { estimateText } from "../lib/timer.ts";
import {
  checkWoForm,
  createPayload,
  DESCRIPTION_MAX,
  emptyWoForm,
  endOfDayMs,
  formFromRecord,
  patchFor,
  safeZone,
  schemaProblem,
  TITLE_MAX,
  type WoFormErrors,
  type WoFormProblem,
  type WoFormValues,
} from "../lib/wo-form.ts";
import { fillFromTemplate, type TemplateDrop } from "../lib/wo-form-template.ts";
import {
  childProblem,
  childWorkOrderWrites,
  mayLinkFrom,
  useLinkLines,
  useLinkProblemWords,
} from "../lib/wo-links.ts";
import type { TemplateRow } from "../lib/wo-templates.ts";
import {
  assetLabel,
  isPriority,
  mayCreateWorkOrder,
  mayUpdateWorkOrder,
  useWoLabels,
  workOrderSites,
} from "../lib/work-orders.tsx";
import { useCrumbs } from "../shell/crumbs.tsx";
import { useSync } from "../sync/context.tsx";
import {
  fieldString,
  useActor,
  useLive,
  useRecord,
  useReplica,
  useRoleAt,
  useStore,
} from "../sync/replica.ts";

/** More assets than this and the pick gets a search box. */
const SEARCH_FROM = 8;

interface Option {
  id: string;
  label: string;
  site: string | null;
}

function byLabel(a: Option, b: Option): number {
  return a.label.localeCompare(b.label);
}

/** What the form picks from, all read from the replica's view. */
function usePickLists(siteIds: readonly string[]) {
  const sites = useLive("site");
  const assets = useLive("asset");
  const people = useLive("person");
  const memberships = useLive("membership");
  return useMemo(() => {
    const siteOptions: Option[] = sites
      .filter((s) => siteIds.includes(s.entity_id))
      .map((s) => ({
        id: s.entity_id,
        label: fieldString(s, "name") ?? s.entity_id,
        site: s.entity_id,
      }))
      .sort(byLabel);
    const zones = new Map<string, string>();
    for (const s of sites) zones.set(s.entity_id, safeZone(fieldString(s, "timezone")));
    const assetOptions: Option[] = assets
      .filter((a) => siteIds.includes(fieldString(a, "site_id") ?? ""))
      .map((a) => ({ id: a.entity_id, label: assetLabel(a), site: fieldString(a, "site_id") }))
      .sort(byLabel);
    const assetSearch = new Map<string, string>();
    for (const a of assets) {
      assetSearch.set(
        a.entity_id,
        ["code", "name", "serial", "model"]
          .map((k) => fieldString(a, k) ?? "")
          .join(" ")
          .toLowerCase(),
      );
    }
    const names = new Map<string, string>();
    for (const p of people) names.set(p.entity_id, fieldString(p, "name") ?? p.entity_id);
    /** Site id → people with a live membership there (live people only). */
    const members = new Map<string, Option[]>();
    for (const m of memberships) {
      const site = fieldString(m, "site_id");
      const person = fieldString(m, "person_id");
      if (!site || !person || !names.has(person)) continue;
      const list = members.get(site) ?? [];
      if (!list.some((o) => o.id === person)) {
        list.push({ id: person, label: names.get(person) ?? person, site });
      }
      members.set(site, list);
    }
    for (const list of members.values()) list.sort(byLabel);
    return { siteOptions, zones, assetOptions, assetSearch, members };
  }, [sites, assets, people, memberships, siteIds]);
}

type Lists = ReturnType<typeof usePickLists>;

/** Wording of the form's own checks. */
function useProblemText(): (problem: WoFormProblem) => string {
  const { t } = useLingui();
  const text: Record<WoFormProblem, string> = {
    title_required: t`Give the work order a title.`,
    title_too_long: t`The title is at most ${TITLE_MAX} characters.`,
    description_too_long: t`The description is at most ${DESCRIPTION_MAX} characters.`,
    site_required: t`Choose a site.`,
    due_invalid: t`Enter a valid date.`,
    estimate_invalid: t`Enter the estimate as h:mm or minutes, at most a week.`,
  };
  return (problem) => text[problem];
}

function Waiting({ children }: { children: ReactNode }) {
  return (
    <p className="shell-note ui-muted" aria-live="polite">
      {children}
    </p>
  );
}

// ----- /work-orders/new -----

export function WorkOrderNewPage() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  // Contracts §68.2: only the sites where the person may create a work order.
  const creatable = useMemo(() => workOrderSites(actor), [actor]);
  const [params] = useSearchParams();
  const assetParam = params.get("asset") ?? "";
  const fromParam = params.get("from") ?? "";
  const parentParam = params.get("parent") ?? "";
  const remarkParam = params.get("remark") ?? "";
  if (!sync.ready) {
    return <OpeningDatabase />;
  }
  if (actor === null && sync.state.lastSyncAt === null && !sync.state.lastError) {
    return (
      <Waiting>
        <Trans>Waiting for the first sync…</Trans>
      </Waiting>
    );
  }
  if (!mayCreateWorkOrder(actor)) {
    const report = assetParam
      ? `/requests/new?asset=${encodeURIComponent(assetParam)}`
      : "/requests/new";
    return (
      <>
        <PageHeader title={t`New work order`} />
        <EmptyState
          title={<Trans>Technicians and up create work orders</Trans>}
          description={
            <Trans>Report the problem instead: a manager turns it into a work order.</Trans>
          }
          action={
            <Link to={report} className="ui-btn ui-btn--primary">
              {t`Report a problem`}
            </Link>
          }
        />
      </>
    );
  }
  if (remarkParam) return <NewFromRemark siteIds={creatable} remarkId={remarkParam} />;
  return (
    <NewWorkOrder
      siteIds={creatable}
      assetParam={assetParam}
      fromParam={fromParam}
      parentParam={parentParam}
      remarkId=""
    />
  );
}

/**
 * The gate of `?remark=<id>` (contracts §166.7): the form opens only on a remark this device holds,
 * still `new`, that the person may answer with a work order. Once it has opened it stays: the save
 * itself turns the remark `accepted`, and the form must not turn into a refusal under its own write.
 */
function NewFromRemark({ siteIds, remarkId }: { siteIds: readonly string[]; remarkId: string }) {
  const { t } = useLingui();
  const actor = useActor();
  const remark = useRecord("request", remarkId);
  const assets = useLive("asset");
  const opened = useRef(false);
  const here = remark !== undefined && remark.fields.deleted_at == null;
  const asset = here
    ? assets.find((a) => a.entity_id === fieldString(remark, "asset_id"))
    : undefined;
  if (
    here &&
    mayMakeWorkOrder(actor, remark, asset !== undefined && asset.fields.deleted_at == null)
  ) {
    opened.current = true;
  }
  if (opened.current) {
    return (
      <NewWorkOrder
        siteIds={siteIds}
        assetParam=""
        fromParam=""
        parentParam=""
        remarkId={remarkId}
      />
    );
  }
  return (
    <>
      <PageHeader title={t`New work order`} />
      <EmptyState
        title={
          here ? (
            <Trans>You cannot make a work order from this remark</Trans>
          ) : (
            <Trans>Remark not found</Trans>
          )
        }
        description={
          here ? (
            <Trans>It may have been answered already, or it is not yours to answer.</Trans>
          ) : (
            <Trans>It may not have reached this device yet. Sync and try again.</Trans>
          )
        }
        action={
          <Link
            to={here ? `/requests/${remarkId}` : remarksListPath()}
            className="ui-btn ui-btn--secondary"
          >
            {here ? t`Open the remark` : t`Remarks`}
          </Link>
        }
      />
    </>
  );
}

/** The form's starting values for a follow-up (contracts §45): what the source work order has. */
function followUpValues(source: EditableState | undefined, assetParam: string): WoFormValues {
  const values = { ...emptyWoForm(), asset_id: assetParam };
  if (!source) return values;
  const priority = fieldString(source, "priority");
  return {
    ...values,
    site_id: fieldString(source, "site_id") ?? "",
    asset_id: assetParam || (fieldString(source, "asset_id") ?? ""),
    category_id: fieldString(source, "category_id") ?? "",
    priority: isPriority(priority) ? priority : values.priority,
  };
}

function NewWorkOrder({
  siteIds,
  assetParam,
  fromParam,
  parentParam,
  remarkId,
}: {
  siteIds: readonly string[];
  assetParam: string;
  /** The work order this one follows (`?from=`), or `""`. */
  fromParam: string;
  /** The work order this one is a child of (`?parent=`, contracts §97), or `""`. */
  parentParam: string;
  /** The remark this one is made from (`?remark=`, contracts §166.7), or `""`. */
  remarkId: string;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const navigate = useNavigate();
  const lists = usePickLists(siteIds);
  const linkProblemWords = useLinkProblemWords();
  const defs = useCustomFieldDefs().live("work_order");
  const prefillId = parentParam || fromParam;
  const source = useRecord("work_order", prefillId || undefined);
  const lines = useLinkLines();
  const procedures = useLive("procedure");
  // Contracts §166.7: the remark this work order answers (the gate has seen it on this device).
  const remark = useRecord("request", remarkId || undefined);
  const downtime = useDowntimeEvents();
  const actor = useActor();
  const [initial] = useState<WoFormValues>(() => {
    if (remarkId && remark) {
      const from = remarkWorkOrderValues(remark, t`From a floor remark`);
      return {
        ...emptyWoForm(),
        ...from,
        title: from.title.slice(0, TITLE_MAX),
        description: from.description.slice(0, DESCRIPTION_MAX),
      };
    }
    return prefillId
      ? followUpValues(source, assetParam)
      : { ...emptyWoForm(), asset_id: assetParam };
  });
  const floorOnly = remark !== undefined && isFloorOnlyState(remark);
  // Contracts §182.2: a form opened from a remark leads up to it (Requests › the remark), one opened
  // as a follow-up or a child up to its source work order (Work orders › WO-12); a plain new work
  // order leads up to Work orders, the route's own parent.
  useCrumbs(
    remarkId
      ? [
          { label: t`Requests`, to: "/requests" },
          { label: t`Remark`, to: `/requests/${remarkId}` },
        ]
      : prefillId
        ? [
            { label: t`Work orders`, to: "/work-orders" },
            {
              label: (source && fieldString(source, "number")) || t`Work order`,
              to: `/work-orders/${prefillId}`,
            },
          ]
        : null,
  );

  async function submit(
    values: WoFormValues,
    custom: Record<string, CustomDraft>,
    round: readonly string[],
    templateId: string | null,
    repeat: RepeatCopy | null,
  ): Promise<void> {
    const zone = lists.zones.get(values.site_id) ?? "UTC";
    const payload = createPayload(values, zone);
    // Contracts §154: the earlier fix's codes and cause ride the create (the estimate is the form's).
    if (repeat) Object.assign(payload, repeatPayload(repeat));
    // Contracts §45: the follow-up names its source; the page shows "From work order".
    if (fromParam && !parentParam) payload.source_work_order_id = fromParam;
    // Contracts §166.7: the work order names the remark it answers (as Accept does, §22).
    if (remarkId) {
      if (!remark || (fieldString(remark, "status") ?? "new") !== "new") {
        throw new Error(t`This remark was answered meanwhile. Open it to see how.`);
      }
      payload.source_request_id = remarkId;
    }
    // Contracts §77.2: the template it was made from, for reports (read-only afterwards).
    if (templateId) payload.template_id = templateId;
    // Contracts §53: the procedure's copy rides the create op.
    if (values.procedure_id !== "") {
      const procedure = procedures.find((p) => p.entity_id === values.procedure_id);
      const copy = procedure ? procedureCopy(procedure) : null;
      if (copy) payload.checklist_snapshot = copy;
      else delete payload.procedure_id;
    }
    const problem = schemaProblem("create", payload);
    if (problem) throw new Error(problem);
    // Contracts §62: a round's other assets ride with the create, in one `writeMany`.
    const create: LocalWrite = { entity: "work_order", kind: "create", payload };
    // Contracts §154: the `related` link to the earlier fix and the parts it used ride with the
    // create (the work order's id fixed up front), after a round's rows.
    const repeatRows = (id: string): LocalWrite[] =>
      repeat ? repeatRiders({ newId: id, siteId: values.site_id, copy: repeat }) : [];
    // Contracts §166.7: the Accept path's tail — the remark `accepted` with the work order and the
    // person's stamp, then the machine's ongoing stops linked to the request get the work order.
    const remarkRows = (id: string): LocalWrite[] =>
      remarkId
        ? [
            {
              entity: "request",
              entity_id: remarkId,
              kind: "update",
              payload: {
                status: "accepted",
                work_order_id: id,
                triaged_by: sync.personId,
                triaged_at: Date.now(),
              },
            },
            ...acceptPatches(downtime, actor, remarkId, id).map(
              (p): LocalWrite => ({
                entity: "downtime_event",
                entity_id: p.id,
                kind: "update",
                payload: { ...p.patch },
              }),
            ),
          ]
        : [];
    // Contracts §97: a child is written with its `parent_of` row, in one `writeMany`.
    const op =
      parentParam && source
        ? await (async () => {
            const id = ulid(Date.now());
            const refused = childProblem({
              lines,
              parent: source,
              childId: id,
              childSite: values.site_id,
            });
            if (refused) throw new Error(linkProblemWords(refused));
            const rider =
              round.length === 0
                ? []
                : roundWrites([], { id, site_id: values.site_id }, round).after;
            const [first] = await sync.writeMany([
              ...childWorkOrderWrites({ parent: source, childId: id, create, rider }),
              ...repeatRows(id),
              ...remarkRows(id),
            ]);
            if (!first) throw new Error("the work order was not written");
            return first;
          })()
        : round.length === 0 && !repeat && !remarkId
          ? await sync.write(create)
          : await (async () => {
              const id = ulid(Date.now());
              const rows =
                round.length === 0
                  ? []
                  : roundWrites([], { id, site_id: values.site_id }, round).after;
              const [first] = await sync.writeMany([
                { ...create, entity_id: id },
                ...rows,
                ...repeatRows(id),
                ...remarkRows(id),
              ]);
              if (!first) throw new Error("the work order was not written");
              return first;
            })();
    // Contracts §41: the custom values right after the work order, one op each.
    const { writes } = draftWrites(
      { entity: "work_order", id: op.entity_id, site_id: values.site_id },
      defs,
      new Map(),
      custom,
    );
    for (const write of writes) await sync.write(write);
    navigate(`/work-orders/${op.entity_id}`);
  }

  const sourceNumber = source ? (fieldString(source, "number") ?? t`Number pending`) : null;
  const remarkNumber = remark ? (fieldString(remark, "number") ?? t`Number pending`) : null;
  return (
    <>
      <PageHeader
        title={
          parentParam
            ? t`New child work order`
            : fromParam
              ? t`New follow-up work order`
              : t`New work order`
        }
        label={
          prefillId ? (
            <span className="ui-mono wo__number" data-testid="wo-form-source">
              {sourceNumber ?? prefillId}
            </span>
          ) : remarkNumber ? (
            <span className="ui-mono wo__number" data-testid="wo-form-remark">
              {remarkNumber}
            </span>
          ) : undefined
        }
      />
      {remarkId && floorOnly ? (
        <p className="ui-muted" data-testid="wo-form-floor-hint">
          {t`Managers read this work order: only what you write or say here goes into it.`}
        </p>
      ) : null}
      {/* Contracts §182.8: a fact about the new work order, not a way back (the shell has that). */}
      {!remarkId && prefillId && source ? (
        <p className="ui-muted settings__note" data-testid="wo-form-link">
          <Link to={`/work-orders/${prefillId}`}>
            {parentParam ? (
              <Trans>
                Child of {sourceNumber} · {fieldString(source, "title")}
              </Trans>
            ) : (
              <Trans>
                Follow-up of {sourceNumber} · {fieldString(source, "title")}
              </Trans>
            )}
          </Link>
        </p>
      ) : null}
      <WorkOrderForm
        lists={lists}
        initial={initial}
        defs={defs}
        initialCustom={draftsOf(defs, new Map())}
        submitLabel={t`Create work order`}
        cancelTo={
          remarkId
            ? `/requests/${remarkId}`
            : prefillId
              ? `/work-orders/${prefillId}`
              : "/work-orders"
        }
        onSubmit={submit}
        withProcedure
        withTemplate
        withRepeat
        initialRound={[]}
      />
    </>
  );
}

// ----- /work-orders/:id/edit -----

export function WorkOrderEditPage() {
  const { t } = useLingui();
  const { id = "" } = useParams();
  const sync = useSync();
  const wo = useRecord("work_order", id);
  if (!wo) {
    if (!sync.ready) {
      return <OpeningDatabase />;
    }
    return (
      <>
        <PageHeader title={t`Edit work order`} />
        <EmptyState
          title={<Trans>Work order not found</Trans>}
          description={
            <Trans>
              It may belong to another site, or it has not reached this device yet. Sync and try
              again.
            </Trans>
          }
          action={
            <Link to="/work-orders" className="ui-btn ui-btn--secondary">
              {t`Back to work orders`}
            </Link>
          }
        />
      </>
    );
  }
  return <EditWorkOrder wo={wo} />;
}

function EditWorkOrder({ wo }: { wo: EditableState }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const navigate = useNavigate();
  const id = wo.entity_id;
  const woSite = fieldString(wo, "site_id") ?? "";
  const siteIds = useMemo(
    () => (actor ? [...new Set([...actor.site_ids, woSite])] : [woSite]),
    [actor, woSite],
  );
  const lists = usePickLists(siteIds);
  const zoneAtOpen = lists.zones.get(woSite) ?? "UTC";
  const [before] = useState<WoFormValues>(() => formFromRecord(wo.fields, zoneAtOpen));
  const defs = useCustomFieldDefs().live("work_order");
  const customValues = useCustomValues("work_order", id);
  const [customBefore] = useState(() => draftsOf(defs, customValues));
  const back = `/work-orders/${id}`;
  const number = fieldString(wo, "number");
  // Contracts §182.2: the edit form leads up to the work order (Work orders › WO-122).
  useCrumbs([
    { label: t`Work orders`, to: "/work-orders" },
    { label: number ?? t`Work order`, to: back },
  ]);
  // Contracts §62: the round's list while the work order is open (a finished one's stays).
  const roundRows = useReplica("work_order_asset");
  const [roundBefore] = useState(() => listedAssetIds(roundRows, id));
  const status = fieldString(wo, "status") ?? "open";
  const roundOpen = status !== "done" && status !== "closed";
  // The matrix on an edit of the text fields: operators may only move status and close-out fields.
  const mayEdit = mayUpdateWorkOrder(actor, wo.fields, { title: before.title });

  async function submit(
    values: WoFormValues,
    custom: Record<string, CustomDraft>,
    round: readonly string[],
  ): Promise<void> {
    const zone = lists.zones.get(values.site_id) ?? "UTC";
    const patch = patchFor(before, values, zone);
    const rounds = roundOpen
      ? roundWrites(roundRows, { id, site_id: values.site_id }, round)
      : { before: [], after: [] };
    const roundChanged = rounds.before.length + rounds.after.length > 0;
    // Contracts §41: only the custom fields whose draft changed since the form opened.
    const changed: Record<string, CustomDraft> = {};
    for (const [defId, draft] of Object.entries(custom)) {
      if (draft !== customBefore[defId]) changed[defId] = draft;
    }
    const { writes } = draftWrites(
      { entity: "work_order", id, site_id: woSite },
      defs,
      customValues,
      changed,
    );
    if (Object.keys(patch).length === 0 && writes.length === 0 && !roundChanged) {
      navigate(back);
      return;
    }
    const update: LocalWrite[] = [];
    if (Object.keys(patch).length > 0) {
      if (!mayUpdateWorkOrder(actor, wo.fields, patch)) throw new Error("not_allowed");
      const problem = schemaProblem("update", patch);
      if (problem) throw new Error(problem);
      update.push({ entity: "work_order", entity_id: id, kind: "update", payload: patch });
    }
    if (roundChanged) {
      // Removed assets first: the new main asset may be one of them (the authority's
      // `round_asset_invalid: main`); new and moved ones after the work order's own change.
      await sync.writeMany([...rounds.before, ...update, ...rounds.after]);
    } else if (update[0]) {
      await sync.write(update[0]);
    }
    for (const write of writes) await sync.write(write);
    navigate(back);
  }

  return (
    <>
      <PageHeader
        title={t`Edit work order`}
        label={<span className="ui-mono wo__number">{number ?? t`Number pending`}</span>}
      />
      {mayEdit ? (
        <WorkOrderForm
          lists={lists}
          initial={before}
          defs={defs}
          initialCustom={customBefore}
          submitLabel={t`Save changes`}
          cancelTo={back}
          onSubmit={submit}
          scheduleId={fieldString(wo, "source_pm_id")}
          workOrderId={wo.entity_id}
          initialRound={roundOpen ? roundBefore : undefined}
        />
      ) : (
        <EmptyState
          title={<Trans>You cannot edit this work order</Trans>}
          description={
            <Trans>Technicians and up edit work orders; you can still move its status.</Trans>
          }
        />
      )}
    </>
  );
}

// ----- the form -----

function WorkOrderForm({
  lists,
  initial,
  defs,
  initialCustom,
  submitLabel,
  cancelTo,
  onSubmit,
  withProcedure = false,
  withTemplate = false,
  withRepeat = false,
  scheduleId = null,
  workOrderId = null,
  initialRound,
}: {
  lists: Lists;
  initial: WoFormValues;
  /** The organization's work-order custom fields (contracts §41), after the built-in ones. */
  defs: readonly CustomFieldDef[];
  initialCustom: Record<string, CustomDraft>;
  submitLabel: string;
  cancelTo: string;
  onSubmit: (
    values: WoFormValues,
    custom: Record<string, CustomDraft>,
    round: readonly string[],
    /** Contracts §77.2: the template the form was filled from, in scope of the site; or null. */
    templateId: string | null,
    /** Contracts §154: what «Same as last time» copied for the asset on the form; or null. */
    repeat: RepeatCopy | null,
  ) => Promise<void>;
  /** A create offers the **Procedure** pick (contracts §53). */
  withProcedure?: boolean;
  /** A create offers **From template…** (contracts §77.2). */
  withTemplate?: boolean;
  /** A create offers **Same as last time** when the machine was fixed lately (contracts §154). */
  withRepeat?: boolean;
  /** The schedule an existing work order came from: the estimate's suggestion (contracts §64). */
  scheduleId?: string | null;
  /** Contracts §74.3: the work order being edited (left out of «Typical»); null for a new one. */
  workOrderId?: string | null;
  /** Contracts §62: the round's other assets; undefined = no "Assets" field (a finished one). */
  initialRound?: readonly string[];
}) {
  const { t } = useLingui();
  const labels = useWoLabels();
  const problemText = useProblemText();
  const draftProblemText = useDraftProblemText();
  const customIds = useId();
  const [custom, setCustom] = useState<Record<string, CustomDraft>>(initialCustom);
  const [customErrors, setCustomErrors] = useState<Record<string, DraftProblem>>({});
  const customErrorText = (id: string): string | undefined => {
    const problem = customErrors[id];
    return problem ? draftProblemText(problem) : undefined;
  };
  const ids = {
    title: useId(),
    description: useId(),
    search: useId(),
    asset: useId(),
    site: useId(),
    type: useId(),
    priority: useId(),
    assignee: useId(),
    due: useId(),
    category: useId(),
    procedure: useId(),
    team: useId(),
    scan: useId(),
  };
  const [values, setValues] = useState<WoFormValues>(initial);
  const [round, setRound] = useState<string[]>(() => [...(initialRound ?? [])]);
  const categories = useCategories();
  const teams = useTeams();
  const teamsOn = useModuleEnabled("teams");
  const skills = useSkills();
  const procedures = useLive("procedure");
  // Contracts §77.2: what the person typed or picked themselves (a template never overwrites it),
  // the template the form was filled from and what it could not fill here.
  const [typed, setTyped] = useState<ReadonlySet<keyof WoFormValues>>(() => new Set());
  const [customTyped, setCustomTyped] = useState<ReadonlySet<string>>(() => new Set());
  const [template, setTemplate] = useState<TemplateRow | null>(null);
  const [dropped, setDropped] = useState<TemplateDrop[]>([]);
  // Contracts §154: what «Same as last time» copied, and the estimate text it replaced.
  const [copy, setCopy] = useState<RepeatCopy | null>(null);
  const [estimateBefore, setEstimateBefore] = useState("");
  const mark = (key: keyof WoFormValues) =>
    setTyped((s) => (s.has(key) ? s : new Set([...s, key])));
  const [query, setQuery] = useState("");
  const [errors, setErrors] = useState<WoFormErrors>({});
  const [assetError, setAssetError] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const { siteOptions, assetOptions, assetSearch, members, zones } = lists;
  const assetSite = (assetId: string) => assetOptions.find((a) => a.id === assetId)?.site ?? null;
  // The site: what the person chose, else the asset's, else their first (contracts §20).
  const siteId = values.site_id || assetSite(values.asset_id) || siteOptions[0]?.id || "";
  const roleHere = useRoleAt(siteId);
  const mayAskScan = roleAtLeast(roleHere, "manager");
  const people = members.get(siteId) ?? [];
  const zone = zones.get(siteId) ?? "UTC";
  const needle = query.trim().toLowerCase();
  const shownAssets = assetOptions.filter(
    (a) =>
      a.id === values.asset_id || needle === "" || (assetSearch.get(a.id) ?? "").includes(needle),
  );
  const unknownAsset =
    values.asset_id !== "" && !assetOptions.some((a) => a.id === values.asset_id);
  const unknownAssignee =
    values.assignee_id !== "" && !people.some((p) => p.id === values.assignee_id);
  // Contracts §69.2: the live teams of the organization and of the site; a team the work order
  // already has but that no longer fits (deleted, or of another site) stays as its own option.
  const teamOptions = teamsInScope(teams.live, siteId);
  const keptTeam =
    values.team_id !== "" && !teamOptions.some((team) => team.id === values.team_id)
      ? (teams.byId.get(values.team_id) ?? null)
      : null;
  const teamName = keptTeam?.name ?? "";

  // A copy belongs to the machine it was made on: another asset drops it.
  const activeCopy = copy !== null && copy.asset_id === values.asset_id ? copy : null;

  function copyLast(made: RepeatCopy): void {
    setEstimateBefore(values.estimate);
    setCopy(made);
    if (made.estimate_min !== null) set("estimate", estimateText(made.estimate_min));
  }

  function undoCopy(): void {
    // The estimate goes back only if nobody edited it since the copy wrote it.
    if (
      activeCopy?.estimate_min != null &&
      values.estimate === estimateText(activeCopy.estimate_min)
    ) {
      set("estimate", estimateBefore);
    }
    setCopy(null);
  }

  function set<K extends keyof WoFormValues>(key: K, value: WoFormValues[K]): void {
    mark(key);
    setValues((v) => ({ ...v, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined }));
    setFailure(null);
  }

  function chooseAsset(assetId: string): void {
    setAssetError(false);
    mark("asset_id");
    const site = assetSite(assetId);
    if (site && site !== siteId && template?.site_id != null && template.site_id !== site) {
      setTemplate(null);
      setDropped([]);
    }
    // Contracts §62: the main asset leaves the round's list; another site's assets leave it too.
    setRound((r) => cleanRound(r, assetId, (a) => !site || assetSite(a) === site));
    setValues((v) => {
      const next = { ...v, asset_id: assetId };
      if (site && site !== siteId) {
        next.site_id = site;
        if (!(members.get(site) ?? []).some((p) => p.id === v.assignee_id)) next.assignee_id = "";
        if (!teamFits(teams, v.team_id || null, site)) next.team_id = "";
        next.required_skills = skillsForSite(skills, v.required_skills, site);
      }
      return next;
    });
    setFailure(null);
  }

  /**
   * Contracts §65.3: a category with a responsible person fills an empty assignee with them (when
   * they work on the site); a chosen assignee stays.
   */
  function chooseCategory(categoryId: string): void {
    mark("category_id");
    const responsible = categories.byId.get(categoryId)?.responsible_id ?? null;
    setValues((v) => {
      const next = { ...v, category_id: categoryId };
      if (v.assignee_id === "" && responsible && people.some((p) => p.id === responsible)) {
        next.assignee_id = responsible;
      }
      return next;
    });
    setErrors((e) => ({ ...e, category_id: undefined }));
    setFailure(null);
  }

  function chooseSite(site: string): void {
    mark("site_id");
    // Contracts §77.2: a site's template does not follow the work order to another site.
    if (template?.site_id != null && template.site_id !== site) {
      setTemplate(null);
      setDropped([]);
    }
    setRound((r) => cleanRound(r, values.asset_id, (a) => assetSite(a) === site));
    setValues((v) => {
      const next = { ...v, site_id: site };
      if (v.asset_id && assetSite(v.asset_id) !== site) next.asset_id = "";
      if (!(members.get(site) ?? []).some((p) => p.id === v.assignee_id)) next.assignee_id = "";
      if (!teamFits(teams, v.team_id || null, site)) next.team_id = "";
      next.required_skills = skillsForSite(skills, v.required_skills, site);
      return next;
    });
    setErrors((e) => ({ ...e, site_id: undefined }));
    setFailure(null);
  }

  /** Contracts §77.2: fill the fields nobody typed from `tpl` (the form's site stays). */
  function pickTemplate(tpl: TemplateRow): void {
    const fill = fillFromTemplate(
      tpl,
      { values, initial, typed, custom, customInitial: initialCustom, customTyped },
      {
        defs,
        procedureFits: (id) => {
          const p = procedures.find((x) => x.entity_id === id);
          return p !== undefined && procedureFits(p.fields, siteId);
        },
        teamFits: (id) => teamFits(teams, id, siteId),
        categoryFits: (id) => categories.live("work_order").some((c) => c.id === id),
        assetFits: (id) => assetOptions.some((a) => a.id === id && a.site === siteId),
        mayAskScan,
      },
    );
    const next = { ...fill.values, site_id: values.site_id };
    setValues(next);
    setCustom(fill.custom);
    setCustomErrors({});
    setErrors({});
    setAssetError(false);
    setFailure(null);
    if (next.asset_id !== values.asset_id) {
      setRound((r) => cleanRound(r, next.asset_id, (a) => assetSite(a) === siteId));
    }
    setTemplate(tpl);
    setDropped(fill.dropped);
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const final: WoFormValues = { ...values, site_id: siteId };
    const found = checkWoForm(final);
    const badAsset = unknownAsset;
    const badCustom = draftWrites(
      { entity: "work_order", id: "", site_id: siteId },
      defs,
      new Map(),
      custom,
    ).problems;
    setErrors(found);
    setAssetError(badAsset);
    setCustomErrors(badCustom);
    if (Object.keys(found).length > 0 || badAsset || Object.keys(badCustom).length > 0) return;
    setBusy(true);
    setFailure(null);
    try {
      // Contracts §62: a round needs its main asset; without one the list is not written.
      const templateId =
        template && (template.site_id === null || template.site_id === siteId) ? template.id : null;
      await onSubmit(
        final,
        custom,
        final.asset_id === "" ? [] : cleanRound(round, final.asset_id),
        templateId,
        activeCopy,
      );
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setFailure(
        message === "not_allowed" ? t`You are not allowed to change these fields.` : message,
      );
      setBusy(false);
    }
  }

  const err = (key: keyof WoFormValues) => {
    const problem = errors[key];
    return problem ? problemText(problem) : undefined;
  };

  return (
    <form
      className="settings__form wo-form"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={t`Work order`}
      data-testid="wo-form"
    >
      {withTemplate ? (
        <TemplatePicker
          siteId={siteId}
          template={template}
          dropped={dropped}
          onPick={pickTemplate}
          onRemove={() => {
            setTemplate(null);
            setDropped([]);
          }}
          disabled={busy}
        />
      ) : null}
      <Field label={t`Title`} htmlFor={ids.title} error={err("title")} className="wo-form__wide">
        <Input
          id={ids.title}
          value={values.title}
          invalid={errors.title !== undefined}
          maxLength={TITLE_MAX}
          onChange={(e) => set("title", e.target.value)}
          disabled={busy}
          autoComplete="off"
        />
      </Field>
      <Field
        label={t`Description`}
        htmlFor={ids.description}
        optional={t`optional`}
        error={err("description")}
        className="wo-form__wide"
      >
        <Textarea
          id={ids.description}
          value={values.description}
          invalid={errors.description !== undefined}
          rows={5}
          onChange={(e) => set("description", e.target.value)}
          disabled={busy}
        />
      </Field>
      <div className="ui-field wo-form__wide wo-form__asset">
        {assetOptions.length > SEARCH_FROM ? (
          <Field
            label={t`Find an asset`}
            htmlFor={ids.search}
            optional={t`code, name, serial, model`}
          >
            <Input
              id={ids.search}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              disabled={busy}
              autoComplete="off"
            />
          </Field>
        ) : null}
        <Field
          label={t`Asset`}
          htmlFor={ids.asset}
          optional={t`optional`}
          error={
            assetError ? t`This asset is not on this device. Pick one from the list.` : undefined
          }
          hint={assetOptions.length === 0 ? t`No assets on this device yet.` : undefined}
        >
          <Select
            id={ids.asset}
            value={values.asset_id}
            invalid={assetError}
            onChange={(e) => chooseAsset(e.target.value)}
            disabled={busy}
          >
            <option value="">{t`No asset`}</option>
            {unknownAsset ? <option value={values.asset_id}>{t`Unknown asset`}</option> : null}
            {shownAssets.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {withRepeat && values.asset_id !== "" ? (
        <div className="wo-form__wide">
          <RepeatSection
            assetId={values.asset_id}
            siteId={siteId}
            copy={activeCopy}
            disabled={busy}
            onCopy={copyLast}
            onUndo={undoCopy}
          />
        </div>
      ) : null}
      {initialRound !== undefined ? (
        <RoundAssetsField
          mainAssetId={values.asset_id}
          options={assetOptions.filter((a) => a.site === siteId)}
          value={round}
          onChange={(next) => {
            setRound(next);
            setFailure(null);
          }}
          disabled={busy}
        />
      ) : null}
      {siteOptions.length > 1 ? (
        <Field label={t`Site`} htmlFor={ids.site} error={err("site_id")}>
          <Select
            id={ids.site}
            value={siteId}
            onChange={(e) => chooseSite(e.target.value)}
            disabled={busy}
          >
            {siteOptions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </Select>
        </Field>
      ) : errors.site_id ? (
        <p className="ui-field__error wo-form__wide" role="alert">
          {err("site_id")}
        </p>
      ) : null}
      <Field label={t`Type`} htmlFor={ids.type}>
        <Select
          id={ids.type}
          value={values.type}
          onChange={(e) => set("type", e.target.value as WoFormValues["type"])}
          disabled={busy}
        >
          {WO_TYPES.map((type) => (
            <option key={type} value={type}>
              {labels.type[type]}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Category`} htmlFor={ids.category} optional={t`optional`}>
        <CategorySelect
          id={ids.category}
          scope="work_order"
          value={values.category_id}
          onChange={chooseCategory}
          disabled={busy}
        />
      </Field>
      <Field label={t`Priority`} htmlFor={ids.priority}>
        <Select
          id={ids.priority}
          value={values.priority}
          onChange={(e) => set("priority", e.target.value as WoFormValues["priority"])}
          disabled={busy}
        >
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {labels.priority[p]}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Assignee`} htmlFor={ids.assignee} optional={t`optional`}>
        <Select
          id={ids.assignee}
          value={values.assignee_id}
          onChange={(e) => set("assignee_id", e.target.value)}
          disabled={busy}
        >
          <option value="">{t`Unassigned`}</option>
          {unknownAssignee ? (
            <option value={values.assignee_id}>{t`Someone not on this site`}</option>
          ) : null}
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </Select>
        {/* Contracts §87.2: the assignee lacks a valid certificate — a warning, never a refusal. */}
        <AssignWarnings
          personId={values.assignee_id || null}
          skills={skillsFromText(values.required_skills)}
          zone={zone}
          dueAt={values.due_date ? endOfDayMs(values.due_date, zone) : null}
          testId="wo-form-skill-warnings"
        />
      </Field>
      {/* Contracts §87.1: the skills the work needs. */}
      <RequiredSkillsField
        siteId={siteId || null}
        value={values.required_skills}
        onChange={(next) => set("required_skills", next)}
        disabled={busy}
      />
      {/* Contracts §69.4: the team beside the assignee (both may be set). Contracts §95.1: only
          while Teams are on — or the work order has a team already, which stays visible. */}
      {teamsOn || values.team_id !== "" ? (
        <Field label={t`Team`} htmlFor={ids.team} optional={t`optional`}>
          <Select
            id={ids.team}
            value={values.team_id}
            onChange={(e) => set("team_id", e.target.value)}
            disabled={busy}
            data-testid="wo-form-team"
          >
            <option value="">{t`No team`}</option>
            {keptTeam ? (
              <option value={keptTeam.id}>
                {keptTeam.deleted ? t`${teamName} (removed)` : teamName}
              </option>
            ) : values.team_id !== "" && !teamOptions.some((team) => team.id === values.team_id) ? (
              <option value={values.team_id}>{t`Unknown team`}</option>
            ) : null}
            {teamOptions.map((team) => (
              <option key={team.id} value={team.id}>
                {team.name}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      {/* Contracts §89.2: the label scan it asks for — the planner's (managers and up here). */}
      {mayAskScan ? (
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
      ) : null}
      <Field
        label={t`Due date`}
        htmlFor={ids.due}
        optional={t`optional`}
        error={err("due_date")}
        hint={t`Due by the end of this day, site time (${zone}).`}
      >
        <Input
          id={ids.due}
          type="date"
          value={values.due_date}
          invalid={errors.due_date !== undefined}
          onChange={(e) => set("due_date", e.target.value)}
          disabled={busy}
        />
      </Field>
      {/* Contracts §64, §74.3: the estimate; «Typical» from similar done work orders. */}
      <EstimateField
        value={values.estimate}
        onChange={(v) => set("estimate", v)}
        error={err("estimate")}
        disabled={busy}
        similar={{
          id: workOrderId,
          source_pm_id: scheduleId,
          procedure_id: values.procedure_id || null,
          asset_id: values.asset_id || null,
          type: values.type || null,
        }}
      />
      {withProcedure ? (
        <div className="wo-form__wide">
          <ProcedurePicker
            id={ids.procedure}
            siteId={siteId}
            value={values.procedure_id}
            onChange={(procedureId) => set("procedure_id", procedureId)}
            disabled={busy}
            hint={t`Its checklist is copied into the work order.`}
          />
        </div>
      ) : null}
      {defs.map((def) => (
        <Field
          key={def.id}
          label={def.label}
          htmlFor={`${customIds}-${def.id}`}
          optional={t`optional`}
          error={customErrorText(def.id)}
          className={def.kind === "boolean" ? "wo-form__check" : undefined}
        >
          <CustomFieldInput
            id={`${customIds}-${def.id}`}
            def={def}
            draft={custom[def.id] ?? ""}
            disabled={busy}
            invalid={customErrors[def.id] !== undefined}
            onChange={(draft) => {
              setCustomTyped((s) => (s.has(def.id) ? s : new Set([...s, def.id])));
              setCustom((c) => ({ ...c, [def.id]: draft }));
              setCustomErrors(({ [def.id]: _gone, ...rest }) => rest);
              setFailure(null);
            }}
          />
        </Field>
      ))}
      {failure ? (
        <p className="ui-field__error wo-form__wide" role="alert">
          <Trans>The work order could not be saved: {failure}</Trans>
        </p>
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy}>
          {submitLabel}
        </Button>
        <Link to={cancelTo} className="ui-btn ui-btn--secondary">
          {t`Cancel`}
        </Link>
      </div>
    </form>
  );
}

/**
 * Contracts §154: the repeat note under the asset, with the copy the button makes for this site.
 * Its own component, so that an edit (which has none) never reads the movements.
 */
function RepeatSection({
  assetId,
  siteId,
  copy,
  disabled,
  onCopy,
  onUndo,
}: {
  assetId: string;
  siteId: string;
  copy: RepeatCopy | null;
  disabled: boolean;
  onCopy: (copy: RepeatCopy) => void;
  onUndo: () => void;
}) {
  const actor = useActor();
  const store = useStore();
  const copier = useRepeatCopier();
  const summary = useRepeatSummary();
  return (
    <RepeatNotice
      assetId={assetId}
      copiedText={copy ? summary(copy) : null}
      canCopy={(hit) => mayLinkFrom(actor, store, hit.earlier)}
      onCopy={(hit) => onCopy(copier(hit, assetId, siteId))}
      onUndo={onUndo}
      disabled={disabled}
    />
  );
}

/** Contracts §87.1: the required skills that still fit a work order of `siteId` (another site's go). */
function skillsForSite(skills: SkillData, text: string, siteId: string): string {
  return skillsText(
    skillsFromText(text).filter((id) => {
      const skill = skills.byId.get(id);
      return !skill || skill.site_id === null || skill.site_id === siteId;
    }),
  );
}
