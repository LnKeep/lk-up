// The Parts used section of the work order page (plan 4.3 items 3 and 6; contracts §36),
// technician and up — operators have no inventory and see nothing. The work order's
// `consumption` and `return` movements as lines (code · name · quantity · unit cost at · line
// cost, newest last, a retracted one struck through), the totals per part and the parts cost
// (Σ consumption − Σ return in the org's currency; track LB adds it to Time & cost). **Use a
// part…** picks from the machine's compatible parts first (with their stock), then a search over
// the site's parts, asks for a quantity (1 by default; whole numbers for pieces) and a note, and
// writes one `inventory_movement` append `{ delta: −qty, reason: consumption, work_order_id,
// unit_cost_at: the part's cost now }` through `useSync().write` — offline it queues like every
// op and lands exactly once (the op id is its identity; no client-side dedupe). It warns when the
// replica's stock would go negative ("Only 1 in stock") but never refuses: the movement is the
// truth of what was taken. **Return…** on a consumption line writes `+qty` with `reason: return`,
// at most what this work order still holds of the part. Contracts §76.5: the picker lists the
// work order's site's parts and the org-wide ones («All sites») with the stock of that site, and
// every movement is the work order's site's (its storeroom), whatever the part's scope. Contracts
// §80.3: **Use the BOM…** beside it when the machine has BOM lines (`UseBomSheet`). Contracts
// §105.5, §105.8: the work order's **Reserved** lines above the movements (`ReservedBlock`), and
// **Reserve a part…** — the same picker, then the total for this work order (`ReserveSheet`) —
// while the work order is open, in progress or on hold. The page only places this section.

import "../pages/parts.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { canScan, haptic, ScannerError, scanQrText } from "@lkup/mobile";
import { lineCost, readsLikeTechnician, reservationHolds, roleAt } from "@lkup/schema";
import { Button, Input, Textarea } from "@lkup/ui";
import { type FormEvent, useCallback, useId, useMemo, useState } from "react";
import { Link } from "react-router";
import { resolveScan } from "../lib/asset-open.ts";
import { useInstanceId } from "../lib/assets.tsx";
import { usePartsEnabled } from "../lib/modules.ts";
import {
  compareParts,
  consumptionWrite,
  formatCost,
  formatQty,
  formatUnitPrice,
  isLiveMovementRow,
  isOrgWide,
  type MovementRow,
  mayMove,
  movementWrite,
  OrgWideChip,
  type PartData,
  type PartRow,
  parseQuantity,
  partsUsedSummary,
  type StoreroomRow,
  searchParts,
  useCurrency,
  useMovementReasonLabels,
  usePartData,
  usePartRefs,
  useQuantityProblemText,
  workOrderMovements,
} from "../lib/parts.tsx";
import { mayReserve, type ReservationData, useReservationData } from "../lib/reservations.ts";
import { mayUpdateWorkOrder, usePersonNames } from "../lib/work-orders.tsx";
import { StockCell } from "../pages/PartsPage.tsx";
import { formatDateTime } from "../pages/settings/shared.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor, useRecord } from "../sync/replica.ts";
import { barcodeDetector, WebScanner } from "./AssetScan.tsx";
import { RoomSelect } from "./PartStorerooms.tsx";
import { ReservedBlock, ReserveSheet } from "./ReservedParts.tsx";
import { UseBomSheet, usableBomLines } from "./UseBomSheet.tsx";

/** How many search matches the picker shows. */
const SHOWN = 8;

interface PartsUsedProps {
  workOrderId: string;
  siteId: string | null;
  assetId: string | null;
}

export function PartsUsedSection(props: PartsUsedProps) {
  // Contracts §45: nothing while the Parts module is off for the organization.
  const partsOn = usePartsEnabled();
  if (!partsOn) return null;
  return <PartsUsedBody {...props} />;
}

