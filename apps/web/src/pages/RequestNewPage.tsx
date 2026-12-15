// `/requests/new` (plan 4.1, 4.2; contracts §22): report a problem from inside the app. What is
// wrong (the title), details, "Is the machine stopped?" (→ `critical`), the asset and the place
// (`?asset=<id>` preselects the asset, the asset page links here; `?location=<id>` preselects the
// place for a report on a line or area when the machine is unknown, contracts §39), and a photo.
// Above the form technicians and up see the machine's open requests with "I see it too" (§39), so
// a second report of the same problem becomes a comment instead. Submit = one
// `request` create through `useSync().write` with the signed-in person as the reporter — it works
// offline through the sync queue — then the photo through `useAttach` (queued on the device and
// uploaded after the push, online or not, contracts §23), then the request's page. A stopped
// machine with an asset is also a downtime (contracts §29): a new `downtime_event` (the request,
// from now, `unspecified` — contracts §144 — or the reason picked below the box, built-in or one of
// the plant's own, contracts §86.2), or the request on the asset's ongoing one when that has none.
// Contracts §65: «What kind of problem?» (a work-order category, when the org has any) and the
// organization's request fields after the built-in ones (a required one blocks the send); the
// request, its values and the stop go as one `writeMany`, the photo after it.
// Contracts §154: a machine fixed lately shows `RepeatNotice`; **Same as last time** fills the title
// and the kind from that work order (a request has no codes, parts or estimate, and no link).

