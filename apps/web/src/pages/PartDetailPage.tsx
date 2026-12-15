// `/parts/:id` (plan 4.2, 4.4; contracts §35), technician and up: one long page — the header
// (code, name, the bin large in mono, the stock now with its lamp), the photo (managers add or
// replace it), the facts (manufacturer, part number, unit, unit cost, minimum, category,
// storeroom), Receive… and Adjust… for managers (each one `inventory_movement` append: a receipt,
// or an adjustment computed against the replica's stock or given as a signed delta with a
// required note), Use in a work order… for technicians and up (contracts §36: one consumption
// append on an open work order, `UseInWorkOrder.tsx`), the Movements (newest first, with the
// running stock and the work order link), the Compatible machines (managers add and remove), the
// label with Print label, and Edit. Contracts §84.3: the vendor among the facts and beside the
// Reorder line. Contracts §72.1: the maximum among the facts, the Reorder
// quantity under the stock (up to the maximum once the stock is at or below the minimum) and the
// «Over max» badge. Contracts §76.5: an org-wide part carries the «All sites» chip, its stock now
// is the person's sites summed with a Stock by site breakdown (each site against the same minimum
// and maximum, its own reorder), Receive… / Adjust… / Use in a work order… act on one site's
// storeroom (a Site select when the person has more than one), the movements name their site, and
// it fits machines of any site the person may fit parts at. Contracts §94: a manager at a site sets
// an org-wide part's own minimum and maximum there (Stock by site → Limits…); a manager merges
// duplicates into this part (Merge duplicates…, `PartMergeSheet`) and the page lists the parts
// merged here (finishing a merge that is not complete); a merged part's page says where it went;
// Receive… takes a delivery in packs («In packs of 10»). Contracts §109: a receipt from a PO links
// its PO; Reserve for a work order… beside Use in a work order…. Contracts §145: opened from a scan
// (`?from=scan`) a technician and up sees **Reorder** under the stock — a draft purchase order line
// for what the auto-PO would order were the box empty (`ScanReorder`).