function PartsUsedBody({ workOrderId, siteId, assetId }: PartsUsedProps) {
  const { t, i18n } = useLingui();
  const actor = useActor();
  const data = usePartData();
  const currency = useCurrency();
  const titleId = useId();
  // Contracts §80.3: Use the BOM… beside Use a part… when the machine has BOM lines here.
  const [picking, setPicking] = useState<false | "part" | "bom" | "reserve">(false);
  // Contracts §105: the work order's reservations (the projection over the replica).
  const reserved = useReservationData(data);
  const woState = useRecord("work_order", workOrderId);
  const movements = useMemo(
    () => workOrderMovements(data.movements, workOrderId),
    [data.movements, workOrderId],
  );
  const summary = useMemo(() => partsUsedSummary(movements), [movements]);

  // Operators have no inventory (the matrix): the section is not for them — by the role at the
  // work order's site (contracts §68.2); a viewer reads it, the buttons ask the matrix.
  if (!actor || !readsLikeTechnician(roleAt(actor, siteId))) return null;

  const storeroom = siteId ? data.storeroomBySite.get(siteId) : undefined;
  const mayUse = mayMove(actor, siteId, "consumption") && storeroom !== undefined;
  const mayReturn = mayMove(actor, siteId, "return", woState) && storeroom !== undefined;
  const held = new Map(summary.totals.map((x) => [x.part_id, x.qty]));
  // Contracts §105.5: reserve, change and release while the work order still holds (open, in
  // progress, on hold), by a technician and up at the site who may update it.
  const holding = reservationHolds(
    woState
      ? {
          status: (woState.fields.status as string | undefined) ?? "open",
          deleted: Boolean(woState.fields.deleted_at),
        }
      : undefined,
  );
  const mayChangeReserved =
    holding &&
    storeroom !== undefined &&
    mayReserve(actor, siteId) &&
    woState !== undefined &&
    mayUpdateWorkOrder(actor, woState.fields, {});

  return (
    <section className="wo__section" aria-labelledby={titleId} data-testid="wo-parts">
      <h2 id={titleId} className="wo__section-title">
        <Trans>Parts used</Trans>
      </h2>
      <ReservedBlock
        workOrderId={workOrderId}
        siteId={siteId}
        data={data}
        reserved={reserved}
        mayChange={mayChangeReserved}
        mayIssue={mayUse}
      />
      {movements.length === 0 ? (
        <p className="ui-muted wo__desc">
          <Trans>No parts taken for this work order yet.</Trans>
        </p>
      ) : (
        <>
          <ul className="moves used" data-testid="wo-parts-lines">
            {movements.map((m) => (
              <UsedLine
                key={m.id}
                movement={m}
                part={data.partById.get(m.part_id)}
                currency={currency}
                workOrderId={workOrderId}
                // Contracts §100.6: a return goes back to the storeroom the line came from.
                storeroomId={
                  siteId && data.roomsOfSite(siteId).some((r) => r.id === m.storeroom_id)
                    ? m.storeroom_id
                    : storeroom?.id
                }
                siteId={siteId}
                mayReturn={mayReturn}
                held={held.get(m.part_id) ?? 0}
              />
            ))}
          </ul>
          <dl className="used__totals" data-testid="wo-parts-totals">
            {summary.totals.map((total) => {
              const part = data.partById.get(total.part_id);
              return (
                <div key={total.part_id} className="used__total" data-testid="wo-parts-total">
                  <dt>
                    {part ? (
                      <Link to={`/parts/${part.id}`}>
                        <span className="ui-mono">{part.code ?? "—"}</span> {part.name}
                      </Link>
                    ) : (
                      total.part_id
                    )}
                  </dt>
                  <dd className="ui-mono" data-testid="wo-parts-total-qty">
                    {formatQty(total.qty, part?.unit ?? "", i18n.locale)}
                  </dd>
                  <dd className="ui-mono" data-testid="wo-parts-total-cost">
                    {formatCost(total.cost, i18n.locale, currency)}
                    {total.incomplete ? "+" : ""}
                  </dd>
                </div>
              );
            })}
            <div className="used__total used__total--sum">
              <dt>
                <Trans>Parts cost</Trans>
              </dt>
              <dd />
              <dd
                className="ui-mono"
                data-testid="wo-parts-cost"
                data-incomplete={summary.incomplete ? "true" : "false"}
                title={
                  summary.incomplete ? t`A part without a unit cost is not counted.` : undefined
                }
              >
                {formatCost(summary.cost, i18n.locale, currency)}
                {summary.incomplete ? "+" : ""}
              </dd>
            </div>
          </dl>
        </>
      )}
      {mayUse && storeroom && siteId ? (
        picking === "part" || picking === "reserve" ? (
          <UsePartSheet
            workOrderId={workOrderId}
            siteId={siteId}
            assetId={assetId}
            storeroomId={storeroom.id}
            data={data}
            onDone={() => setPicking(false)}
            reserved={picking === "reserve" ? reserved : undefined}
          />
        ) : picking === "bom" && assetId ? (
          <UseBomSheet
            workOrderId={workOrderId}
            siteId={siteId}
            assetId={assetId}
            storeroomId={storeroom.id}
            data={data}
            onDone={() => setPicking(false)}
            reserveLines={mayChangeReserved ? reserved.linesOf(workOrderId) : undefined}
          />
        ) : (
          <div className="docs-section__actions">
            <Button size="sm" onClick={() => setPicking("part")} data-testid="wo-parts-use">
              <Trans>Use a part…</Trans>
            </Button>
            {mayChangeReserved ? (
              <Button
                size="sm"
                onClick={() => setPicking("reserve")}
                data-testid="wo-parts-reserve"
              >
                <Trans>Reserve a part…</Trans>
              </Button>
            ) : null}
            {usableBomLines(data, assetId, siteId).length > 0 ? (
              <Button size="sm" onClick={() => setPicking("bom")} data-testid="wo-parts-use-bom">
                <Trans>Use the BOM…</Trans>
              </Button>
            ) : null}
          </div>
        )
      ) : siteId && !storeroom && mayMove(actor, siteId, "consumption") ? (
        <p className="ui-muted part__note">
          <Trans>The storeroom has not reached this device yet.</Trans>
        </p>
      ) : null}
    </section>
  );
}

