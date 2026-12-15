// Reservations on the work order page (contracts §105.5, §105.8), placed by the Parts used section.
// **Reserved**: a line per part and storeroom the work order has live reservations of — code,
// name, the storeroom when the site has several, «Reserved N · issued M · held K» (or «Released»
// on a done, closed or removed work order: the projection holds nothing there) — with **Issue**
// (one consumption of what the line holds from its storeroom, exactly the movement Use a part…
// writes), **Change…** (a new total: the oldest row's `qty`, the others released) and **Release**
// (the line's rows soft-deleted). **ReserveSheet** is the quantity step of Reserve a part… after
// the picker: the storeroom, the total for this work order (prefilled with what the line already
// reserves), a note; it warns when available would go below zero and never refuses. Contracts
// §109.2: a line that holds more than its storeroom can cover shows when the part may arrive — the
// earliest ordered PO line of that part into that storeroom («ETA 12 Oct · PO-12», «On order ·
// PO-12, no date yet»), a draft («In draft PO-12 — not ordered yet»), or «3 pc short · nothing on
// order».

import { Trans, useLingui } from "@lingui/react/macro";
import { type EtaLine, poEtaFor, type ReservationLine, shortBy } from "@lkup/schema";
import { Button, Input, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { Link } from "react-router";
import {
  consumptionWrite,
  formatQty,
  type PartData,
  type PartRow,
  parseQuantity,
  type StoreroomRow,
  useQuantityProblemText,
} from "../lib/parts.tsx";
import { etaLinesOf, usePurchasing } from "../lib/purchasing.ts";
import { lineOf, type ReservationData, releaseWrites, reserveWrites } from "../lib/reservations.ts";
import { formatCalendarDate } from "../lib/skills.ts";
import { roomLabel } from "../lib/storerooms.ts";
import { useSync } from "../sync/context.tsx";
import { RoomSelect } from "./PartStorerooms.tsx";

/** The Reserved block: the work order's reservation lines (nothing when it has none). */
export function ReservedBlock({
  workOrderId,
  siteId,
  data,
  reserved,
  mayChange,
  mayIssue,
}: {
  workOrderId: string;
  siteId: string | null;
  data: PartData;
  reserved: ReservationData;
  /** Reserve, Change… and Release: a technician and up at the site on a work order still open. */
  mayChange: boolean;
  /** Issue: whoever may use a part here. */
  mayIssue: boolean;
}) {
  const lines = reserved.linesOf(workOrderId);
  if (lines.length === 0) return null;
  return (
    <ReservedLines
      lines={lines}
      siteId={siteId}
      data={data}
      reserved={reserved}
      mayChange={mayChange}
      mayIssue={mayIssue}
    />
  );
}

function ReservedLines({
  lines,
  siteId,
  data,
  reserved,
  mayChange,
  mayIssue,
}: {
  lines: ReservationLine[];
  siteId: string | null;
  data: PartData;
  reserved: ReservationData;
  mayChange: boolean;
  mayIssue: boolean;
}) {
  // Contracts §109.2: the open PO lines, for the ETA of a line the shelf cannot cover.
  const purchasing = usePurchasing();
  const etaLines = useMemo(() => etaLinesOf(purchasing), [purchasing]);
  const several = siteId ? data.roomsOfSite(siteId).length > 1 : false;
  const roomById = new Map(data.allStorerooms.map((r) => [r.id, r]));
  return (
    <div className="used__reserved" data-testid="wo-reserved">
      <h3 className="wo__sheet-title">
        <Trans>Reserved</Trans>
      </h3>
      <ul className="moves used">
        {lines.map((l) => (
          <ReservedLine
            key={`${l.part_id}|${l.storeroom_id}`}
            line={l}
            part={data.partById.get(l.part_id)}
            room={
              several || roomById.get(l.storeroom_id)?.deleted
                ? roomById.get(l.storeroom_id)
                : undefined
            }
            siteId={siteId}
            data={data}
            reserved={reserved}
            mayChange={mayChange}
            mayIssue={mayIssue}
            etaLines={etaLines}
          />
        ))}
      </ul>
    </div>
  );
}

function ReservedLine({
  line,
  part,
  room,
  siteId,
  data,
  reserved,
  mayChange,
  mayIssue,
  etaLines,
}: {
  line: ReservationLine;
  part: PartRow | undefined;
  /** Named when the site has several storerooms (or the line's was removed). */
  room: StoreroomRow | undefined;
  siteId: string | null;
  data: PartData;
  reserved: ReservationData;
  mayChange: boolean;
  mayIssue: boolean;
  etaLines: readonly EtaLine[];
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unit = part?.unit ?? "";
  const q = (n: number) => formatQty(n, unit, i18n.locale);

  async function run(fn: () => Promise<unknown>): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const issue = () =>
    run(async () => {
      if (!part || !siteId) return;
      await sync.write(
        consumptionWrite({
          part,
          qty: line.held,
          site_id: siteId,
          storeroom_id: line.storeroom_id,
          work_order_id: line.work_order_id,
        }),
      );
    });
  const release = () => run(() => sync.writeMany(releaseWrites(line)));

  return (
    <li
      className="moves__item used__line"
      data-testid="wo-reserved-line"
      data-part={line.part_id}
      data-room={line.storeroom_id}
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
        {room ? <span className="moves__meta ui-muted">{roomLabel(room)}</span> : null}
        <span className="moves__meta ui-muted reserved__qty">
          {line.holding ? (
            <Trans>
              Reserved {q(line.reserved)} · issued {q(Math.max(0, line.issued))} · held{" "}
              {q(line.held)}
            </Trans>
          ) : (
            <Trans>
              Reserved {q(line.reserved)} · issued {q(Math.max(0, line.issued))} · released
            </Trans>
          )}
        </span>
        {line.holding ? (
          <ReservedEta
            line={line}
            unit={unit}
            data={data}
            reserved={reserved}
            etaLines={etaLines}
          />
        ) : null}
      </span>
      <span className="moves__delta ui-mono" data-testid="wo-reserved-held" data-held={line.held}>
        {line.holding ? q(line.held) : t`Released`}
      </span>
      {line.holding && (mayChange || mayIssue) && !changing ? (
        <span className="used__actions reserved__actions">
          {mayIssue && line.held > 0 && part && siteId ? (
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={issue}
              data-testid="wo-reserved-issue"
            >
              <Trans>Issue {q(line.held)}</Trans>
            </Button>
          ) : null}
          {mayChange && part ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => setChanging(true)}
              data-testid="wo-reserved-change"
            >
              <Trans>Change…</Trans>
            </Button>
          ) : null}
          {mayChange ? (
            <Button size="sm" disabled={busy} onClick={release} data-testid="wo-reserved-release">
              <Trans>Release</Trans>
            </Button>
          ) : null}
        </span>
      ) : null}
      {changing && part && siteId ? (
        <ReserveSheet
          part={part}
          workOrderId={line.work_order_id}
          siteId={siteId}
          storeroomId={line.storeroom_id}
          rooms={[]}
          data={data}
          reserved={reserved}
          onBack={() => setChanging(false)}
          onDone={() => setChanging(false)}
        />
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </li>
  );
}

/**
 * When a held line the storeroom cannot cover may arrive (contracts §109.2): nothing while the
 * shelf covers it; else the earliest ordered PO line's date, an undated order, a draft, or
 * «N short · nothing on order». The work order's Reserved block and the part page's Reserved by
 * work order block (contracts §114.2) say it with this one component; `scope` names the test ids
 * (`wo-reserved-eta`, `part-reserved-eta`).
 */
export function ReservedEta({
  line,
  unit,
  data,
  reserved,
  etaLines,
  scope = "wo",
}: {
  line: ReservationLine;
  unit: string;
  data: PartData;
  reserved: ReservationData;
  etaLines: readonly EtaLine[];
  scope?: "wo" | "part";
}) {
  const { i18n } = useLingui();
  const short = shortBy(line, data.stock, reserved.held);
  if (short <= 0) return null;
  const eta = poEtaFor(line.part_id, line.storeroom_id, etaLines);
  const q = formatQty(short, unit, i18n.locale);
  if (!eta) {
    return (
      <span className="moves__meta wo__warn" data-testid={`${scope}-reserved-short`}>
        <Trans>{q} short · nothing on order</Trans>
      </span>
    );
  }
  const po = (
    <Link to={`/purchase-orders/${eta.po_id}`} data-testid={`${scope}-reserved-eta-po`}>
      {eta.number ?? <Trans>a new order</Trans>}
    </Link>
  );
  const date = eta.expected_on ? formatCalendarDate(eta.expected_on, i18n.locale) : null;
  return (
    <span
      className="moves__meta ui-muted"
      data-testid={`${scope}-reserved-eta`}
      data-po={eta.po_id}
      data-kind={eta.kind}
    >
      {eta.kind === "draft" ? (
        <Trans>In draft {po} — not ordered yet</Trans>
      ) : date ? (
        <Trans>
          ETA {date} · {po}
        </Trans>
      ) : (
        <Trans>On order · {po}, no date yet</Trans>
      )}
    </span>
  );
}

/**
 * The quantity step of Reserve a part… (and Change… on a line): the storeroom (with two or more),
 * the total the work order needs from it, a note; a create, or the line's total set.
 */
export function ReserveSheet({
  part,
  workOrderId,
  siteId,
  storeroomId,
  rooms,
  data,
  reserved,
  onBack,
  onDone,
}: {
  part: PartRow;
  workOrderId: string;
  siteId: string;
  /** The storeroom preselected: the site's default, or the line's. */
  storeroomId: string;
  /** The site's storerooms, the default first; a select when there are two (none on Change…). */
  rooms: readonly StoreroomRow[];
  data: PartData;
  reserved: ReservationData;
  onBack: () => void;
  onDone: () => void;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const problemText = useQuantityProblemText();
  const ids = { qty: useId(), note: useId() };
  const [room, setRoom] = useState(storeroomId);
  const line = lineOf(reserved.lines, workOrderId, part.id, room);
  const [qty, setQty] = useState(line ? String(line.reserved) : "1");
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const parsed = parseQuantity(qty, part.unit);
  const amount = "qty" in parsed ? parsed.qty : null;
  const q = (n: number) => formatQty(n, part.unit, i18n.locale);
  const onHand = data.stockIn(part.id, room);
  const available = reserved.availableIn(part.id, room);
  const issued = Math.max(0, line?.issued ?? 0);
  // What the line would hold, against what is free besides its own hold now.
  const after =
    amount === null ? null : available + (line?.held ?? 0) - Math.max(0, amount - issued);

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
      await sync.writeMany(
        reserveWrites(
          {
            site_id: siteId,
            work_order_id: workOrderId,
            part,
            storeroom_id: room,
            qty: parsed.qty,
            note,
          },
          line,
        ),
      );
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
      aria-label={t`Reserve ${part.name}`}
      data-testid="reserve-form"
    >
      <h3 className="wo__sheet-title">
        <span className="ui-mono">{part.code ?? "—"}</span> {part.name}
      </h3>
      <p className="ui-muted part__note" data-testid="reserve-stock">
        <Trans>
          On hand {q(onHand)} · available {q(available)}
        </Trans>
        {issued > 0 ? (
          <>
            {" · "}
            <Trans>already issued to this work order {q(issued)}</Trans>
          </>
        ) : null}
      </p>
      <RoomSelect
        rooms={rooms}
        value={room}
        onChange={setRoom}
        testId="reserve-room"
        disabled={busy}
      />
      <div className="part__fields">
        <div className={problem ? "ui-field ui-field--error" : "ui-field"}>
          <label className="ui-field__label" htmlFor={ids.qty}>
            {t`Total for this work order`}
          </label>
          <Input
            id={ids.qty}
            value={qty}
            inputMode="decimal"
            className="ui-mono"
            autoFocus
            disabled={busy}
            invalid={problem !== null}
            data-testid="reserve-qty"
            onChange={(e) => {
              setQty(e.target.value);
              setProblem(null);
            }}
          />
          <div className="ui-field__hint">
            <Trans>What this work order needs in all; what it has already issued counts.</Trans>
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
            maxLength={500}
            disabled={busy}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
      </div>
      {after !== null && after < 0 ? (
        <p className="wo__warn part__note" role="status" data-testid="reserve-warning">
          <Trans>
            Only {q(Math.max(0, available + (line?.held ?? 0)))} available. The reservation is
            recorded anyway; order more or issue from another storeroom.
          </Trans>
        </p>
      ) : null}
      <div className="wo__buttons">
        <Button type="submit" variant="primary" disabled={busy} data-testid="reserve-confirm">
          {amount === null ? <Trans>Reserve</Trans> : <Trans>Reserve {q(amount)}</Trans>}
        </Button>
        <Button disabled={busy} onClick={onBack}>
          <Trans>Back</Trans>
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
