// `/assets/:id` (plan 4.2, 5.8; contracts §21; docs/DESIGN_NAV.md item 5; contracts §183): the machine's
// page by role. The header (code and kind, name, status lamp, «critical to the line»), under it
// the places the machine stands in and its Operator check (contracts §170.4), then what is never
// folded — the pinned note (§153) when written, the repeated-remark note (§169.4), the scan landing
// (`?from=scan`, §39, its own file) and the tool's state (§106.5) — and then the rows
// (`CardSection`): Work orders (§62: a round that lists the machine beside its main asset says
// "in round WO-21"), Meters, Parts and BOM (§35), Documents, Downtime with Reliability (§55), the
// Machine map (§181.2) and Recovery readiness (§181.1), Value (§102.3), Positions (§37), Details
// (the facts, the photo, the pinned note's empty button, the warranty §84.2, completeness §45, custom
// fields §41, the QR label), History with voice notes and the comment composer, and for an operator
// Last repairs. Which rows, in which order and which are open depends on the role at the machine's
// site; each row is the component's own section and keeps its gate. Below 900 px the rows fold and
// the sticky action bar is the main button and ⋯ (New work order, Quick fix §166.8, Report a problem,
// Tell the mechanic §165, Check the machine §170.4, Add reading, Print label); an operator's scan
// landing has no bar, its tiles are the actions. Edit, History, Save as template… (§85.2) and
// Connect device… (§146.1) are rows of the page's ⋯ menu, and the machine's chain is handed to the
// shell as crumbs (§182). Sections other tracks own come from their own files; this page only
// places them.