/** One movement line; a consumption line offers Return… while the work order holds the part. */
function UsedLine({
  movement: m,
  part,
  currency,
  workOrderId,
  storeroomId,
  siteId,
  mayReturn,
  held,
}: {
  movement: MovementRow;
  part: PartRow | undefined;
  currency: string | null;
  workOrderId: string;
  storeroomId: string | undefined;
  siteId: string | null;
  mayReturn: boolean;
  held: number;
}) {
  const { t, i18n } = useLingui();
  const reasons = useMovementReasonLabels();
  const people = usePersonNames();
  const [returning, setReturning] = useState(false);
  const live = isLiveMovementRow(m);
  const unit = part?.unit ?? "";
  const qty = Math.abs(m.delta);
  // contracts §67.2: the line to the cent; the unit price as it is (up to four places, §67.1)
  const cost = m.unit_cost_at === null ? null : lineCost(qty, m.unit_cost_at);
  const canReturn =
    mayReturn && live && m.reason === "consumption" && held > 0 && storeroomId && siteId && part;
  return (
    <li
      className="moves__item used__line"
      data-testid="wo-parts-line"
      data-part={m.part_id}
      data-reason={m.reason}
      data-retracted={live ? "false" : "true"}
    >
      <span className="moves__what">
        {part ? (
          <Link to={`/parts/${part.id}`} className="used__part">
            <span className="ui-mono fits__code">{part.code ?? "—"}</span>
            <span className="fits__name">{part.name}</span>
          </Link>
        ) : (
          <span className="used__part ui-muted">{t`Part not on this device`}</span>
        )}
        <span className="moves__meta ui-muted">
          {reasons[m.reason]} · {people.get(m.by) ?? t`Someone`} ·{" "}
          {formatDateTime(m.at, i18n.locale)}
        </span>
        {m.note ? <span className="moves__meta ui-muted">{m.note}</span> : null}
      </span>
      <span className="moves__delta ui-mono" data-sign={m.delta < 0 ? "minus" : "plus"}>
        {m.delta > 0 ? "+" : ""}
        {formatQty(m.delta, unit, i18n.locale)}
      </span>
      <span className="used__cost ui-mono">
        {m.unit_cost_at === null ? (
          <span className="ui-muted" title={t`No unit cost was known when it was taken.`}>
            —
          </span>
        ) : (
          <>
            <span className="used__unit-cost ui-muted">
              {formatUnitPrice(m.unit_cost_at, i18n.locale, currency)}
            </span>
            <span data-testid="wo-parts-line-cost">
              {formatCost(cost ?? 0, i18n.locale, currency)}
            </span>
          </>
        )}
      </span>
      {canReturn ? (
        returning ? (
          <ReturnSheet
            part={part}
            workOrderId={workOrderId}
            siteId={siteId}
            storeroomId={storeroomId}
            lineQty={qty}
            held={held}
            onDone={() => setReturning(false)}
          />
        ) : (
          <span className="used__actions">
            <Button size="sm" onClick={() => setReturning(true)} data-testid="wo-parts-return">
              <Trans>Return…</Trans>
            </Button>
          </span>
        )
      ) : null}
    </li>
  );
}