import { Trans, useLingui } from "@lingui/react/macro";
import { haptic } from "@lkup/mobile";
import { canWrite, DEFAULT_DOWNTIME_REASON, DOWNTIME_REASONS } from "@lkup/schema";
import type { EditableState, LocalWrite } from "@lkup/sync";
import { Button, EmptyState, Field, Input, PageHeader, Select, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { AlreadyReported } from "../components/OpenReports.tsx";
import { RepeatNotice } from "../components/RepeatNotice.tsx";
import { RequestFieldInputs } from "../components/RequestFieldInputs.tsx";
import { formatPath, locationPath } from "../lib/asset-tree.ts";
import { useAssetData } from "../lib/assets.tsx";
import { useAttach } from "../lib/blobs.ts";
import { CategorySelect, useCategories } from "../lib/categories.tsx";
import { type CustomDraft, draftWrites, missingRequired } from "../lib/custom-fields.ts";
import { useCustomFieldDefs, useDraftProblemText } from "../lib/custom-fields.tsx";
import { downtimeRow, stopPlan } from "../lib/downtime.ts";
import { useDowntimeEvents, useDowntimeReasonLabels } from "../lib/downtime-hooks.ts";
import {
  DOWNTIME_DEF_PREFIX,
  downtimeReasonsInScope,
  reasonChoiceFields,
  useDowntimeReasonDefs,
} from "../lib/downtime-reasons.ts";
import { isPlainRequest } from "../lib/remarks.ts";
import { REPORT_DESCRIPTION_MAX } from "../lib/report.ts";
import { assetLabel, reportedAt } from "../lib/requests.tsx";
import { useSiteNames } from "../lib/work-orders.tsx";
import { assetChain } from "../shell/asset-crumbs.ts";
import { useCrumbs } from "../shell/crumbs.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";

/**
 * What the request page shows after a create whose photo could not be attached (too large; the
 * queue takes it online or not, contracts §23): the reason, so the person adds it again there.
 */
export interface RequestCreatedState {
  photoError?: string;
}

const byLabel = (label: (s: EditableState) => string) => (a: EditableState, b: EditableState) =>
  label(a).localeCompare(label(b));

/** The search field shows once the list is longer than this (as on the work order form). */
const ASSET_SEARCH_FROM = 8;
/** Photos per report (the public page takes three; the app a few more, each queued on its own). */
const PHOTOS_MAX = 6;
/** Quick picks for the title: this many, newest first. */
const QUICK_PICKS = 5;

/** What tells two picked files apart (the camera names every shot the same on some phones). */
function photoKey(file: File): string {
  return `${file.name}|${file.size}|${file.lastModified}`;
}

export interface QuickTitle {
  title: string;
  category_id: string | null;
}

/**
 * Contracts §137.2: the titles of earlier requests as quick picks — the machine's own first (any
 * status), then the site's, newest first, one per wording (case-insensitive), at most
 * `QUICK_PICKS`. Pure: the replica's requests → the picks.
 */
export function quickTitles(
  requests: readonly EditableState[],
  assetId: string | null,
  siteId: string,
): QuickTitle[] {
  const seen = new Set<string>();
  const out: QuickTitle[] = [];
  const take = (list: readonly EditableState[]) => {
    for (const r of list) {
      const title = (fieldString(r, "title") ?? "").trim();
      const key = title.toLowerCase();
      if (title === "" || seen.has(key)) continue;
      seen.add(key);
      out.push({ title, category_id: fieldString(r, "category_id") });
      if (out.length >= QUICK_PICKS) return;
    }
  };
  // Contracts §165.7: a remark's words are not a problem's wording.
  const newestFirst = requests.filter(isPlainRequest).sort((a, b) => reportedAt(b) - reportedAt(a));
  if (assetId) take(newestFirst.filter((r) => r.fields.asset_id === assetId));
  if (out.length < QUICK_PICKS && siteId) {
    take(newestFirst.filter((r) => r.fields.site_id === siteId && r.fields.asset_id !== assetId));
  }
  return out;
}

export function RequestNewPage() {
  const { t } = useLingui();
  const sync = useSync();
  const attach = useAttach();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const ids = {
    title: useId(),
    details: useId(),
    stopped: useId(),
    stopReason: useId(),
    asset: useId(),
    location: useId(),
    site: useId(),
    photo: useId(),
    gallery: useId(),
    assetSearch: useId(),
    category: useId(),
  };
  const assets = useLive("asset");
  const locations = useLive("location");
  const { locationById, assetById } = useAssetData();
  // Contracts §182.2: a report opened from a machine (`?asset=`) leads back up to it (Assets › its
  // places › the machine); from anywhere else, up to Requests, the route's own parent.
  const from = assetById.get(params.get("asset") ?? "");
  useCrumbs(from ? assetChain(from, assetById, locationById, t`Assets`) : null);
  const downtime = useDowntimeEvents();
  const actor = useActor();
  const siteNames = useSiteNames();
  // Contracts §68.2: the sites where the person may report — an operator's own site too, never a
  // site where they are a viewer (§68.1).
  const mayReportAt = (site: string) =>
    actor !== null &&
    canWrite(actor, "request", "create", { site_id: site, reporter_id: actor.person_id }).ok;
  const mySites = [
    ...new Set(
      useLive("membership")
        .filter((m) => m.fields.person_id === sync.personId)
        .map((m) => fieldString(m, "site_id"))
        .filter((s): s is string => s !== null && mayReportAt(s)),
    ),
  ].sort((a, b) => (siteNames.get(a) ?? a).localeCompare(siteNames.get(b) ?? b));

  const [title, setTitle] = useState("");
  const [details, setDetails] = useState("");
  const [stopped, setStopped] = useState(false);
  // Contracts §86.2: why it stopped — a built-in code or `def:<id>`; "Not specified" unless
  // changed (contracts §144).
  const [stopReason, setStopReason] = useState<string>(DEFAULT_DOWNTIME_REASON);
  const stopReasonLabels = useDowntimeReasonLabels();
  const stopReasonDefs = useDowntimeReasonDefs();
  const [assetId, setAssetId] = useState(params.get("asset") ?? "");
  // Contracts §137.2: the asset search (code, name, serial, model) above the list, as on the
  // work order form; the chosen asset is always in the list.
  const [assetQuery, setAssetQuery] = useState("");
  // null = follow the asset's place until the person picks one; `?location=` is that pick.
  const [locationChoice, setLocationChoice] = useState<string | null>(params.get("location"));
  const [siteChoice, setSiteChoice] = useState("");
  // Contracts §137.2: several photos — the camera (one at a time) and the gallery (many).
  const [photos, setPhotos] = useState<File[]>([]);
  const requests = useLive("request");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Contracts §65: the kind of problem and the organization's request fields.
  const categories = useCategories().live("work_order");
  const [categoryId, setCategoryId] = useState("");
  // Contracts §154: what «Same as last time» filled in, and the title and kind it replaced.
  const [repeat, setRepeat] = useState<{
    asset: string;
    number: string | null;
    before: { title: string; categoryId: string };
  } | null>(null);
  const defs = useCustomFieldDefs().live("request");
  const [drafts, setDrafts] = useState<Record<string, CustomDraft>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const draftProblemText = useDraftProblemText();

  const asset = assets.find((a) => a.entity_id === assetId);
  const stopReasonOwn = downtimeReasonsInScope(stopReasonDefs.live, fieldString(asset, "site_id"));
  const locationId = locationChoice ?? fieldString(asset, "location_id") ?? "";
  const location = locations.find((l) => l.entity_id === locationId);
  // The site follows the asset, then the place, then the person's only site or their choice.
  const siteId =
    fieldString(asset, "site_id") ??
    fieldString(location, "site_id") ??
    (mySites.length === 1 ? (mySites[0] ?? "") : siteChoice);
  const askSite = !asset && !location && mySites.length > 1;
  const sortedAssets = [...assets]
    .filter((a) => mySites.includes(fieldString(a, "site_id") ?? ""))
    .sort(byLabel((a) => assetLabel(a) ?? ""));
  const assetNeedle = assetQuery.trim().toLowerCase();
  const shownAssets =
    assetNeedle === ""
      ? sortedAssets
      : sortedAssets.filter(
          (a) =>
            a.entity_id === assetId ||
            ["code", "name", "serial", "model"]
              .map((k) => fieldString(a, k) ?? "")
              .join(" ")
              .toLowerCase()
              .includes(assetNeedle),
        );
  // Contracts §137.2: what was reported before — on this machine first, then on the site — as
  // quick picks for the title, newest first, one per wording.
  const quickPicks = quickTitles(requests, asset?.entity_id ?? null, siteId);
  const sortedLocations = [...locations]
    .filter((l) => mySites.includes(fieldString(l, "site_id") ?? ""))
    .filter((l) => !asset || l.fields.site_id === asset.fields.site_id)
    .sort(byLabel((l) => fieldString(l, "name") ?? ""));

  /** Contracts §154: the earlier work order's title, and its kind when none is chosen yet. */
  function copyLast(earlier: EditableState): void {
    const earlierTitle = fieldString(earlier, "title") ?? "";
    const earlierKind = fieldString(earlier, "category_id") ?? "";
    setRepeat({
      asset: assetId,
      number: fieldString(earlier, "number"),
      before: { title, categoryId },
    });
    if (earlierTitle !== "") setTitle(earlierTitle);
    if (categoryId === "" && earlierKind !== "" && categories.some((c) => c.id === earlierKind)) {
      setCategoryId(earlierKind);
    }
    setError(null);
  }

  function undoCopy(): void {
    if (repeat) {
      setTitle(repeat.before.title);
      setCategoryId(repeat.before.categoryId);
    }
    setRepeat(null);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const what = title.trim();
    if (what === "") return setError(t`Say what is wrong.`);
    if (!siteId) return setError(t`Choose the site.`);
    if (!sync.personId || !sync.node) return setError(t`Sign in to report a problem.`);
    const requestId = sync.node.node.newId();
    const record = { entity: "request" as const, id: requestId, site_id: siteId };
    const { writes: valueWrites, problems } = draftWrites(record, defs, new Map(), drafts);
    const found: Record<string, string> = {};
    for (const def of missingRequired(defs, drafts)) found[def.id] = t`Required.`;
    for (const [defId, problem] of Object.entries(problems)) {
      found[defId] = draftProblemText(problem);
    }
    setFieldErrors(found);
    if (Object.keys(found).length > 0) return setError(t`Fill in the required fields.`);
    setBusy(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = {
        site_id: siteId,
        title: what,
        priority: stopped ? "critical" : "medium",
        status: "new",
        reporter_id: sync.personId,
      };
      if (details.trim() !== "") payload.description = details.trim();
      if (asset) payload.asset_id = asset.entity_id;
      if (location) payload.location_id = location.entity_id;
      if (categoryId !== "") payload.category_id = categoryId;
      // One unit: the request, its field values, the stop (contracts §65, STATUS → Decisions 28.09).
      await sync.writeMany([
        { entity: "request", entity_id: requestId, kind: "create", payload },
        ...valueWrites,
        ...(stopped && asset ? stopWrites(asset, requestId) : []),
      ]);
      haptic("success");
      const state: RequestCreatedState = {};
      for (const file of photos) {
        try {
          await attach({ entity: "request", entity_id: requestId, kind: "photo", file });
        } catch (e) {
          // The first refusal is reported; the other photos are still tried.
          state.photoError ??= e instanceof Error ? e.message : String(e);
        }
      }
      navigate(`/requests/${requestId}`, { state });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  /**
   * Photos picked or taken, added to the ones already chosen (the inputs reset after each pick);
   * the same file twice counts once, at most `PHOTOS_MAX` in all.
   */
  function addPhotos(list: FileList | null): void {
    if (!list || list.length === 0) return;
    // A copy now: the inputs reset their value right after the pick, which empties the live FileList
    // in Chromium before React runs the updater below, and the photo would be dropped unseen.
    const picked = Array.from(list);
    setPhotos((current) => {
      const keys = new Set(current.map(photoKey));
      const next = [...current];
      for (const file of picked) {
        if (keys.has(photoKey(file))) continue;
        keys.add(photoKey(file));
        next.push(file);
      }
      return next.slice(0, PHOTOS_MAX);
    });
  }

  /** The reason the new stop carries: a def only when it is set (`other` with its id). */
  function stopReasonFields(): Record<string, unknown> {
    const chosen = reasonChoiceFields(stopReason);
    return chosen.reason_def_id === null
      ? { reason: chosen.reason }
      : { reason: chosen.reason, reason_def_id: chosen.reason_def_id };
  }

  /** The machine is stopped: a downtime event of the asset, or the request on its ongoing one. */
  function stopWrites(target: EditableState, requestId: string): LocalWrite[] {
    const plan = stopPlan(downtime, target.entity_id);
    if (plan.kind === "create") {
      return [
        {
          entity: "downtime_event",
          kind: "create",
          payload: {
            site_id: fieldString(target, "site_id"),
            asset_id: target.entity_id,
            started_at: Date.now(),
            ...stopReasonFields(),
            request_id: requestId,
            reported_by: sync.personId,
          },
        },
      ];
    }
    if (plan.kind === "link") {
      // An operator may not link someone else's event (the matrix): the stop is on record anyway.
      const event = downtime.find((e) => e.id === plan.id);
      const patch = { request_id: requestId };
      if (
        !event ||
        !actor ||
        !canWrite(actor, "downtime_event", "update", downtimeRow(event), patch).ok
      ) {
        return [];
      }
      return [{ entity: "downtime_event", entity_id: plan.id, kind: "update", payload: patch }];
    }
    return [];
  }

  if (actor !== null && mySites.length === 0) {
    // Contracts §68.1: a viewer reports nothing in the app; the public page takes a report.
    return (
      <>
        <PageHeader title={t`Report a problem`} />
        <EmptyState
          title={<Trans>View only</Trans>}
          description={
            <Trans>
              You can see your sites but not change anything. Tell someone on the floor, or use the
              public Report a problem page.
            </Trans>
          }
          action={
            <Link to="/report" className="ui-btn ui-btn--secondary">
              {t`Open the public page`}
            </Link>
          }
        />
      </>
    );
  }

  const repeatFrom = repeat?.number ?? t`Number pending`;
  return (
    <>
      <PageHeader
        title={t`Report a problem`}
        description={t`Tell maintenance what is wrong. A photo helps the technician.`}
      />
      {asset ? (
        <p className="req-target" data-testid="request-target">
          <Trans>
            On <strong>{assetLabel(asset)}</strong>
          </Trans>
        </p>
      ) : location ? (
        <p className="req-target" data-testid="request-target">
          <Trans>
            At <strong>{formatPath(locationPath(location.entity_id, locationById))}</strong>
          </Trans>
        </p>
      ) : null}
      {asset ? <AlreadyReported assetId={asset.entity_id} /> : null}
      <RepeatNotice
        assetId={asset?.entity_id ?? null}
        copiedText={
          repeat !== null && repeat.asset === assetId
            ? t`Filled in from ${repeatFrom}: the title and the kind of problem.`
            : null
        }
        onCopy={(hit) => copyLast(hit.earlier)}
        onUndo={undoCopy}
        disabled={busy}
      />
      <form
        className="report__form req-form"
        onSubmit={onSubmit}
        noValidate
        aria-label={t`Report a problem`}
        data-testid="request-form"
      >
        <Field label={t`What is wrong?`} htmlFor={ids.title}>
          <Input
            id={ids.title}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={200}
            placeholder={t`e.g. Conveyor belt slipping`}
            invalid={error !== null && title.trim() === ""}
          />
        </Field>
        {quickPicks.length > 0 ? (
          <div className="req-picks" data-testid="request-quick-picks">
            <p className="req-picks__label ui-muted">
              {asset ? (
                <Trans>Reported before on this machine — tap to use the wording:</Trans>
              ) : (
                <Trans>Reported before on this site — tap to use the wording:</Trans>
              )}
            </p>
            <ul className="req-picks__list">
              {quickPicks.map((pick) => (
                <li key={pick.title}>
                  <button
                    type="button"
                    className="req-pick"
                    aria-pressed={title === pick.title}
                    onClick={() => {
                      setTitle(pick.title);
                      if (categoryId === "" && pick.category_id) setCategoryId(pick.category_id);
                      setError(null);
                    }}
                  >
                    {pick.title}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <Field label={t`Details`} htmlFor={ids.details} optional={t`optional`}>
          <Textarea
            id={ids.details}
            rows={4}
            value={details}
            onChange={(e) => setDetails(e.target.value)}
            maxLength={REPORT_DESCRIPTION_MAX}
          />
        </Field>
        {/* Contracts §137.2: the stop flag as a big switch — the whole row is the target. */}
        <label className="req-stop" htmlFor={ids.stopped} data-testid="request-stopped">
          <input
            id={ids.stopped}
            type="checkbox"
            checked={stopped}
            onChange={(e) => setStopped(e.target.checked)}
          />
          <span className="req-stop__text">
            <Trans>Is the machine stopped?</Trans>
          </span>
          {/* The state word is drawn by CSS (`attr(data-state)`): the label's text stays the question. */}
          <span className="req-stop__state" data-state={stopped ? t`Stopped` : t`Running`} />
        </label>
        {sortedAssets.length > ASSET_SEARCH_FROM ? (
          <Field
            label={t`Find an asset`}
            htmlFor={ids.assetSearch}
            optional={t`code, name, serial, model`}
          >
            <Input
              id={ids.assetSearch}
              type="search"
              value={assetQuery}
              onChange={(e) => setAssetQuery(e.target.value)}
              autoComplete="off"
              data-testid="request-asset-search"
            />
          </Field>
        ) : null}
        <Field label={t`Asset`} htmlFor={ids.asset} optional={t`optional`}>
          <Select id={ids.asset} value={assetId} onChange={(e) => setAssetId(e.target.value)}>
            <option value="">{t`No asset`}</option>
            {shownAssets.map((a) => (
              <option key={a.entity_id} value={a.entity_id}>
                {assetLabel(a)}
              </option>
            ))}
          </Select>
        </Field>
        {stopped && asset && stopPlan(downtime, asset.entity_id).kind === "create" ? (
          <Field label={t`Why is it stopped?`} htmlFor={ids.stopReason}>
            <Select
              id={ids.stopReason}
              value={stopReason}
              onChange={(e) => setStopReason(e.target.value)}
              data-testid="request-stop-reason"
            >
              {DOWNTIME_REASONS.map((r) => (
                <option key={r} value={r}>
                  {stopReasonLabels[r]}
                </option>
              ))}
              {stopReasonOwn.length > 0 ? (
                <optgroup label={t`Your reasons`}>
                  {stopReasonOwn.map((def) => (
                    <option key={def.id} value={`${DOWNTIME_DEF_PREFIX}${def.id}`}>
                      {def.label}
                    </option>
                  ))}
                </optgroup>
              ) : null}
            </Select>
          </Field>
        ) : null}
        <Field label={t`Where?`} htmlFor={ids.location} optional={t`optional`}>
          <Select
            id={ids.location}
            value={locationId}
            onChange={(e) => setLocationChoice(e.target.value)}
          >
            <option value="">{t`No location`}</option>
            {sortedLocations.map((l) => (
              <option key={l.entity_id} value={l.entity_id}>
                {fieldString(l, "name")}
              </option>
            ))}
          </Select>
        </Field>
        {askSite ? (
          <Field label={t`Site`} htmlFor={ids.site}>
            <Select
              id={ids.site}
              value={siteChoice}
              onChange={(e) => setSiteChoice(e.target.value)}
            >
              <option value="">{t`Choose a site`}</option>
              {mySites.map((s) => (
                <option key={s} value={s}>
                  {siteNames.get(s) ?? s}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        {categories.length > 0 ? (
          <Field label={t`What kind of problem?`} htmlFor={ids.category} optional={t`optional`}>
            <CategorySelect
              id={ids.category}
              scope="work_order"
              value={categoryId}
              onChange={setCategoryId}
            />
          </Field>
        ) : null}
        <RequestFieldInputs
          defs={defs}
          drafts={drafts}
          errors={fieldErrors}
          disabled={busy}
          onChange={(defId, draft) => {
            setDrafts((d) => ({ ...d, [defId]: draft }));
            setFieldErrors(({ [defId]: _gone, ...rest }) => rest);
          }}
        />
        {/* Contracts §137.2: the camera takes one photo at a time, the gallery several; all are
            sent with the report. The first input keeps the field's label (tests, readers). */}
        <Field label={t`Photo`} htmlFor={ids.photo} optional={t`optional`}>
          <div className="req-photos">
            <input
              id={ids.photo}
              className="ui-visually-hidden"
              type="file"
              accept="image/*"
              capture="environment"
              onChange={(e) => {
                addPhotos(e.target.files);
                e.target.value = "";
              }}
            />
            <label className="ui-btn ui-btn--secondary req-photos__button" htmlFor={ids.photo}>
              <Trans>Take a photo</Trans>
            </label>
            <input
              id={ids.gallery}
              className="ui-visually-hidden"
              type="file"
              accept="image/*"
              multiple
              aria-label={t`Choose photos`}
              onChange={(e) => {
                addPhotos(e.target.files);
                e.target.value = "";
              }}
            />
            <label className="ui-btn ui-btn--secondary req-photos__button" htmlFor={ids.gallery}>
              <Trans>Choose photos</Trans>
            </label>
          </div>
          {photos.length > 0 ? (
            <ul className="req-photos__list" data-testid="request-photos">
              {photos.map((file) => (
                <li key={photoKey(file)} className="req-photos__item">
                  <span className="req-photos__name">{file.name}</span>
                  <button
                    type="button"
                    className="req-photos__remove"
                    aria-label={t`Remove ${file.name}`}
                    onClick={() => setPhotos((list) => list.filter((f) => f !== file))}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </Field>
        <div className="report__actions">
          <Button type="submit" variant="primary" block disabled={busy}>
            <Trans>Send report</Trans>
          </Button>
          {error ? (
            <p className="ui-field__error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </form>
    </>
  );
}