import "./assets.css";
import "./parts.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  canWrite,
  isCountUnit,
  type MovementReason,
  maxBelowMin,
  packReceipt,
  reorderQty,
  unitPriceFits,
} from "@lkup/schema";
import { Button, Dialog, EmptyState, Field, Input, PageHeader, Select, Textarea } from "@lkup/ui";
import { type ChangeEvent, type FormEvent, useId, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { formatWhen } from "../components/DowntimeBlock.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { PartMergeSheet } from "../components/PartMergeSheet.tsx";
import { PartQrImage } from "../components/PartQr.tsx";
import { PartReservations } from "../components/PartReservations.tsx";
import { PartStorerooms, RoomSelect, roomLabel } from "../components/PartStorerooms.tsx";
import { RecordHistoryButton } from "../components/RecordHistory.tsx";
import { ReserveFromPartSheet } from "../components/ReserveFromPart.tsx";
import { ScanReorder } from "../components/ScanReorder.tsx";
import { UseInWorkOrderSheet } from "../components/UseInWorkOrder.tsx";
import { VendorFact } from "../components/VendorFact.tsx";
import { PartOffers, ReorderFrom } from "../components/VendorOffers.tsx";
import { type AssetRow, compareAssets } from "../lib/asset-tree.ts";
import { useAssetData, useInstanceId } from "../lib/assets.tsx";
import { useAttach, useBlobSrc } from "../lib/blobs.ts";
import { useCategoryName } from "../lib/categories.tsx";
import { readNumber } from "../lib/part-import.ts";
import {
  compatibilityWrite,
  formatQty,
  formatUnitPrice,
  isLiveMovementRow,
  isOrgWide,
  type MovementRow,
  mayFitParts,
  mayMove,
  mayWriteParts,
  movementWrite,
  OrgWideChip,
  type PartData,
  type PartRow,
  type PartSiteLimitsRow,
  PartsGate,
  useCurrency,
  useMovementReasonLabels,
  usePartData,
} from "../lib/parts.tsx";
import { mayDraftPo, type PurchasingData, usePurchasing } from "../lib/purchasing.ts";
import { mayReserve, type ReservationData, useReservationData } from "../lib/reservations.ts";
import { usePersonNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";
import { StockCell } from "./PartsPage.tsx";
import { formatDateTime } from "./settings/shared.tsx";

export function PartDetailPage() {
  return (
    <PartsGate>
      <PartDetail />
    </PartsGate>
  );
}

function PartDetail() {
  const { t } = useLingui();
  const { id = "" } = useParams();
  const sync = useSync();
  const data = usePartData();
  const part = data.partById.get(id);
  if (!part) {
    // Contracts §94.2: a merged duplicate's page (an old label, a link) says where it went.
    const gone = data.allParts.find((p) => p.id === id && p.deleted && p.merged_into_id);
    const into = gone?.merged_into_id ? data.partById.get(gone.merged_into_id) : undefined;
    if (gone && into) {
      const goneLabel = gone.code ?? gone.name;
      const intoLabel = into.code ?? into.name;
      return (
        <>
          <PageHeader title={gone.name} />
          <EmptyState
            title={<Trans>Merged into {intoLabel}</Trans>}
            description={
              <Trans>
                {goneLabel} was a duplicate; its stock, machines and history now belong to{" "}
                {intoLabel}.
              </Trans>
            }
            action={
              <Link
                to={`/parts/${into.id}`}
                className="ui-btn ui-btn--primary"
                data-testid="part-merged-into"
              >
                {t`Open ${intoLabel}`}
              </Link>
            }
          />
        </>
      );
    }
    if (!sync.ready) {
      return <OpeningDatabase />;
    }
    return (
      <>
        <PageHeader title={t`Part`} />
        <EmptyState
          title={<Trans>Part not found</Trans>}
          description={
            <Trans>
              It may belong to another site, or it has not reached this device yet. Sync and try
              again.
            </Trans>
          }
          action={
            <Link to="/parts" className="ui-btn ui-btn--secondary">
              {t`Back to parts`}
            </Link>
          }
        />
      </>
    );
  }
  return <PartScreen part={part} data={data} />;
}

type Sheet = "receive" | "adjust" | "use" | "reserve" | null;

/** The parts merged into this one that a merge still has work for (contracts §94.2). */
function unfinishedMerges(part: PartRow, data: PartData): string[] {
  return data.allParts
    .filter((p) => p.merged_into_id === part.id)
    .filter((p) => !p.deleted || data.stockOf(p.id) !== 0)
    .map((p) => p.id);
}

function PartScreen({ part, data }: { part: PartRow; data: PartData }) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const assets = useAssetData();
  const currency = useCurrency();
  const categoryName = useCategoryName();
  const [params] = useSearchParams();
  const instanceId = useInstanceId();
  const attach = useAttach();
  const photoSrc = useBlobSrc(part.photo_blob_sha);
  const fileId = useId();
  const siteSelectId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [enlarged, setEnlarged] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [sheet, setSheet] = useState<Sheet>(null);
  const [merging, setMerging] = useState<"pick" | "finish" | null>(null);

  const manager = mayWriteParts(actor, part.site_id);
  const orgWide = isOrgWide(part);
  const siteName = (id: string) => assets.siteById.get(id)?.name ?? "";
  // Contracts §76.5: the sites whose storeroom this page acts on — a site's part its own; an
  // org-wide part every site of the person's whose storeroom is on this device and where they may
  // move stock at all.
  const actSites = useMemo(() => {
    if (!orgWide) return part.site_id ? [part.site_id] : [];
    return (actor?.site_ids ?? [])
      .filter(
        (s) =>
          data.storeroomBySite.has(s) &&
          (["consumption", "receipt", "adjustment"] as const).some((r) => mayMove(actor, s, r)),
      )
      .sort((a, b) =>
        (assets.siteById.get(a)?.name ?? "").localeCompare(assets.siteById.get(b)?.name ?? ""),
      );
  }, [orgWide, part.site_id, actor, data.storeroomBySite, assets.siteById]);
  const [chosenSite, setChosenSite] = useState<string | null>(null);
  const actSite = orgWide
    ? chosenSite !== null && actSites.includes(chosenSite)
      ? chosenSite
      : (actSites[0] ?? null)
    : part.site_id;
  const site = actSite ? assets.siteById.get(actSite) : undefined;
  // Contracts §100.6: the act storeroom — the site's default unless the person picks another.
  const actRooms = actSite ? data.roomsOfSite(actSite) : [];
  const [chosenRoom, setChosenRoom] = useState<string | null>(null);
  const storeroom =
    actRooms.find((r) => r.id === chosenRoom) ??
    (actSite ? data.storeroomBySite.get(actSite) : undefined);
  const siteStock = data.stockAt(part.id, actSite);
  // With several storerooms the sheets read the act storeroom's stock (an adjustment by count).
  const actStock =
    actRooms.length > 1 && storeroom ? data.stockIn(part.id, storeroom.id) : siteStock;
  // Contracts §105.2: what the open work orders hold lowers available, not on-hand; Reorder reads
  // available (§105.9).
  const reserved = useReservationData(data);
  const heldHere = orgWide ? 0 : reserved.heldAt(part.id, null);
  const reorder = orgWide ? null : reorderQty(reserved.availableAt(part.id, null), part);
  const movements = useMemo(
    () => data.movements.filter((m) => m.part_id === part.id),
    [data.movements, part.id],
  );
  const roomNameOf = useMemo(() => movementRoomName(movements, data), [movements, data]);
  const mayReceive = mayMove(actor, actSite, "receipt") && storeroom !== undefined;
  const mayAdjust = mayMove(actor, actSite, "adjustment") && storeroom !== undefined;
  const mayUse = mayMove(actor, actSite, "consumption") && storeroom !== undefined;
  // Contracts §109.5: reserve this part for a work order of the act site from the act storeroom.
  const mayReserveHere = mayReserve(actor, actSite) && storeroom !== undefined;
  // Contracts §145.1: Reorder only from a scan, for whoever may draft a purchase order at the act site.
  const scanReorder =
    params.get("from") === "scan" && actSite !== null && mayDraftPo(actor, actSite) && storeroom
      ? { siteId: actSite, storeroomId: storeroom.id }
      : null;

  async function onPhoto(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setPhotoBusy(true);
    setPhotoError(null);
    try {
      const { sha } = await attach({ entity: "asset", entity_id: part.id, kind: "photo", file });
      await sync.write({
        entity: "part",
        entity_id: part.id,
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

  const name = part.name;
  const code = part.code;
  return (
    <div className="part" data-testid="part">
      <PageHeader
        title={name}
        label={
          <>
            <span className="ui-mono part__code" data-testid="part-code">
              {code ?? t`Numbering…`}
            </span>
            {orgWide ? <OrgWideChip /> : null}
          </>
        }
        actions={
          // Contracts §117: the record's history, from the server's change log.
          <RecordHistoryButton entity="part" id={part.id} />
        }
      />

      <div className="part__head">
        <div className="part__bin">
          <span className="part__bin-label">{t`Bin`}</span>
          <span className="ui-mono part__bin-value" data-testid="part-bin">
            {part.bin ?? "—"}
          </span>
        </div>
        <div className="part__stock">
          <span className="part__stock-label">
            {orgWide ? t`Stock now, your sites` : t`Stock now`}
          </span>
          {orgWide ? (
            // the sum has no minimum of its own: each site is held against it in Stock by site
            <StockCell
              part={{ ...part, min_qty: null, max_qty: null }}
              data={data}
              locale={i18n.locale}
              large
            />
          ) : (
            <StockCell part={part} data={data} locale={i18n.locale} large showMin />
          )}
          {heldHere > 0 ? (
            <p className="part__available" data-testid="part-available">
              <Trans>
                Available {formatQty(reserved.availableAt(part.id, null), part.unit, i18n.locale)} ·
                reserved {formatQty(heldHere, part.unit, i18n.locale)}
              </Trans>
            </p>
          ) : null}
          {reorder !== null ? (
            <p className="part__reorder" data-testid="part-reorder">
              <Trans>Reorder {formatQty(reorder, part.unit, i18n.locale)}</Trans>
              {/* Contracts §101.4: the preferred offer's vendor, price and lead time (§84.3 without one). */}
              <ReorderFrom
                part={part}
                siteId={part.site_id}
                variant="line"
                testId="part-reorder-vendor"
              />
            </p>
          ) : null}
        </div>
        {scanReorder ? (
          <ScanReorder
            part={part}
            data={data}
            siteId={scanReorder.siteId}
            storeroomId={scanReorder.storeroomId}
            held={reserved.held}
          />
        ) : null}
      </div>

      <div className="asset__top">
        <section className="asset__photo" aria-label={t`Photo`}>
          {part.photo_blob_sha ? (
            photoSrc ? (
              <button
                type="button"
                className="asset__photo-button"
                onClick={() => setEnlarged(true)}
                aria-label={t`Enlarge the photo`}
              >
                <img src={photoSrc} alt={name} data-testid="part-photo" />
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
                data-testid="part-photo-input"
              />
              <Button size="sm" disabled={photoBusy} onClick={() => fileInput.current?.click()}>
                {photoBusy ? (
                  <Trans>Uploading…</Trans>
                ) : part.photo_blob_sha ? (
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
          <dt>{t`Manufacturer`}</dt>
          <dd>{part.manufacturer ?? "—"}</dd>
          <dt>{t`Manufacturer part number`}</dt>
          <dd className="ui-mono">{part.manufacturer_part_no ?? "—"}</dd>
          <dt>{t`Unit`}</dt>
          <dd>{part.unit}</dd>
          <dt>{t`Unit cost`}</dt>
          <dd className="ui-mono" data-testid="part-cost">
            {part.unit_cost === null ? "—" : formatUnitPrice(part.unit_cost, i18n.locale, currency)}
          </dd>
          <dt>{t`Minimum`}</dt>
          <dd className="ui-mono">
            {part.min_qty === null ? (
              <span className="ui-muted">{t`No minimum`}</span>
            ) : (
              formatQty(part.min_qty, part.unit, i18n.locale)
            )}
          </dd>
          <dt>{t`Maximum`}</dt>
          <dd className="ui-mono" data-testid="part-max">
            {part.max_qty === null ? (
              <span className="ui-muted">{t`No maximum`}</span>
            ) : (
              formatQty(part.max_qty, part.unit, i18n.locale)
            )}
          </dd>
          {/* Contracts §84.3: the part's vendor, its phone one tap away. */}
          <VendorFact vendorId={part.vendor_id} />
          {part.category_id ? (
            <>
              <dt>{t`Category`}</dt>
              <dd data-testid="part-category">{categoryName(part.category_id)}</dd>
            </>
          ) : null}
          <dt>{t`Storeroom`}</dt>
          <dd>
            {storeroom ? (
              `${actRooms.length > 1 ? roomLabel(storeroom) : storeroom.name} · ${site?.name ?? ""}`
            ) : orgWide && actSites.length === 0 ? (
              <span className="ui-muted">{t`All sites`}</span>
            ) : (
              <span className="ui-muted">{t`The storeroom has not reached this device yet.`}</span>
            )}
          </dd>
          {part.description ? (
            <>
              <dt>{t`Description`}</dt>
              <dd>{part.description}</dd>
            </>
          ) : null}
        </dl>
      </div>

      {orgWide ? (
        <SiteStock part={part} data={data} siteName={siteName} reserved={reserved} />
      ) : null}

      {/* Contracts §100.5: stock, limits, value and transfers by storeroom. */}
      <PartStorerooms
        part={part}
        data={data}
        sites={orgWide ? actSites : part.site_id ? [part.site_id] : []}
        siteName={siteName}
        availableIn={reserved.availableIn}
      />

      {/* Contracts §105.9: what the open work orders hold of this part. */}
      <PartReservations part={part} data={data} reserved={reserved} siteName={siteName} />

      {part.merged_into_id ? (
        // contracts §94.2: a merge that has not finished yet (this is the duplicate)
        <p className="ui-muted part__note" data-testid="part-merging">
          <Trans>
            This part is being merged into another one. Open that part to finish the merge.
          </Trans>{" "}
          <Link to={`/parts/${part.merged_into_id}`}>{t`Open it`}</Link>
        </p>
      ) : null}

      <section className="wo__section" aria-labelledby="part-moves-title">
        <h2 id="part-moves-title" className="wo__section-title">
          <Trans>Movements</Trans>
        </h2>
        {orgWide && actSites.length > 1 && sheet === null ? (
          <Field label={t`Site`} htmlFor={siteSelectId} className="part__act-site">
            <Select
              id={siteSelectId}
              value={actSite ?? ""}
              onChange={(e) => setChosenSite(e.target.value)}
              data-testid="part-act-site"
            >
              {actSites.map((s) => (
                <option key={s} value={s}>
                  {siteName(s)}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        {sheet === null ? (
          <RoomSelect
            rooms={actRooms}
            value={storeroom?.id ?? ""}
            onChange={setChosenRoom}
            testId="part-act-room"
          />
        ) : null}
        {mayReceive || mayAdjust || mayUse || mayReserveHere ? (
          sheet === null ? (
            <div className="part__buttons">
              {mayUse ? (
                <Button
                  variant={mayReceive ? "secondary" : "primary"}
                  onClick={() => setSheet("use")}
                  data-testid="part-use"
                >
                  <Trans>Use in a work order…</Trans>
                </Button>
              ) : null}
              {mayReserveHere ? (
                <Button onClick={() => setSheet("reserve")} data-testid="part-reserve">
                  <Trans>Reserve for a work order…</Trans>
                </Button>
              ) : null}
              {mayReceive ? (
                <Button
                  variant="primary"
                  onClick={() => setSheet("receive")}
                  data-testid="part-receive"
                >
                  <Trans>Receive…</Trans>
                </Button>
              ) : null}
              {mayAdjust ? (
                <Button onClick={() => setSheet("adjust")} data-testid="part-adjust">
                  <Trans>Adjust…</Trans>
                </Button>
              ) : null}
            </div>
          ) : storeroom && actSite && sheet === "use" ? (
            <UseInWorkOrderSheet
              part={part}
              siteId={actSite}
              storeroomId={storeroom.id}
              stock={actStock}
              onDone={() => setSheet(null)}
            />
          ) : storeroom && actSite && sheet === "reserve" ? (
            <ReserveFromPartSheet
              part={part}
              siteId={actSite}
              storeroomId={storeroom.id}
              rooms={actRooms}
              data={data}
              reserved={reserved}
              onDone={() => setSheet(null)}
            />
          ) : storeroom && actSite && (sheet === "receive" || sheet === "adjust") ? (
            <MovementSheet
              kind={sheet}
              part={part}
              siteId={actSite}
              storeroomId={storeroom.id}
              stock={actStock}
              onDone={() => setSheet(null)}
            />
          ) : null
        ) : null}
        <MovementList
          movements={movements}
          part={part}
          siteName={orgWide ? siteName : undefined}
          roomName={roomNameOf}
        />
      </section>

      <PartOffers part={part} />

      <CompatibleMachines part={part} data={data} assets={assets.assets} manager={manager} />

      <section className="wo__section asset__qr" aria-labelledby="part-qr-title">
        <h2 id="part-qr-title" className="wo__section-title">
          <Trans>Label</Trans>
        </h2>
        <div className="asset__qr-row">
          {instanceId ? (
            <PartQrImage
              id={part.id}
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
            <Link to={`/parts/labels?ids=${part.id}`} className="ui-btn ui-btn--secondary">
              {t`Print label`}
            </Link>
          </div>
        </div>
      </section>

      <MergedHere
        part={part}
        data={data}
        manager={manager}
        onFinish={() => setMerging("finish")}
        busy={merging !== null}
      />

      {merging !== null ? (
        <PartMergeSheet
          part={part}
          data={data}
          initial={merging === "finish" ? unfinishedMerges(part, data) : []}
          onDone={() => setMerging(null)}
        />
      ) : null}

      {manager ? (
        <nav
          className="wo__actions asset__actions"
          aria-label={t`Part actions`}
          data-testid="part-actions"
        >
          <div className="wo__buttons">
            <Link to={`/parts/${part.id}/edit`} className="ui-btn ui-btn--secondary">
              {t`Edit`}
            </Link>
            {merging === null && !part.merged_into_id ? (
              <Button onClick={() => setMerging("pick")} data-testid="part-merge">
                <Trans>Merge duplicates…</Trans>
              </Button>
            ) : null}
          </div>
        </nav>
      ) : null}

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

/**
 * Stock by site of an org-wide part (contracts §76.5): one line per site of the person's that has
 * a storeroom or stock on this device, each against the minimum and maximum of that site — the
 * part's own, or the site's own (contracts §94.1, «own limits») — with its own reorder quantity. A
 * manager at the site sets its own limits (Limits…) or goes back to the part's.
 */
function SiteStock({
  part,
  data,
  siteName,
  reserved,
}: {
  part: PartRow;
  data: PartData;
  siteName: (siteId: string) => string;
  /** Contracts §105.9: a site's Reorder reads its available. */
  reserved: ReservationData;
}) {
  const { i18n } = useLingui();
  const actor = useActor();
  const [editing, setEditing] = useState<string | null>(null);
  const bySite = data.stockBySite(part.id);
  const sites = [...new Set([...data.storeroomBySite.keys(), ...bySite.keys()])].sort((a, b) =>
    siteName(a).localeCompare(siteName(b)),
  );
  return (
    <section className="wo__section" aria-labelledby="part-sites-title" data-testid="part-sites">
      <h2 id="part-sites-title" className="wo__section-title">
        <Trans>Stock by site</Trans>
      </h2>
      <ul className="moves part__sites">
        {sites.map((siteId) => {
          const qty = bySite.get(siteId) ?? 0;
          const here = data.partAtSite(part, siteId);
          const row = data.siteLimitsOf(part.id, siteId);
          const reorder = reorderQty(reserved.availableAt(part.id, siteId), here);
          const mayLimit =
            actor !== null &&
            canWrite(actor, "part_site_limits", row ? "update" : "create", { site_id: siteId }).ok;
          return (
            <li key={siteId} className="moves__item" data-testid="part-site" data-site={siteId}>
              <span className="moves__what">
                <span className="moves__reason">{siteName(siteId)}</span>
                {row ? (
                  <span className="moves__meta ui-muted" data-testid="part-site-own">
                    <Trans>own limits</Trans>
                  </span>
                ) : null}
              </span>
              <StockCell part={here} data={{ stockOf: () => qty }} locale={i18n.locale} showMin />
              {reorder !== null ? (
                <span className="moves__meta" data-testid="part-site-reorder">
                  <Trans>Reorder {formatQty(reorder, part.unit, i18n.locale)}</Trans>
                </span>
              ) : null}
              {reorder !== null ? (
                <ReorderFrom
                  part={part}
                  siteId={siteId}
                  variant="line"
                  testId="part-site-reorder-vendor"
                />
              ) : null}
              {mayLimit && editing !== siteId ? (
                <Button
                  size="sm"
                  onClick={() => setEditing(siteId)}
                  data-testid="part-site-limits"
                  aria-label={siteName(siteId)}
                >
                  <Trans>Limits…</Trans>
                </Button>
              ) : null}
              {editing === siteId ? (
                <SiteLimitsSheet
                  part={part}
                  siteId={siteId}
                  siteLabel={siteName(siteId)}
                  row={row}
                  onDone={() => setEditing(null)}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
      <p className="ui-muted part__note">
        <Trans>
          The part's minimum and maximum apply at each site that has no limits of its own.
        </Trans>
      </p>
    </section>
  );
}

/**
 * The own minimum and maximum of an org-wide part at one site (contracts §94.1): a create or an
 * update of its `part_site_limits` row; **Use the part's** removes the row.
 */
function SiteLimitsSheet({
  part,
  siteId,
  siteLabel,
  row,
  onDone,
}: {
  part: PartRow;
  siteId: string;
  siteLabel: string;
  row: PartSiteLimitsRow | undefined;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const ids = { min: useId(), max: useId() };
  const initial = row ?? { min_qty: part.min_qty, max_qty: part.max_qty };
  const [min, setMin] = useState(initial.min_qty === null ? "" : String(initial.min_qty));
  const [max, setMax] = useState(initial.max_qty === null ? "" : String(initial.max_qty));
  const [problem, setProblem] = useState<{ min?: string; max?: string }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function read(text: string): { value: number | null } | { problem: string } {
    const n = readNumber(text);
    if (n === undefined) return { problem: t`Enter a number.` };
    if (n === null) return { value: null };
    if (n < 0) return { problem: t`Cannot be negative.` };
    if (isCountUnit(part.unit) && !Number.isInteger(n)) {
      const unit = part.unit;
      return { problem: t`Whole numbers only for ${unit}.` };
    }
    return { value: n };
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const a = read(min);
    const b = read(max);
    const next: { min?: string; max?: string } = {};
    if ("problem" in a) next.min = a.problem;
    if ("problem" in b) next.max = b.problem;
    if ("value" in a && "value" in b && maxBelowMin(a.value, b.value)) {
      next.max = t`The maximum is below the minimum.`;
    }
    setProblem(next);
    if (next.min || next.max || !("value" in a) || !("value" in b)) return;
    await run(
      row
        ? {
            entity: "part_site_limits",
            entity_id: row.id,
            kind: "update",
            payload: { min_qty: a.value, max_qty: b.value },
          }
        : {
            entity: "part_site_limits",
            kind: "create",
            payload: { site_id: siteId, part_id: part.id, min_qty: a.value, max_qty: b.value },
          },
    );
  }

  async function run(write: Parameters<typeof sync.write>[0]): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await sync.write(write);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="part__sheet"
      onSubmit={save}
      noValidate
      aria-label={t`Limits at ${siteLabel}`}
      data-testid="site-limits-sheet"
    >
      <div className="part__fields">
        <Field label={t`Minimum`} htmlFor={ids.min} optional={t`optional`} error={problem.min}>
          <Input
            id={ids.min}
            value={min}
            inputMode="decimal"
            className="ui-mono"
            disabled={busy}
            invalid={Boolean(problem.min)}
            onChange={(e) => setMin(e.target.value)}
          />
        </Field>
        <Field label={t`Maximum`} htmlFor={ids.max} optional={t`optional`} error={problem.max}>
          <Input
            id={ids.max}
            value={max}
            inputMode="decimal"
            className="ui-mono"
            disabled={busy}
            invalid={Boolean(problem.max)}
            onChange={(e) => setMax(e.target.value)}
          />
        </Field>
      </div>
      <div className="wo__buttons">
        <Button type="submit" variant="primary" disabled={busy}>
          <Trans>Save</Trans>
        </Button>
        {row ? (
          <Button
            disabled={busy}
            onClick={() =>
              void run({
                entity: "part_site_limits",
                entity_id: row.id,
                kind: "delete",
                payload: {},
              })
            }
            data-testid="site-limits-reset"
          >
            <Trans>Use the part's</Trans>
          </Button>
        ) : null}
        <Button disabled={busy} onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </form>
  );
}

/**
 * The parts merged into this one (contracts §94.2): links to their pages (each says where it
 * went), and for a manager **Finish the merge** while one is still live (an interrupted merge) or
 * holds stock again (a movement written offline before the merge reached the phone).
 */
function MergedHere({
  part,
  data,
  manager,
  busy,
  onFinish,
}: {
  part: PartRow;
  data: PartData;
  manager: boolean;
  busy: boolean;
  onFinish: () => void;
}) {
  const { i18n } = useLingui();
  const merged = data.allParts.filter((p) => p.merged_into_id === part.id);
  if (merged.length === 0) return null;
  const unfinished = unfinishedMerges(part, data);
  return (
    <section className="wo__section" aria-labelledby="part-merged-title" data-testid="part-merged">
      <h2 id="part-merged-title" className="wo__section-title">
        <Trans>Merged into this part</Trans>
      </h2>
      <ul className="fits">
        {merged.map((p) => (
          <li key={p.id} className="fits__item" data-testid="part-merged-item" data-part={p.id}>
            <Link to={`/parts/${p.id}`} className="fits__link">
              <span className="ui-mono fits__code">{p.code ?? "—"}</span>
              <span className="fits__name">{p.name}</span>
            </Link>
            {unfinished.includes(p.id) ? (
              <span className="moves__meta ui-muted">
                {p.deleted ? (
                  <Trans>stock left: {formatQty(data.stockOf(p.id), part.unit, i18n.locale)}</Trans>
                ) : (
                  <Trans>not finished</Trans>
                )}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      {manager && unfinished.length > 0 && !busy ? (
        <div className="docs-section__actions">
          <Button size="sm" onClick={onFinish} data-testid="part-merge-finish">
            <Trans>Finish the merge</Trans>
          </Button>
        </div>
      ) : null}
    </section>
  );
}

type AdjustMode = "count" | "delta";

/** Receive… and Adjust… (contracts §35): one movement append each. */
function MovementSheet({
  kind,
  part,
  siteId,
  storeroomId,
  stock,
  onDone,
}: {
  kind: "receive" | "adjust";
  part: PartRow;
  /** The storeroom's site (contracts §76.5: an org-wide part's stock is per site). */
  siteId: string;
  storeroomId: string;
  stock: number;
  onDone: () => void;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const ids = { qty: useId(), cost: useId(), note: useId(), mode: useId(), pack: useId() };
  const [qty, setQty] = useState("");
  // Contracts §94.3: a delivery counted in packs — «In packs of 10» turns 3 into 30.
  const [pack, setPack] = useState("");
  const [packProblem, setPackProblem] = useState<string | null>(null);
  const [costTouched, setCostTouched] = useState(false);
  const [cost, setCost] = useState(part.unit_cost === null ? "" : String(part.unit_cost));
  const [mode, setMode] = useState<AdjustMode>("count");
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [noteProblem, setNoteProblem] = useState<string | null>(null);
  const [costProblem, setCostProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const receiving = kind === "receive";
  const typed = readNumber(qty);
  const perPack = receiving ? readNumber(pack) : null;
  const inPacks = typeof perPack === "number" && perPack > 0;
  // in packs the quantity typed is the number of packs; the receipt is packs × the pack's size
  const parsed =
    inPacks && typeof typed === "number"
      ? (packReceipt(typed, perPack, null)?.qty ?? typed * perPack)
      : typed;
  const delta =
    parsed === null || parsed === undefined
      ? null
      : receiving
        ? parsed
        : mode === "count"
          ? parsed - stock
          : parsed;

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    let bad = false;
    if (receiving && perPack === undefined) {
      setPackProblem(t`Enter a number.`);
      bad = true;
    } else if (receiving && typeof perPack === "number" && perPack <= 0) {
      setPackProblem(t`A pack holds more than zero.`);
      bad = true;
    }
    if (parsed === undefined || parsed === null) {
      setProblem(t`Enter a number.`);
      bad = true;
    } else if (isCountUnit(part.unit) && !Number.isInteger(parsed)) {
      // contracts §72.3: a count unit takes whole numbers only
      const unit = part.unit;
      setProblem(t`Whole numbers only for ${unit}.`);
      bad = true;
    } else if (receiving && parsed <= 0) {
      setProblem(t`A receipt is more than zero.`);
      bad = true;
    } else if (!receiving && mode === "count" && parsed < 0) {
      setProblem(t`A count cannot be negative.`);
      bad = true;
    } else if (!receiving && delta === 0) {
      setProblem(t`That is the stock already: nothing to adjust.`);
      bad = true;
    }
    if (!receiving && note.trim() === "") {
      setNoteProblem(t`Say why the stock is corrected.`);
      bad = true;
    }
    const typedCost = receiving ? readNumber(cost) : (part.unit_cost ?? null);
    // contracts §94.3: a price per pack is the unit cost × the pack's size
    const costValue =
      inPacks && typeof typedCost === "number"
        ? (packReceipt(1, perPack, typedCost)?.unit_cost ?? null)
        : typedCost;
    if (receiving && costValue === undefined) {
      setCostProblem(t`Enter a number.`);
      bad = true;
    } else if (receiving && costValue !== null && costValue !== undefined) {
      // contracts §67.1: the unit price as typed, up to four decimal places — never rounded
      if (costValue < 0) {
        setCostProblem(t`Cannot be negative.`);
        bad = true;
      } else if (!unitPriceFits(costValue)) {
        setCostProblem(t`Up to 4 decimal places.`);
        bad = true;
      }
    }
    if (bad || delta === null) return;
    setBusy(true);
    setError(null);
    try {
      const reason: MovementReason = receiving ? "receipt" : "adjustment";
      const packNote =
        inPacks && typeof typed === "number"
          ? t`${formatQty(typed, "", i18n.locale)} packs of ${formatQty(perPack, part.unit, i18n.locale)}`
          : null;
      await sync.write(
        movementWrite({
          site_id: siteId,
          part_id: part.id,
          storeroom_id: storeroomId,
          delta,
          reason,
          note: [packNote, note.trim()].filter(Boolean).join(" · ") || null,
          unit_cost_at: costValue === undefined ? null : costValue,
        }),
      );
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const title = receiving ? t`Receive into the storeroom` : t`Adjust the stock`;
  const preview =
    delta === null
      ? null
      : receiving
        ? inPacks
          ? t`Receives ${formatQty(delta, part.unit, i18n.locale)} · stock after: ${formatQty(stock + delta, part.unit, i18n.locale)}`
          : t`Stock after: ${formatQty(stock + delta, part.unit, i18n.locale)}`
        : t`Change: ${formatQty(delta, part.unit, i18n.locale)} · stock after: ${formatQty(stock + delta, part.unit, i18n.locale)}`;
  return (
    <form
      className="part__sheet"
      onSubmit={onSubmit}
      noValidate
      aria-label={title}
      data-testid={receiving ? "receive-sheet" : "adjust-sheet"}
    >
      <h3 className="wo__sheet-title">{title}</h3>
      <div className="part__fields">
        {!receiving ? (
          <Field label={t`How`} htmlFor={ids.mode}>
            <Select
              id={ids.mode}
              value={mode}
              disabled={busy}
              onChange={(e) => {
                setMode(e.target.value as AdjustMode);
                setProblem(null);
              }}
            >
              <option value="count">{t`A new count (what is on the shelf)`}</option>
              <option value="delta">{t`A change (+ or −)`}</option>
            </Select>
          </Field>
        ) : null}
        {receiving ? (
          <Field
            label={t`In packs of`}
            htmlFor={ids.pack}
            optional={t`optional`}
            hint={t`How many ${part.unit} one pack holds; leave empty to receive single ${part.unit}.`}
            error={packProblem ?? undefined}
          >
            <Input
              id={ids.pack}
              value={pack}
              inputMode="decimal"
              className="ui-mono"
              disabled={busy}
              invalid={packProblem !== null}
              onChange={(e) => {
                setPack(e.target.value);
                setPackProblem(null);
                setProblem(null);
                // the part's cost, shown per pack while it was not typed over
                if (!costTouched && part.unit_cost !== null) {
                  const size = readNumber(e.target.value);
                  setCost(
                    String(
                      typeof size === "number" && size > 0
                        ? Math.round(part.unit_cost * size * 10_000) / 10_000
                        : part.unit_cost,
                    ),
                  );
                }
              }}
              data-testid="receive-pack"
            />
          </Field>
        ) : null}
        <Field
          label={
            receiving
              ? inPacks
                ? t`Packs`
                : t`Quantity`
              : mode === "count"
                ? t`Counted on the shelf`
                : t`Change`
          }
          htmlFor={ids.qty}
          error={problem ?? undefined}
          hint={
            receiving
              ? inPacks
                ? t`Packs of ${formatQty(perPack, part.unit, i18n.locale)}.`
                : t`In ${part.unit}.`
              : mode === "count"
                ? t`The stock now is ${formatQty(stock, part.unit, i18n.locale)}.`
                : t`Negative takes from the shelf, positive adds.`
          }
        >
          <Input
            id={ids.qty}
            value={qty}
            inputMode="decimal"
            className="ui-mono"
            autoFocus
            disabled={busy}
            invalid={problem !== null}
            onChange={(e) => {
              setQty(e.target.value);
              setProblem(null);
            }}
          />
        </Field>
        {receiving ? (
          <Field
            label={inPacks ? t`Price per pack` : t`Unit cost`}
            htmlFor={ids.cost}
            optional={t`optional`}
            hint={
              inPacks
                ? t`Divided by the pack's size into the unit cost.`
                : t`The part's cost unless this delivery differs.`
            }
            error={costProblem ?? undefined}
          >
            <Input
              id={ids.cost}
              value={cost}
              inputMode="decimal"
              className="ui-mono"
              disabled={busy}
              invalid={costProblem !== null}
              onChange={(e) => {
                setCost(e.target.value);
                setCostTouched(true);
                setCostProblem(null);
              }}
            />
          </Field>
        ) : null}
        <Field
          label={t`Note`}
          htmlFor={ids.note}
          optional={receiving ? t`optional` : undefined}
          error={noteProblem ?? undefined}
          className="part__wide"
        >
          <Textarea
            id={ids.note}
            rows={2}
            value={note}
            maxLength={200}
            disabled={busy}
            invalid={noteProblem !== null}
            placeholder={receiving ? t`Supplier, delivery note…` : t`Why the count differs`}
            onChange={(e) => {
              setNote(e.target.value);
              setNoteProblem(null);
            }}
          />
        </Field>
      </div>
      {preview ? (
        <p className="ui-muted part__note" data-testid="movement-preview">
          {preview}
        </p>
      ) : null}
      <div className="wo__buttons">
        <Button type="submit" variant="primary" disabled={busy}>
          {receiving ? <Trans>Receive</Trans> : <Trans>Adjust</Trans>}
        </Button>
        <Button disabled={busy} onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </form>
  );
}

/**
 * Newest first, with the running stock after each live movement; retracted ones struck out. An
 * org-wide part (contracts §76.5, `siteName` given) names each movement's site and runs the stock
 * per storeroom.
 */
/**
 * Contracts §100.5: the storeroom of each movement, named when the part's movements span more than
 * one storeroom of a site (a plant with one storeroom per site sees the list as before).
 */
function movementRoomName(
  movements: readonly MovementRow[],
  data: PartData,
): ((storeroomId: string) => string) | undefined {
  const rooms = new Set(movements.map((m) => m.storeroom_id));
  const sites = new Set(movements.map((m) => m.site_id));
  if (rooms.size <= sites.size) return undefined;
  const byId = new Map(data.allStorerooms.map((r) => [r.id, r]));
  return (id) => {
    const r = byId.get(id);
    return r ? roomLabel(r) : "";
  };
}

function MovementList({
  movements,
  part,
  siteName,
  roomName,
}: {
  movements: MovementRow[];
  part: PartRow;
  siteName?: (siteId: string) => string;
  roomName?: (storeroomId: string) => string;
}) {
  const { t, i18n } = useLingui();
  const reasons = useMovementReasonLabels();
  const people = usePersonNames();
  const workOrders = useLive("work_order");
  const woById = useMemo(() => new Map(workOrders.map((w) => [w.entity_id, w])), [workOrders]);
  // Contracts §109.4: a receipt from a PO links its PO (when this device holds it).
  const purchasing = usePurchasing();
  const now = Date.now();
  // Oldest first for the running total, then shown newest first.
  const withRunning = useMemo(() => {
    const running = new Map<string, number>();
    const perRoom = siteName !== undefined || roomName !== undefined;
    return movements.map((m) => {
      const key = perRoom ? m.storeroom_id : "";
      const now = (running.get(key) ?? 0) + (isLiveMovementRow(m) ? m.delta : 0);
      running.set(key, now);
      return { m, running: now };
    });
  }, [movements, siteName, roomName]);
  if (movements.length === 0) {
    return (
      <p className="ui-muted wo__desc">
        <Trans>No movements yet.</Trans>
      </p>
    );
  }
  return (
    <ul className="moves" data-testid="part-movements">
      {[...withRunning].reverse().map(({ m, running }) => {
        const wo = m.work_order_id ? woById.get(m.work_order_id) : undefined;
        const who = people.get(m.by) ?? t`Someone`;
        const live = isLiveMovementRow(m);
        return (
          <li
            key={m.id}
            className="moves__item"
            data-testid="movement"
            data-reason={m.reason}
            data-retracted={live ? "false" : "true"}
          >
            <span className="moves__what">
              <span className="moves__reason">{reasons[m.reason]}</span>
              <span className="moves__meta ui-muted">
                {formatWhen(m.at, now, i18n.locale)} · {who}
                {siteName ? ` · ${siteName(m.site_id)}` : ""}
                {roomName ? (
                  <span data-testid="movement-room">{` · ${roomName(m.storeroom_id)}`}</span>
                ) : null}
              </span>
              {wo ? (
                <Link to={`/work-orders/${wo.entity_id}`} className="moves__meta">
                  {fieldString(wo, "number") ?? t`Work order`}
                  {" · "}
                  {fieldString(wo, "title") ?? ""}
                </Link>
              ) : null}
              {m.count_id ? (
                <Link
                  to={`/parts/counts/${m.count_id}`}
                  className="moves__meta"
                  data-testid="movement-count"
                >
                  {t`Count session`}
                </Link>
              ) : null}
              {m.po_line_id ? <MovementPo lineId={m.po_line_id} purchasing={purchasing} /> : null}
            </span>
            <span
              className="moves__delta ui-mono"
              data-sign={m.delta < 0 ? "minus" : "plus"}
              title={formatDateTime(m.at, i18n.locale)}
            >
              {m.delta > 0 ? "+" : ""}
              {formatQty(m.delta, part.unit, i18n.locale)}
            </span>
            <span className="moves__running ui-mono" title={t`Stock after`}>
              {live ? formatQty(running, part.unit, i18n.locale) : "—"}
            </span>
            {m.note ? <p className="moves__note ui-muted">{m.note}</p> : null}
          </li>
        );
      })}
    </ul>
  );
}

/** «PO-12» linking the PO a receipt came from (contracts §109.4); nothing when not on the device. */
function MovementPo({ lineId, purchasing }: { lineId: string; purchasing: PurchasingData }) {
  const { t } = useLingui();
  const poId = purchasing.poOfLine.get(lineId);
  const po = poId ? purchasing.byId.get(poId) : undefined;
  if (!po) return null;
  return (
    <Link
      to={`/purchase-orders/${po.id}`}
      className="moves__meta"
      data-testid="movement-po"
      data-po={po.id}
    >
      {po.number ?? t`Purchase order`}
    </Link>
  );
}

/**
 * The machines this part fits (contracts §35): links, with the quantity where the machine's bill
 * of materials holds the part (§80.2); managers add and remove.
 */
function CompatibleMachines({
  part,
  data,
  assets,
  manager,
}: {
  part: PartRow;
  data: PartData;
  assets: AssetRow[];
  manager: boolean;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const pickId = useId();
  const [adding, setAdding] = useState(false);
  const [choice, setChoice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rows = data.compat.filter((c) => c.part_id === part.id);
  const byAsset = new Map(assets.map((a) => [a.id, a]));
  const fitted = rows
    .map((c) => ({ compat: c, asset: byAsset.get(c.asset_id) }))
    .filter((x): x is { compat: (typeof rows)[number]; asset: AssetRow } => x.asset !== undefined)
    .sort((a, b) => compareAssets(a.asset, b.asset));
  const taken = new Set(rows.map((c) => c.asset_id));
  // Contracts §76.2: an org-wide part fits machines of any site the person may fit parts at; the
  // row sits on the machine's site.
  const candidates = assets
    .filter((a) =>
      part.site_id === null
        ? mayFitParts(actor, a.site_id) && !taken.has(a.id)
        : a.site_id === part.site_id && !taken.has(a.id),
    )
    .sort(compareAssets);
  const mayRemove = (c: (typeof rows)[number]) =>
    actor !== null && canWrite(actor, "part_compatibility", "delete", { site_id: c.site_id }).ok;

  async function add(): Promise<void> {
    if (busy || choice === "") return;
    setBusy(true);
    setError(null);
    try {
      const site = part.site_id ?? byAsset.get(choice)?.site_id;
      if (!site) return;
      await sync.write(compatibilityWrite(site, part.id, choice));
      setChoice("");
      setAdding(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "part_compatibility",
        entity_id: id,
        kind: "delete",
        payload: {},
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="wo__section" aria-labelledby="part-fits-title" data-testid="part-fits">
      <h2 id="part-fits-title" className="wo__section-title">
        <Trans>Compatible machines</Trans>
      </h2>
      {fitted.length === 0 ? (
        <p className="ui-muted wo__desc">
          <Trans>No machine listed yet.</Trans>
        </p>
      ) : (
        <ul className="fits">
          {fitted.map(({ compat, asset }) => (
            <li key={compat.id} className="fits__item" data-asset={asset.id}>
              <Link to={`/assets/${asset.id}`} className="fits__link">
                <span className="ui-mono fits__code">{asset.code ?? "—"}</span>
                <span className="fits__name">{asset.name}</span>
              </Link>
              {compat.qty !== null ? (
                // contracts §80.2: the machine's BOM holds this many
                <span className="bom__qty ui-mono" data-testid="part-fits-qty">
                  <Trans>BOM {formatQty(compat.qty, part.unit, i18n.locale)}</Trans>
                </span>
              ) : null}
              {mayRemove(compat) ? (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void remove(compat.id)}
                  aria-label={t`Remove ${asset.name}`}
                >
                  <Trans>Remove</Trans>
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {manager || (part.site_id === null && candidates.length > 0) ? (
        adding ? (
          <div className="fits__add" data-testid="part-fits-add">
            <label className="ui-field__label" htmlFor={pickId}>
              {t`Machine`}
            </label>
            <Select
              id={pickId}
              value={choice}
              disabled={busy}
              onChange={(e) => setChoice(e.target.value)}
            >
              <option value="">{t`Choose a machine`}</option>
              {candidates.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code ? `${a.code} · ${a.name}` : a.name}
                </option>
              ))}
            </Select>
            <div className="fits__add-actions">
              <Button
                variant="primary"
                size="sm"
                disabled={busy || choice === ""}
                onClick={() => void add()}
              >
                <Trans context="verb: add this machine">Add</Trans>
              </Button>
              <Button size="sm" disabled={busy} onClick={() => setAdding(false)}>
                <Trans>Cancel</Trans>
              </Button>
            </div>
          </div>
        ) : candidates.length > 0 ? (
          <div className="docs-section__actions">
            <Button size="sm" onClick={() => setAdding(true)}>
              <Trans>Add machine…</Trans>
            </Button>
          </div>
        ) : null
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
      <p className="ui-visually-hidden">
        <Plural value={fitted.length} one="# compatible machine" other="# compatible machines" />
      </p>
    </section>
  );
}