/** "Only 1 in stock" — the stock in the replica against what is being taken; never a refusal. */
function StockWarning({ stock, qty, unit }: { stock: number; qty: number | null; unit: string }) {
  const { i18n } = useLingui();
  if (qty === null || stock - qty >= 0) return null;
  return (
    <p className="wo__warn part__note" role="status" data-testid="use-part-warning">
      {stock > 0 ? (
        <Trans>
          Only {formatQty(stock, unit, i18n.locale)} in stock. The movement is recorded anyway; the
          manager is told when the stock goes below zero.
        </Trans>
      ) : (
        <Trans>
          Out of stock ({formatQty(stock, unit, i18n.locale)} now). The movement is recorded anyway;
          the manager is told when the stock goes below zero.
        </Trans>
      )}
    </p>
  );
}

/**
 * Use a part…: the picker (compatible parts first, then a search), then the quantity and the
 * note for the chosen part; one consumption append.
 */
function UsePartSheet({
  workOrderId,
  siteId,
  assetId,
  storeroomId,
  data,
  onDone,
  reserved,
}: {
  workOrderId: string;
  siteId: string;
  assetId: string | null;
  storeroomId: string;
  data: PartData;
  onDone: () => void;
  /** Contracts §105.5: Reserve a part… — the same picker, then the total to reserve. */
  reserved?: ReservationData;
}) {
  const { t, i18n } = useLingui();
  const searchId = useId();
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<PartRow | null>(null);

  // Contracts §76.5: the work order's site's parts and the org-wide ones, with the stock of the
  // work order's site.
  const siteParts = useMemo(
    () => data.parts.filter((p) => p.site_id === siteId || p.site_id === null),
    [data.parts, siteId],
  );

  // Contracts §137.3: a part or bin label scanned from the picker chooses the part at once — the
  // same resolver as the Scan tab (§35), over the parts this sheet may take.
  const instanceId = useInstanceId();
  const partRefs = usePartRefs();
  const [scanError, setScanError] = useState<string | null>(null);
  const [webScan, setWebScan] = useState(false);
  const nativeScan = canScan();
  const anyScan = nativeScan || barcodeDetector() !== null;
  const scanned = useCallback(
    (text: string) => {
      const result = resolveScan(text, {
        assets: [],
        instanceId,
        parts: partRefs,
        partsEnabled: true,
      });
      const id = "to" in result ? /^\/parts\/([^/?]+)/.exec(result.to)?.[1] : undefined;
      const part = id ? siteParts.find((p) => p.id === id) : undefined;
      if (part) {
        setScanError(null);
        setChosen(part);
        return;
      }
      if ("error" in result && result.error.code === "other_instance") {
        setScanError(t`This label belongs to another LineKeeper Up server.`);
      } else if (id) {
        setScanError(t`That part is not of this site.`);
      } else {
        setScanError(t`That is not a part label. Scan the QR on the part or its bin.`);
      }
    },
    [instanceId, partRefs, siteParts, t],
  );
  async function scanNative(): Promise<void> {
    setScanError(null);
    try {
      const text = await scanQrText();
      if (text !== null) scanned(text);
    } catch (e) {
      if (e instanceof ScannerError && e.reason === "permission") {
        setScanError(t`Allow the camera in the phone settings to scan the QR.`);
      } else {
        setScanError(t`Scanning is not available on this device.`);
      }
    }
  }
  const atSite = useMemo(
    () => ({
      stockOf: (id: string) => data.stockAt(id, siteId),
      // contracts §94.1: the site's minimum and maximum of an org-wide part
      at: (p: PartRow) => data.partAtSite(p, siteId),
    }),
    [data, siteId],
  );
  const compatible = useMemo(() => {
    if (!assetId) return [];
    const ids = new Set(data.compat.filter((c) => c.asset_id === assetId).map((c) => c.part_id));
    return siteParts.filter((p) => ids.has(p.id)).sort(compareParts);
  }, [data.compat, assetId, siteParts]);
  const matches = useMemo(() => {
    if (query.trim() === "") return [];
    const shown = new Set(compatible.map((p) => p.id));
    return searchParts(siteParts, query)
      .filter((p) => !shown.has(p.id))
      .slice(0, SHOWN);
  }, [query, siteParts, compatible]);

  if (chosen && reserved) {
    return (
      <ReserveSheet
        part={chosen}
        workOrderId={workOrderId}
        siteId={siteId}
        storeroomId={storeroomId}
        rooms={data.roomsOfSite(siteId)}
        data={data}
        reserved={reserved}
        onBack={() => setChosen(null)}
        onDone={onDone}
      />
    );
  }
  if (chosen) {
    return (
      <QuantitySheet
        part={chosen}
        stock={data.stockAt(chosen.id, siteId)}
        workOrderId={workOrderId}
        siteId={siteId}
        storeroomId={storeroomId}
        rooms={data.roomsOfSite(siteId)}
        roomStock={(roomId) => data.stockIn(chosen.id, roomId)}
        onBack={() => setChosen(null)}
        onDone={onDone}
      />
    );
  }

  const pick = (p: PartRow) => (
    <li key={p.id} className="fits__item" data-testid="use-part-pick" data-part={p.id}>
      <span className="fits__link">
        <span className="ui-mono fits__code">{p.code ?? "—"}</span>
        <span className="fits__name">{p.name}</span>
        {p.bin ? <span className="ui-mono fits__code">{p.bin}</span> : null}
        {isOrgWide(p) ? <OrgWideChip /> : null}
      </span>
      <StockCell part={p} data={atSite} locale={i18n.locale} />
      <Button size="sm" variant="primary" onClick={() => setChosen(p)}>
        {reserved ? (
          <Trans context="verb: hold this part for the work order">Reserve</Trans>
        ) : (
          <Trans context="verb: take this part">Use</Trans>
        )}
      </Button>
    </li>
  );

  return (
    <div className="part__sheet used__sheet" data-testid="use-part-sheet">
      <h3 className="wo__sheet-title">
        {reserved ? <Trans>Reserve a part</Trans> : <Trans>Use a part</Trans>}
      </h3>
      {compatible.length > 0 ? (
        <>
          <p className="ui-field__label">
            <Trans>Fits this machine</Trans>
          </p>
          <ul className="fits" data-testid="use-part-compatible">
            {compatible.map(pick)}
          </ul>
        </>
      ) : null}
      <label className="ui-field__label" htmlFor={searchId}>
        {compatible.length > 0 ? t`Another part of the site` : t`Find a part`}
      </label>
      <div className="used__find">
        <Input
          id={searchId}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t`Code, name, part number or bin`}
          data-testid="use-part-search"
          autoFocus={compatible.length === 0 && !anyScan}
        />
        {anyScan ? (
          <Button
            variant="primary"
            className="used__scan"
            onClick={() => (nativeScan ? void scanNative() : setWebScan(true))}
            data-testid="use-part-scan"
          >
            <Trans>Scan a label</Trans>
          </Button>
        ) : null}
      </div>
      {scanError ? (
        <p className="ui-field__error" role="alert" data-testid="use-part-scan-error">
          {scanError}
        </p>
      ) : null}
      {webScan ? (
        <WebScanner
          title={<Trans>Scan a part or bin label</Trans>}
          onText={(text) => {
            setWebScan(false);
            scanned(text);
          }}
          onClose={() => setWebScan(false)}
        />
      ) : null}
      {query.trim() !== "" ? (
        matches.length === 0 ? (
          <p className="ui-muted part__note">
            <Trans>No part of this site matches.</Trans>
          </p>
        ) : (
          <ul className="fits" data-testid="use-part-matches">
            {matches.map(pick)}
          </ul>
        )
      ) : null}
      <div className="fits__add-actions">
        <Button size="sm" onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </div>
  );
}