import "./assets.css";
import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { canWrite, readsLikeTechnician, roleAt, switchedOff } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Dialog, EmptyState, PageHeader, PageMenu, type PageMenuItem } from "@lkup/ui";
import { type ChangeEvent, type ReactNode, useId, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { AssetCompleteness } from "../components/AssetCompleteness.tsx";
import { AssetHistory } from "../components/AssetHistory.tsx";
import { AssetPartsSection, bomOf } from "../components/AssetPartsSection.tsx";
import { AssetQrImage } from "../components/AssetQr.tsx";
import { AssetValueSection } from "../components/AssetValueSection.tsx";
import { CARD_ROWS_MAX_WIDTH, CardSection } from "../components/CardSection.tsx";
import { CheckDueLine } from "../components/CheckDue.tsx";
import { CommentsSection } from "../components/CommentsSection.tsx";
import { ConflictNotes } from "../components/ConflictNotes.tsx";
import { useConnectDeviceItem } from "../components/ConnectDevice.tsx";
import { CustomFieldsSection } from "../components/CustomFieldsSection.tsx";
import { DeleteAction } from "../components/DeleteAction.tsx";
import { DeletedRecord } from "../components/DeletedRecord.tsx";
import { DeviceReadiness } from "../components/DeviceReadiness.tsx";
import { DocumentsSection } from "../components/DocumentsSection.tsx";
import { DowntimeBlock } from "../components/DowntimeBlock.tsx";
import { RemarkRepeatNote } from "../components/FloorToday.tsx";
import { LastCheckLine } from "../components/LastCheck.tsx";
import { MachineMap } from "../components/MachineMap.tsx";
import { MachineNote, useMachineNoteText } from "../components/MachineNote.tsx";
import { MetersSection } from "../components/MetersSection.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { PositionSection, PositionsList, positionsBelow } from "../components/PositionSection.tsx";
import { QuickFixPanel } from "../components/QuickFix.tsx";
import { useRecordHistoryItem } from "../components/RecordHistory.tsx";
import { AssetReliability } from "../components/ReliabilityBlock.tsx";
import { useSaveAssetAsTemplateItem } from "../components/SaveAssetAsTemplate.tsx";
import { ScanLanding } from "../components/ScanLanding.tsx";
import { ToolSection } from "../components/ToolSection.tsx";
import { VoiceNotes } from "../components/VoicePlayer.tsx";
import { AssetWarranty } from "../components/WarrantyBlock.tsx";
import { type AssetRow, compareAssets, locationPath } from "../lib/asset-tree.ts";
import {
  AssetStatusBadge,
  isCriticality,
  useAssetData,
  useAssetLabels,
  useInstanceId,
} from "../lib/assets.tsx";
import { useAttach, useBlobSrc } from "../lib/blobs.ts";
import { useCategoryName } from "../lib/categories.tsx";
import { useCheckDue } from "../lib/check-due.ts";
import { linkedDocuments, useDocumentIndex } from "../lib/documents.tsx";
import { eventsOf, ongoing } from "../lib/downtime.ts";
import { useDowntimeEvents } from "../lib/downtime-hooks.ts";
import { inspectionNewPath, useMachineCheck } from "../lib/inspections.ts";
import { mayAddReading, metersOf } from "../lib/meters.ts";
import { useModuleEnabled, usePartsEnabled } from "../lib/modules.ts";
import { useNarrowerThan } from "../lib/narrow.ts";
import { usePartData } from "../lib/parts.tsx";
import { mayQuickFix } from "../lib/remarks.ts";
import { workOrdersListingAsset } from "../lib/rounds.ts";
import {
  compareWorkOrders,
  createdAt,
  isOpenWork,
  mayCreateWorkOrderAt,
  statusOf,
  WoStatusBadge,
} from "../lib/work-orders.tsx";
import { assetAncestors } from "../shell/asset-crumbs.ts";
import { useCrumbs } from "../shell/crumbs.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useRecord, useReplica } from "../sync/replica.ts";
import { atLeast } from "./settings/shared.tsx";

/** From this width the rows sit in two columns (contracts §183.2). */
const TWO_COLUMNS_MAX_WIDTH = 1279;

/** The operator's «Last repairs» lists this many. */
const LAST_REPAIRS = 3;

/** The window of the Downtime row's count. */
const STOPS_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

type RowKey =
  | "work-orders"
  | "meters"
  | "parts"
  | "documents"
  | "downtime"
  | "value"
  | "positions"
  | "details"
  | "history"
  | "last-repairs";

type RoleGroup = "technician" | "manager" | "operator";

/** The order of the rows by role (contracts §183.2; mockups D, E, K). */
const ROW_ORDER: Record<RoleGroup, readonly RowKey[]> = {
  technician: [
    "work-orders",
    "meters",
    "parts",
    "documents",
    "downtime",
    "positions",
    "details",
    "history",
  ],
  manager: [
    "work-orders",
    "downtime",
    "value",
    "positions",
    "meters",
    "documents",
    "parts",
    "details",
    "history",
  ],
  operator: ["downtime", "documents", "last-repairs", "details", "history"],
};

/** On a wide screen these rows are the left column; History goes under both (contracts §183.2). */
const LEFT_COLUMN: ReadonlySet<RowKey> = new Set(["work-orders", "downtime", "positions", "value"]);

interface RowSpec {
  shown: boolean;
  title: ReactNode;
  count?: string | null;
  defaultOpen: boolean;
  openWhen?: boolean;
  body: ReactNode;
}

/** One button of the action bar; a link (`to`) or a button that opens a sheet (`onSelect`). */
interface BarAction {
  key: string;
  label: string;
  testId: string;
  to?: string;
  onSelect?: () => void;
}

/** «14», or nothing for none: the row says its count only when there is something to count. */
function countOf(n: number): string | null {
  return n > 0 ? String(n) : null;
}

/** When a work order was finished: its close-out time, else when it was made. */
function closedAt(wo: EditableState): number {
  const value = Number(wo.fields.closed_at);
  return Number.isFinite(value) && value > 0 ? value : createdAt(wo);
}

/** The asset's stops that began in the last 90 days. */
function stopsLast90Days(events: Parameters<typeof eventsOf>[0], assetId: string): number {
  const since = Date.now() - STOPS_WINDOW_MS;
  return eventsOf(events, assetId).filter((e) => e.started_at >= since).length;
}

export function AssetDetailPage() {
  const { t } = useLingui();
  const { id = "" } = useParams();
  const sync = useSync();
  const data = useAssetData();
  const asset = data.assetById.get(id);
  // The live tree has no soft-deleted assets; the state still knows one (contracts §46).
  const state = useRecord("asset", id);
  if (!asset) {
    if (state?.fields.deleted_at != null) return <DeletedRecord entity="asset" record={state} />;
    if (!sync.ready) {
      return <OpeningDatabase />;
    }
    return (
      <>
        <PageHeader title={t`Asset`} />
        <EmptyState
          title={<Trans>Asset not found</Trans>}
          description={
            <Trans>
              It may belong to another site, or it has not reached this device yet. Sync and try
              again.
            </Trans>
          }
          action={
            <Link to="/assets" className="ui-btn ui-btn--secondary">
              {t`Back to assets`}
            </Link>
          }
        />
      </>
    );
  }
  return <AssetScreen asset={asset} />;
}

function AssetScreen({ asset }: { asset: AssetRow }) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const labels = useAssetLabels();
  const data = useAssetData();
  const instanceId = useInstanceId();
  const attach = useAttach();
  const categoryName = useCategoryName();
  const photoSrc = useBlobSrc(asset.photo_blob_sha);
  const workOrders = useLive("work_order");
  // Contracts §62: the rounds that list this asset beside their main one.
  const roundRows = useReplica("work_order_asset");
  const inRounds = useMemo(
    () => workOrdersListingAsset(roundRows, asset.id),
    [roundRows, asset.id],
  );
  const [params] = useSearchParams();
  const fromScan = params.get("from") === "scan";
  // Contracts §139.3: `?reading=first` (the landing's Add reading tile) opens the Meters row.
  const wantsReading = params.get("reading") === "first";
  const narrow = useNarrowerThan(CARD_ROWS_MAX_WIDTH);
  const twoColumns = !useNarrowerThan(TWO_COLUMNS_MAX_WIDTH);
  // What each row counts and which rows exist: the component's own gate, applied by the page.
  const downtimeEvents = useDowntimeEvents();
  const meterStates = useLive("meter");
  const documentIndex = useDocumentIndex();
  const partData = usePartData();
  const metersOn = useModuleEnabled("meters");
  const documentsOn = useModuleEnabled("documents");
  const partsOn = usePartsEnabled();
  const note = useMachineNoteText(asset.id);
  const navigate = useNavigate();
  // Contracts §182.7: the dialogs of the page's ⋯ menu live beside the page (`element`).
  const historyItem = useRecordHistoryItem("asset", asset.id);
  const templateItem = useSaveAssetAsTemplateItem(asset);
  const connectItem = useConnectDeviceItem(asset);
  const fileId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [enlarged, setEnlarged] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [quickFixing, setQuickFixing] = useState(false);

  // Contracts §68.2: by the role at the asset's site; New work order and Report a problem ask
  // the matrix (a viewer gets neither, §68.1).
  // Contracts §118.6: …unless the person's custom role took `edit_assets` away (Edit, the photo and the
  // inline custom fields are all updates of the asset).
  const manager =
    atLeast(actor ? roleAt(actor, asset.site_id) : null, "manager") &&
    !(actor && switchedOff(actor, "edit_assets", asset.site_id));
  const technician = mayCreateWorkOrderAt(actor, asset.site_id);
  // Contracts §166.8: Quick fix beside New work order, for whoever may record a finished work order of their own.
  const mayQuick = mayQuickFix(actor, asset.site_id, asset.id);
  // Contracts §170.4: the machine's operator check — a row of facts for everyone but an operator, and
  // a button for technician, manager and admin (the operator has the scan landing's tile).
  const machineCheck = useMachineCheck(asset);
  // Contracts §171.4: «Check due: after washdown · since 05:30» under the check, while a moment is unanswered.
  const checkDue = useCheckDue(asset).due;
  const siteRole = actor ? roleAt(actor, asset.site_id) : null;
  const operator = siteRole === "operator";
  const managerRole = siteRole === "manager" || siteRole === "admin";
  // Unknown role (before the first bootstrap): the technician's page.
  const roleGroup: RoleGroup = operator ? "operator" : managerRole ? "manager" : "technician";
  const showCheck = machineCheck.procedure !== null && siteRole !== "operator";
  const mayCheck = showCheck && machineCheck.mayRun;
  const mayReport =
    actor !== null &&
    canWrite(actor, "request", "create", { site_id: asset.site_id, reporter_id: actor.person_id })
      .ok;
  // Contracts §165 (I.1b): Tell the mechanic goes where a remark may be sent as oneself — whoever
  // may report, so no viewer.
  const mayRemark =
    actor !== null &&
    canWrite(actor, "request", "create", {
      site_id: asset.site_id,
      kind: "remark",
      floor_only: false,
      reporter_id: actor.person_id,
    }).ok;
  // Contracts §161.1: a voice note is added by whoever may attach a file to the machine (the matrix).
  const mayRecord =
    actor !== null &&
    canWrite(
      actor,
      "attachment_link",
      "append",
      { entity: "asset", entity_id: asset.id, kind: "audio" },
      undefined,
      { parent: () => ({ id: asset.id, site_id: asset.site_id }) },
    ).ok;
  const site = data.siteById.get(asset.site_id);
  const path = locationPath(asset.location_id, data.locationById);
  const parent = asset.parent_id ? data.assetById.get(asset.parent_id) : undefined;
  const children = data.assets.filter((a) => a.parent_id === asset.id).sort(compareAssets);
  const mine = workOrders
    .filter((wo) => wo.fields.asset_id === asset.id || inRounds.has(wo.entity_id))
    .sort(compareWorkOrders);
  const open = mine.filter((wo) => isOpenWork(statusOf(wo)));
  const history = mine.filter((wo) => !isOpenWork(statusOf(wo)));
  const criticality = isCriticality(asset.criticality) ? asset.criticality : null;
  // Contracts §182.2: Assets › the places it stands in › the machines it is part of.
  useCrumbs(assetAncestors(asset, data.assetById, data.locationById, t`Assets`));
  const criticalityWord = { low: t`Low`, medium: t`Medium`, high: t`High` };

  async function onPhoto(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setPhotoBusy(true);
    setPhotoError(null);
    try {
      const { sha } = await attach({ entity: "asset", entity_id: asset.id, kind: "photo", file });
      await sync.write({
        entity: "asset",
        entity_id: asset.id,
        kind: "update",
        payload: { photo_blob_sha: sha },
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setPhotoError(t`The photo could not be attached: ${message}`);
    } finally {
      setPhotoBusy(false);
    }
  }

  const code = asset.code;
  const name = asset.name;

  // ----- the rows (contracts §183.1, §183.2) -----
  const openCount = open.length;
  const stopped = ongoing(downtimeEvents, asset.id).length > 0;
  const stopCount = stopsLast90Days(downtimeEvents, asset.id);
  const meterRows = metersOf(meterStates, asset.id);
  const documentCount = linkedDocuments(documentIndex, [{ entity: "asset", id: asset.id }]).length;
  const positionRows = positionsBelow(asset, data.assets);
  const readsLikeTech = readsLikeTechnician(siteRole);
  const lastRepairs = history
    .slice()
    .sort((a, b) => closedAt(b) - closedAt(a))
    .slice(0, LAST_REPAIRS);
  const newestRepair = lastRepairs[0];
  const mayAddMeterReading =
    metersOn && readsLikeTech && meterRows[0] !== undefined && mayAddReading(actor, meterRows[0]);

  const woBody = (
    <section className="wo__section" aria-labelledby="asset-wo-title">
      <h2 id="asset-wo-title" className="wo__section-title">
        <Trans>Work orders</Trans>
      </h2>
      {mine.length === 0 ? (
        <p className="ui-muted wo__desc">
          <Trans>No work orders on this asset yet.</Trans>
        </p>
      ) : (
        <>
          {open.length > 0 ? (
            <ul className="asset__wos" data-testid="asset-wo-open">
              {open.map((wo) => (
                <WoLine key={wo.entity_id} wo={wo} inRound={wo.fields.asset_id !== asset.id} />
              ))}
            </ul>
          ) : null}
          {history.length > 0 ? (
            <>
              <h3 className="asset__subtitle">
                <Trans>Done and closed</Trans>
              </h3>
              <ul className="asset__wos" data-testid="asset-wo-history">
                {history.map((wo) => (
                  <WoLine key={wo.entity_id} wo={wo} inRound={wo.fields.asset_id !== asset.id} />
                ))}
              </ul>
            </>
          ) : null}
        </>
      )}
    </section>
  );

  const repairsBody = (
    <section className="wo__section" aria-labelledby="asset-repairs-title">
      <h2 id="asset-repairs-title" className="wo__section-title">
        <Trans>Last repairs</Trans>
      </h2>
      <ul className="asset__wos" data-testid="asset-wo-history">
        {lastRepairs.map((wo) => (
          <WoLine key={wo.entity_id} wo={wo} inRound={wo.fields.asset_id !== asset.id} />
        ))}
      </ul>
    </section>
  );

  const detailsBody = (
    <>
      <div className="asset__top">
        <section className="asset__photo" aria-label={t`Photo`}>
          {asset.photo_blob_sha ? (
            photoSrc ? (
              <button
                type="button"
                className="asset__photo-button"
                onClick={() => setEnlarged(true)}
                aria-label={t`Enlarge the photo`}
              >
                <img src={photoSrc} alt={name} data-testid="asset-photo" />
              </button>
            ) : (
              <p className="ui-muted asset__photo-empty">
                <Trans>The photo will appear when the device is online.</Trans>
              </p>
            )
          ) : (
            <p className="ui-muted asset__photo-empty">
              <Trans>No photo yet.</Trans>
            </p>
          )}
          {manager ? (
            <div className="asset__photo-actions">
              <input
                ref={fileInput}
                id={fileId}
                type="file"
                accept="image/*"
                className="ui-visually-hidden"
                onChange={(e) => void onPhoto(e)}
                disabled={photoBusy}
                data-testid="asset-photo-input"
              />
              <Button size="sm" disabled={photoBusy} onClick={() => fileInput.current?.click()}>
                {photoBusy ? (
                  <Trans>Uploading…</Trans>
                ) : asset.photo_blob_sha ? (
                  <Trans>Replace photo</Trans>
                ) : (
                  <Trans>Add photo</Trans>
                )}
              </Button>
              {photoError ? (
                <p className="asset__error" role="alert">
                  {photoError}
                </p>
              ) : null}
            </div>
          ) : null}
        </section>

        <dl className="wo__facts asset__facts">
          <dt>{t`Site`}</dt>
          <dd>{site?.name ?? "—"}</dd>
          {parent ? (
            <>
              <dt>{t`Part of`}</dt>
              <dd>
                <Link to={`/assets/${parent.id}`}>
                  {parent.code ? `${parent.code} · ${parent.name}` : parent.name}
                </Link>
              </dd>
            </>
          ) : null}
          {children.length > 0 ? (
            <>
              <dt>{t`Parts`}</dt>
              <dd>
                <ul className="asset__children">
                  {children.map((c) => (
                    <li key={c.id}>
                      <Link to={`/assets/${c.id}`}>
                        {c.code ? `${c.code} · ${c.name}` : c.name}
                      </Link>
                    </li>
                  ))}
                </ul>
              </dd>
            </>
          ) : null}
          <dt>{t`Kind`}</dt>
          <dd>{labels.kind[asset.kind as keyof typeof labels.kind] ?? asset.kind}</dd>
          {asset.category_id ? (
            <>
              <dt>{t`Category`}</dt>
              <dd data-testid="asset-category">{categoryName(asset.category_id)}</dd>
            </>
          ) : null}
          {/* Contracts §183.3: «High» is said in the header; the others stay with the facts. */}
          {criticality && criticality !== "high" ? (
            <>
              <dt>{t`Criticality`}</dt>
              <dd data-testid="asset-criticality">{criticalityWord[criticality]}</dd>
            </>
          ) : null}
          <dt>{t`Manufacturer`}</dt>
          <dd>{asset.manufacturer ?? "—"}</dd>
          <dt>{t`Model`}</dt>
          <dd>{asset.model ?? "—"}</dd>
          <dt>{t`Serial number`}</dt>
          <dd className="ui-mono">{asset.serial ?? "—"}</dd>
        </dl>
      </div>

      {/* Contracts §183.1: with no note written, the way to add one sits under the facts (§153). */}
      {note === null ? <MachineNote asset={asset} /> : null}

      {/* Contracts §84.2: the warranty badge, the vendor one tap away, the service contract. */}
      <AssetWarranty assetId={asset.id} />

      {/* Contracts §45: how much of the card is filled in, and what a manager could add. */}
      <AssetCompleteness asset={asset} />

      {/* Contracts §41: the custom fields of the asset, edited inline by managers and up. */}
      <CustomFieldsSection
        entity="asset"
        entityId={asset.id}
        siteId={asset.site_id}
        mayEdit={manager}
      />

      <section className="wo__section asset__qr" aria-labelledby="asset-qr-title">
        <h2 id="asset-qr-title" className="wo__section-title">
          <Trans>Label</Trans>
        </h2>
        <div className="asset__qr-row">
          {instanceId ? (
            <AssetQrImage
              id={asset.id}
              instanceId={instanceId}
              className="asset__qr-image"
              label={t`QR code of ${name}`}
            />
          ) : (
            <p className="ui-muted asset__qr-wait">
              <Trans>The QR appears once the server has been reached.</Trans>
            </p>
          )}
          <div className="asset__qr-text">
            <span className="asset__qr-code ui-mono">{code ?? t`Numbering…`}</span>
            <Link to={`/assets/labels?ids=${asset.id}`} className="ui-btn ui-btn--secondary">
              {t`Print label`}
            </Link>
          </div>
        </div>
      </section>

      {/* Contracts §102.3: the purchase, the current value and the maintenance so far; for a
          manager or an administrator it is a row of its own. */}
      {managerRole ? null : <AssetValueSection asset={asset} />}
    </>
  );

  /** Every row the role may have, in the order of its screen (contracts §183.2). */
  const specs: Record<RowKey, RowSpec> = {
    "work-orders": {
      shown: !operator,
      title: <Trans>Work orders</Trans>,
      count: [openCount > 0 ? t`${openCount} open` : null, mine.length > 0 ? mine.length : null]
        .filter((part) => part !== null)
        .join(" · "),
      defaultOpen: true,
      body: woBody,
    },
    meters: {
      shown: metersOn && readsLikeTech,
      title: <Trans>Meters</Trans>,
      count: countOf(meterRows.length),
      defaultOpen: false,
      openWhen: wantsReading,
      body: <MetersSection assetId={asset.id} siteId={asset.site_id} />,
    },
    parts: {
      shown: partsOn && readsLikeTech,
      title: <Trans>Parts and BOM</Trans>,
      count: countOf(bomOf(partData, asset).lines.length),
      defaultOpen: false,
      body: <AssetPartsSection asset={asset} />,
    },
    documents: {
      shown: documentsOn,
      title: <Trans>Documents</Trans>,
      count: countOf(documentCount),
      defaultOpen: false,
      body: <DocumentsSection entity="asset" entityId={asset.id} siteId={asset.site_id} />,
    },
    downtime: {
      shown: true,
      title: <Trans>Downtime</Trans>,
      count:
        stopCount > 0
          ? t`${plural(stopCount, { one: "# stop · 90 days", other: "# stops · 90 days" })}`
          : null,
      defaultOpen: managerRole || stopped,
      body: (
        <>
          <DowntimeBlock asset={asset} />
          {/* Contracts §181.2: the mechanisms the machine's LineKeeper device knows, as chips. */}
          <MachineMap asset={asset} />
          {/* Contracts §55: failures, MTBF, MTTR, availability; technicians and up. */}
          <AssetReliability asset={asset} />
          {/* Contracts §181.1: what the machine's LineKeeper device has saved, and its cabinet. */}
          <DeviceReadiness asset={asset} />
        </>
      ),
    },
    value: {
      shown: managerRole,
      title: <Trans>Value</Trans>,
      defaultOpen: false,
      body: <AssetValueSection asset={asset} />,
    },
    positions: {
      shown: readsLikeTech && (asset.kind === "position" || positionRows.length > 0),
      title: asset.kind === "position" ? <Trans>Component</Trans> : <Trans>Positions</Trans>,
      count: countOf(positionRows.length),
      defaultOpen: false,
      body: (
        <>
          <PositionSection asset={asset} assets={data.assets} />
          <PositionsList asset={asset} assets={data.assets} />
        </>
      ),
    },
    details: { shown: true, title: <Trans>Details</Trans>, defaultOpen: false, body: detailsBody },
    history: {
      shown: true,
      title: <Trans>History</Trans>,
      defaultOpen: false,
      body: (
        <>
          <AssetHistory asset={asset} assets={data.assets} />
          <VoiceNotes entity="asset" entityId={asset.id} mayAdd={mayRecord} />
          <CommentsSection entity="asset" entityId={asset.id} siteId={asset.site_id} list={false} />
        </>
      ),
    },
    "last-repairs": {
      shown: operator && lastRepairs.length > 0,
      title: <Trans>Last repairs</Trans>,
      count: newestRepair
        ? `${fieldString(newestRepair, "number") ?? t`Not numbered yet`} · ${new Intl.DateTimeFormat(
            i18n.locale,
            { month: "short", day: "numeric" },
          ).format(closedAt(newestRepair))}`
        : null,
      defaultOpen: false,
      body: repairsBody,
    },
  };
  const rows = ROW_ORDER[roleGroup].map((key) => ({ key, ...specs[key] })).filter((r) => r.shown);
  const card = (row: (typeof rows)[number]) => (
    <CardSection
      key={row.key}
      sectionKey={row.key}
      title={row.title}
      count={row.count}
      defaultOpen={row.defaultOpen}
      openWhen={row.openWhen}
    >
      {row.body}
    </CardSection>
  );

  // ----- the action bar (contracts §183.4) -----
  const bar: BarAction[] = [];
  if (siteRole !== null && siteRole !== "viewer") {
    if (technician)
      bar.push({
        key: "new-work-order",
        label: t`New work order`,
        testId: "asset-new-work-order",
        to: `/work-orders/new?asset=${asset.id}`,
      });
    if (mayQuick)
      bar.push({
        key: "quick-fix",
        label: t`Quick fix`,
        testId: "asset-quick-fix",
        onSelect: () => setQuickFixing(true),
      });
    if (mayReport)
      bar.push({
        key: "report",
        label: t`Report a problem`,
        testId: "asset-report",
        to: `/requests/new?asset=${asset.id}`,
      });
    if (mayRemark)
      bar.push({
        key: "remark",
        label: t`Tell the mechanic`,
        testId: "asset-remark",
        to: `/remarks/new?asset=${asset.id}`,
      });
    if (mayCheck)
      bar.push({
        key: "check",
        label: t`Check the machine`,
        testId: "asset-check",
        to: inspectionNewPath(asset.id),
      });
    if (mayAddMeterReading)
      bar.push({
        key: "add-reading",
        label: t`Add reading`,
        testId: "asset-add-reading",
        to: `/assets/${asset.id}?reading=first#asset-meters-title`,
      });
    bar.push({
      key: "print-label",
      label: t`Print label`,
      testId: "asset-print-label",
      to: `/assets/labels?ids=${asset.id}`,
    });
  }
  // The operator's scan landing has its own two tiles: the same buttons twice is one too many.
  const showBar = bar.length > 0 && !(fromScan && operator);
  // Below 900 px the first button and ⋯; from 900 the first three, and ⋯ when more remain.
  const inBar = bar.slice(0, narrow ? 1 : 3);
  const barMenu: PageMenuItem[] = bar.slice(inBar.length).map((action) => ({
    key: action.key,
    label: action.label,
    testId: action.testId,
    onSelect: action.onSelect ?? (() => navigate(action.to ?? "")),
  }));

  // Contracts §183.3: Edit (a link in the header from 900 px), History, Save as template…,
  // Connect device… — the page's ⋯ menu.
  const headerMenu: PageMenuItem[] = [
    ...(manager
      ? [
          {
            key: "edit",
            label: t`Edit`,
            narrowOnly: true,
            testId: "asset-edit-menu",
            onSelect: () => navigate(`/assets/${asset.id}/edit`),
          },
        ]
      : []),
    ...historyItem.items,
    ...templateItem.items,
    ...connectItem.items,
  ];

  return (
    <div className="asset" data-testid="asset">
      <PageHeader
        title={name}
        label={
          <>
            <span className="ui-mono asset__code" data-testid="asset-code">
              {code ?? t`Numbering…`}
            </span>
            {` · ${labels.kind[asset.kind as keyof typeof labels.kind] ?? asset.kind}`}
          </>
        }
        actions={
          <>
            <span className="asset__badges">
              <AssetStatusBadge status={asset.status} testId="asset-status" />
              {criticality === "high" ? (
                <span className="asset__crit" data-criticality="high">
                  {t`· critical to the line`}
                </span>
              ) : null}
            </span>
            {/* Contracts §183.3: from 900 px Edit is a link here; below, the rail's ⋯ has it. */}
            {manager ? (
              <Link
                to={`/assets/${asset.id}/edit`}
                className="ui-btn ui-btn--secondary ui-btn--sm asset__edit"
                data-testid="asset-edit"
              >
                {t`Edit`}
              </Link>
            ) : null}
          </>
        }
        menu={headerMenu}
      />

      {/* Contracts §183.1: two lines under the header — where the machine stands, its check. */}
      <p className="asset__where" data-testid="asset-location">
        {path.length === 0 ? (
          <span className="ui-muted">{t`No location`}</span>
        ) : (
          path.map((p, i) => (
            <span key={p.id}>
              {i > 0 ? " / " : null}
              <Link to={`/locations/${p.id}`}>{p.name}</Link>
            </span>
          ))
        )}
      </p>
      {showCheck && machineCheck.procedure ? (
        <div className="asset__check">
          <span className="ui-muted">{t`Operator check`}</span>
          <div data-testid="asset-check-procedure">
            <Link to={`/procedures/${machineCheck.procedure.id}`}>
              {machineCheck.procedure.title}
            </Link>
            {checkDue ? (
              <CheckDueLine
                due={checkDue}
                withSince
                className="asset__check-last asset__check-due"
                testId="asset-check-due"
              />
            ) : null}
            {machineCheck.last ? (
              <LastCheckLine
                last={machineCheck.last}
                className="ui-muted asset__check-last"
                testId="asset-check-last"
              />
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Contracts §153: the pinned note comes first, before the landing and the rows. */}
      {note !== null ? <MachineNote asset={asset} /> : null}

      {/* Contracts §169.4: three remarks in 14 days suggest a work order. */}
      <RemarkRepeatNote assetId={asset.id} siteId={asset.site_id} />

      {fromScan ? <ScanLanding asset={asset} /> : null}

      {/* Contracts §106.5: a tool's state, Check out / Check in and its history, first. */}
      <ToolSection asset={asset} />

      {twoColumns ? (
        <>
          <div className="asset__cols">
            <div className="asset__col">{rows.filter((r) => LEFT_COLUMN.has(r.key)).map(card)}</div>
            <div className="asset__col">
              {rows.filter((r) => !LEFT_COLUMN.has(r.key) && r.key !== "history").map(card)}
            </div>
          </div>
          {rows.filter((r) => r.key === "history").map(card)}
        </>
      ) : (
        <div className="asset__rows">{rows.map(card)}</div>
      )}

      {/* Contracts §45: the per-field conflicts the merge noted for this asset (technician+). */}
      <ConflictNotes entity="asset" entityId={asset.id} />
      <DeleteAction entity="asset" id={asset.id} />

      {showBar ? (
        <nav
          className="wo__actions asset__actions asset__bar"
          aria-label={t`Asset actions`}
          data-testid="asset-actions"
        >
          {/* Contracts §166.8: the Quick fix sheet takes the buttons' place, as the request page's sheets do. */}
          {mayQuick ? (
            <QuickFixPanel
              asset={{ id: asset.id, site_id: asset.site_id }}
              open={quickFixing}
              onClose={() => setQuickFixing(false)}
              testId="asset-quick-fix-saved"
            />
          ) : null}
          {quickFixing ? null : (
            <div className="wo__buttons">
              {inBar.map((action, i) => (
                <BarButton key={action.key} action={action} first={i === 0} />
              ))}
              {barMenu.length > 0 ? (
                <PageMenu items={barMenu} label={t`More actions`} testId="asset-more" />
              ) : null}
            </div>
          )}
        </nav>
      ) : null}

      {/* Contracts §117, §85.2, §146.1: the dialogs the page's ⋯ items open. */}
      {historyItem.element}
      {templateItem.element}
      {connectItem.element}

      {enlarged && photoSrc ? (
        <Dialog
          title={name}
          onClose={() => setEnlarged(false)}
          closeLabel={t`Close`}
          className="asset__lightbox"
          actions={
            <Button onClick={() => setEnlarged(false)}>
              <Trans>Close</Trans>
            </Button>
          }
        >
          <img src={photoSrc} alt={name} className="asset__lightbox-img" />
        </Dialog>
      ) : null}
    </div>
  );
}

/** One button of the action bar: a link, or a button that opens a sheet; the first is the main one. */
function BarButton({ action, first }: { action: BarAction; first: boolean }) {
  const className = first ? "ui-btn ui-btn--primary" : "ui-btn ui-btn--secondary";
  const testId = first ? "asset-primary" : action.testId;
  return action.to ? (
    <Link to={action.to} className={className} data-testid={testId} data-action={action.key}>
      {action.label}
    </Link>
  ) : (
    <Button
      variant={first ? "primary" : undefined}
      onClick={action.onSelect}
      data-testid={testId}
      data-action={action.key}
    >
      {action.label}
    </Button>
  );
}

/** One work order on the asset; `inRound`: the asset is one of a round's others (§62). */
function WoLine({ wo, inRound = false }: { wo: EditableState; inRound?: boolean }) {
  const { t } = useLingui();
  const number = fieldString(wo, "number") ?? t`Not numbered yet`;
  const title = fieldString(wo, "title") ?? "";
  const status = statusOf(wo);
  return (
    <li className="asset__wo" data-in-round={inRound || undefined}>
      <Link to={`/work-orders/${wo.entity_id}`} className="asset__wo-link">
        <span className="ui-mono asset__wo-number">{number}</span>
        <span className="asset__wo-title">{title}</span>
        {inRound ? (
          <span className="ui-muted asset__wo-round" data-testid="asset-wo-round">
            {t`in round ${number}`}
          </span>
        ) : null}
      </Link>
      <WoStatusBadge status={status} />
    </li>
  );
}