/** The quantity and the note for a chosen part; the write. */
function QuantitySheet({
  part,
  stock,
  workOrderId,
  siteId,
  storeroomId,
  rooms = [],
  roomStock,
  onBack,
  onDone,
}: {
  part: PartRow;
  stock: number;
  workOrderId: string;
  /** The work order's site: its storeroom gives the part (contracts §76.5). */
  siteId: string;
  /** The site's default storeroom (contracts §100.1). */
  storeroomId: string;
  /** Contracts §100.6: the site's storerooms, the default first; a select when there are two. */
  rooms?: readonly StoreroomRow[];
  roomStock?: (storeroomId: string) => number;
  onBack: () => void;
  onDone: () => void;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const problemText = useQuantityProblemText();
  const ids = { qty: useId(), note: useId() };
  const [room, setRoom] = useState(storeroomId);
  // With several storerooms the stock shown is the chosen one's.
  const shownStock = rooms.length > 1 && roomStock ? roomStock(room) : stock;
  const [qty, setQty] = useState("1");
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const parsed = parseQuantity(qty, part.unit);
  const amount = "qty" in parsed ? parsed.qty : null;

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (!("qty" in parsed)) {
      setProblem(problemText(parsed.problem, part.unit));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await sync.write(
        consumptionWrite({
          part,
          qty: parsed.qty,
          site_id: siteId,
          storeroom_id: room,
          work_order_id: workOrderId,
          note: note.trim() || null,
        }),
      );
      haptic("success");
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="part__sheet used__sheet"
      onSubmit={onSubmit}
      noValidate
      aria-label={t`Use ${part.name}`}
      data-testid="use-part-form"
    >
      <h3 className="wo__sheet-title">
        <span className="ui-mono">{part.code ?? "—"}</span> {part.name}
      </h3>
      <p className="ui-muted part__note">
        {part.bin ? (
          <Trans>
            Bin {part.bin} · stock now {formatQty(shownStock, part.unit, i18n.locale)}
          </Trans>
        ) : (
          <Trans>Stock now {formatQty(shownStock, part.unit, i18n.locale)}</Trans>
        )}
      </p>
      <RoomSelect
        rooms={rooms}
        value={room}
        onChange={setRoom}
        testId="use-part-room"
        disabled={busy}
      />
      <div className="part__fields">
        <div className={problem ? "ui-field ui-field--error" : "ui-field"}>
          <label className="ui-field__label" htmlFor={ids.qty}>
            {t`Quantity`}
          </label>
          <Input
            id={ids.qty}
            value={qty}
            inputMode="decimal"
            className="ui-mono"
            autoFocus
            disabled={busy}
            invalid={problem !== null}
            data-testid="use-part-qty"
            onChange={(e) => {
              setQty(e.target.value);
              setProblem(null);
            }}
          />
          <div className="ui-field__hint">
            {part.unit === "pc" ? t`Whole pieces.` : t`In ${part.unit}; decimals allowed.`}
          </div>
          {problem ? (
            <div className="ui-field__error" role="alert">
              {problem}
            </div>
          ) : null}
        </div>
        <div className="ui-field">
          <label className="ui-field__label" htmlFor={ids.note}>
            {t`Note`}
            <span className="ui-field__opt">{t`optional`}</span>
          </label>
          <Textarea
            id={ids.note}
            rows={2}
            value={note}
            maxLength={200}
            disabled={busy}
            placeholder={t`Where it went, what was wrong…`}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
      </div>
      <StockWarning stock={shownStock} qty={amount} unit={part.unit} />
      <div className="wo__buttons">
        <Button type="submit" variant="primary" disabled={busy} data-testid="use-part-confirm">
          {amount === null ? (
            <Trans>Use</Trans>
          ) : (
            <Trans>Use {formatQty(amount, part.unit, i18n.locale)}</Trans>
          )}
        </Button>
        <Button disabled={busy} onClick={onBack}>
          <Trans>Back</Trans>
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

/** Return…: `+qty` with `reason: return`, at most what the work order still holds of the part. */
function ReturnSheet({
  part,
  workOrderId,
  siteId,
  storeroomId,
  lineQty,
  held,
  onDone,
}: {
  part: PartRow;
  workOrderId: string;
  /** The work order's site: the part goes back to its storeroom (contracts §76.5). */
  siteId: string;
  storeroomId: string;
  lineQty: number;
  held: number;
  onDone: () => void;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const problemText = useQuantityProblemText();
  const ids = { qty: useId(), note: useId() };
  const [qty, setQty] = useState(String(Math.min(lineQty, held)));
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const parsed = parseQuantity(qty, part.unit);
    if (!("qty" in parsed)) {
      setProblem(problemText(parsed.problem, part.unit));
      return;
    }
    if (parsed.qty > held) {
      setProblem(
        t`This work order holds ${formatQty(held, part.unit, i18n.locale)} of it; return at most that.`,
      );
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await sync.write(
        movementWrite({
          site_id: siteId,
          part_id: part.id,
          storeroom_id: storeroomId,
          delta: parsed.qty,
          reason: "return",
          work_order_id: workOrderId,
          unit_cost_at: part.unit_cost,
          note: note.trim() || null,
        }),
      );
      haptic("success");
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="part__sheet used__sheet used__return"
      onSubmit={onSubmit}
      noValidate
      aria-label={t`Return ${part.name}`}
      data-testid="return-sheet"
    >
      <div className="part__fields">
        <div className={problem ? "ui-field ui-field--error" : "ui-field"}>
          <label className="ui-field__label" htmlFor={ids.qty}>
            {t`Return to the storeroom`}
          </label>
          <Input
            id={ids.qty}
            value={qty}
            inputMode="decimal"
            className="ui-mono"
            autoFocus
            disabled={busy}
            invalid={problem !== null}
            data-testid="return-qty"
            onChange={(e) => {
              setQty(e.target.value);
              setProblem(null);
            }}
          />
          <div className="ui-field__hint">
            {t`At most ${formatQty(held, part.unit, i18n.locale)}: what this work order holds.`}
          </div>
          {problem ? (
            <div className="ui-field__error" role="alert">
              {problem}
            </div>
          ) : null}
        </div>
        <div className="ui-field">
          <label className="ui-field__label" htmlFor={ids.note}>
            {t`Note`}
            <span className="ui-field__opt">{t`optional`}</span>
          </label>
          <Textarea
            id={ids.note}
            rows={2}
            value={note}
            maxLength={200}
            disabled={busy}
            placeholder={t`Not needed, wrong part…`}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
      </div>
      <div className="wo__buttons">
        <Button
          type="submit"
          variant="primary"
          size="sm"
          disabled={busy}
          data-testid="return-confirm"
        >
          <Trans context="verb: put the part back">Return</Trans>
        </Button>
        <Button size="sm" disabled={busy} onClick={onDone}>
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
