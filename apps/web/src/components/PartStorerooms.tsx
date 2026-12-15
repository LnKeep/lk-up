// Several storerooms per site on the part page (contracts §100.5–100.7): **Stock by storeroom** —
// for each site the person acts on that has more than one storeroom (or stock left in a removed
// one), a line per storeroom with its on-hand, its own minimum and maximum when it has a row (the
// lamp and Reorder against them), its value (max(on-hand, 0) × the unit cost, to the cent) and the
// site's total; **Limits…** per storeroom for a manager at the site; **Transfer…** — one
// `writeMany` of the out half and the in half (§100.4), never more than the source holds on this
// device; and «Transfer not received» with **Undo** for an out half whose in half the server
// refused. The act-storeroom select of Receive… / Adjust… / Use in a work order (`RoomSelect`) is
// here too, so the part page's own edits stay small.

import { Trans, useLingui } from "@lingui/react/macro";
import { isCountUnit, maxBelowMin, reorderQty, stockValue } from "@lkup/schema";
import { Button, Field, Input, Select, StatusBadge, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { readNumber } from "../lib/part-import.ts";
import {
  formatCost,
  formatQty,
  type PartData,
  type PartRoomLimitsRow,
  type PartRow,
  parseQuantity,
  type StoreroomRow,
  useCurrency,
  useQuantityProblemText,
} from "../lib/parts.tsx";
import {
  loneTransfers,
  mayLimitRoom,
  mayTransferAt,
  retractWrite,
  roomLabel,
  roomLimitsWrite,
  transferWrites,
} from "../lib/storerooms.ts";
import { StockCell } from "../pages/PartsPage.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor } from "../sync/replica.ts";

export { roomLabel };

/**
 * The storeroom select of a site with several (contracts §100.6): the default first. Renders
 * nothing for a site with one storeroom.
 */
export function RoomSelect({
  rooms,
  value,
  onChange,
  testId,
  disabled,
}: {
  rooms: readonly StoreroomRow[];
  value: string;
  onChange: (id: string) => void;
  testId: string;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const id = useId();
  if (rooms.length < 2) return null;
  return (
    <Field label={t`Storeroom`} htmlFor={id} className="part__act-site">
      <Select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        data-testid={testId}
        disabled={disabled}
      >
        {rooms.map((r, i) => (
          <option key={r.id} value={r.id}>
            {i === 0 ? t`${roomLabel(r)} — default` : roomLabel(r)}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/** Whether a site shows storeroom lines: several live storerooms, or stock in another one. */
function showsRooms(data: PartData, part: PartRow, siteId: string): boolean {
  if (data.roomsOfSite(siteId).length > 1) return true;
  const def = data.storeroomBySite.get(siteId)?.id;
  for (const [room, qty] of data.stock.get(part.id) ?? []) {
    if (room !== def && qty !== 0 && data.storeroomSite.get(room) === siteId) return true;
  }
  return false;
}

export function PartStorerooms({
  part,
  data,
  sites,
  siteName,
  availableIn,
}: {
  part: PartRow;
  data: PartData;
  /** The sites the page acts on (a site's part: its own; an org-wide part: the person's). */
  sites: readonly string[];
  siteName: (siteId: string) => string;
  /**
   * Contracts §105.9: on-hand minus what open work orders hold in a storeroom — a storeroom's
   * Reorder reads it (on-hand without it).
   */
  availableIn?: (partId: string, storeroomId: string) => number;
}) {
  const { t, i18n } = useLingui();
  const actor = useActor();
  const sync = useSync();
  const currency = useCurrency();
  const [editing, setEditing] = useState<string | null>(null);
  const [transferring, setTransferring] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);
  const shown = sites.filter((s) => showsRooms(data, part, s));
  const lone = useMemo(() => loneTransfers(data.movements, part.id), [data.movements, part.id]);
  // Transfer… needs two storerooms the person may move stock between.
  const transferRooms = useMemo(
    () =>
      sites
        .filter((s) => mayTransferAt(actor, s))
        .flatMap((s) => data.roomsOfSite(s).map((r) => ({ room: r, site: s }))),
    [sites, actor, data],
  );
  if (shown.length === 0 && lone.length === 0) return null;
  const roomName = (id: string) => {
    const r = data.allStorerooms.find((x) => x.id === id);
    return r ? roomLabel(r) : t`Unknown storeroom`;
  };
  const money = (v: number) => formatCost(v, i18n.locale, currency);

  async function undo(m: (typeof lone)[number]): Promise<void> {
    setUndoError(null);
    try {
      await sync.write(retractWrite(m));
    } catch (e) {
      setUndoError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <section className="wo__section" aria-labelledby="part-rooms-title" data-testid="part-rooms">
      <h2 id="part-rooms-title" className="wo__section-title">
        <Trans>Stock by storeroom</Trans>
      </h2>
      {shown.map((siteId) => {
        const rooms = data.allStorerooms
          .filter((r) => r.site_id === siteId)
          .filter((r) => !r.deleted || data.stockIn(part.id, r.id) !== 0);
        const live = data.roomsOfSite(siteId);
        const ordered = [...live, ...rooms.filter((r) => r.deleted)];
        const total = ordered.reduce((sum, r) => sum + data.stockIn(part.id, r.id), 0);
        let siteValue: number | null = 0;
        for (const r of ordered) {
          const v = stockValue(data.stockIn(part.id, r.id), part.unit_cost);
          siteValue = v === null || siteValue === null ? null : siteValue + v;
        }
        return (
          <div key={siteId} data-testid="part-rooms-site" data-site={siteId}>
            {sites.length > 1 ? <h3 className="part__rooms-site">{siteName(siteId)}</h3> : null}
            <ul className="moves part__sites">
              {ordered.map((room, i) => {
                const qty = data.stockIn(part.id, room.id);
                const row = data.roomLimitsOf(part.id, room.id);
                const here: PartRow = {
                  ...part,
                  min_qty: row?.min_qty ?? null,
                  max_qty: row?.max_qty ?? null,
                };
                const reorder = row
                  ? reorderQty(availableIn ? availableIn(part.id, room.id) : qty, here)
                  : null;
                const value = stockValue(qty, part.unit_cost);
                return (
                  <li
                    key={room.id}
                    className="moves__item"
                    data-testid="part-room"
                    data-room={room.id}
                  >
                    <span className="moves__what">
                      <span className="moves__reason" data-testid="part-room-name">
                        {roomLabel(room)}
                      </span>
                      {i === 0 && !room.deleted ? (
                        <StatusBadge data-testid="part-room-default">
                          {t({ message: "Default", context: "storeroom" })}
                        </StatusBadge>
                      ) : null}
                      {room.deleted ? (
                        <span className="moves__meta ui-muted">{t`removed`}</span>
                      ) : null}
                      {row ? (
                        <span className="moves__meta ui-muted" data-testid="part-room-own">
                          <Trans>own limits</Trans>
                        </span>
                      ) : null}
                    </span>
                    <span data-testid="part-room-qty" data-qty={qty}>
                      <StockCell
                        part={here}
                        data={{ stockOf: () => qty }}
                        locale={i18n.locale}
                        showMin
                      />
                    </span>
                    <span className="moves__meta ui-mono" data-testid="part-room-value">
                      {value === null ? t`no cost` : money(value)}
                    </span>
                    {reorder !== null ? (
                      <span className="moves__meta" data-testid="part-room-reorder">
                        <Trans>Reorder {formatQty(reorder, part.unit, i18n.locale)}</Trans>
                      </span>
                    ) : null}
                    {!room.deleted && mayLimitRoom(actor, siteId) && editing !== room.id ? (
                      <Button
                        size="sm"
                        onClick={() => setEditing(room.id)}
                        data-testid="part-room-limits"
                        aria-label={t`Limits in ${roomLabel(room)}`}
                      >
                        <Trans>Limits…</Trans>
                      </Button>
                    ) : null}
                    {editing === room.id ? (
                      <RoomLimitsSheet
                        part={part}
                        data={data}
                        room={room}
                        row={row}
                        onDone={() => setEditing(null)}
                      />
                    ) : null}
                  </li>
                );
              })}
            </ul>
            <p className="ui-muted part__note" data-testid="part-rooms-total">
              <Trans>
                Site total {formatQty(total, part.unit, i18n.locale)} · value{" "}
                {siteValue === null ? t`no cost` : money(siteValue)}
              </Trans>
            </p>
          </div>
        );
      })}
      {lone.length > 0 ? (
        <ul className="moves" data-testid="part-transfer-lost">
          {lone.map((m) => (
            <li key={m.id} className="moves__item">
              <span className="moves__what">
                <span className="moves__reason">
                  <Trans>Transfer not received</Trans>
                </span>
                <span className="moves__meta ui-muted">
                  <Trans>
                    {formatQty(-m.delta, part.unit, i18n.locale)} left {roomName(m.storeroom_id)}{" "}
                    and did not arrive. Undo puts it back.
                  </Trans>
                </span>
              </span>
              {mayTransferAt(actor, m.site_id) ? (
                <Button size="sm" onClick={() => void undo(m)} data-testid="part-transfer-undo">
                  <Trans>Undo</Trans>
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {undoError ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {undoError}</Trans>
        </p>
      ) : null}
      {transferRooms.length > 1 ? (
        transferring ? (
          <TransferSheet
            part={part}
            data={data}
            rooms={transferRooms}
            siteName={siteName}
            onDone={() => setTransferring(false)}
          />
        ) : (
          <div className="part__buttons">
            <Button onClick={() => setTransferring(true)} data-testid="part-transfer">
              <Trans>Transfer…</Trans>
            </Button>
          </div>
        )
      ) : null}
    </section>
  );
}

/** A part's own minimum and maximum in one storeroom (contracts §100.5); **Clear** removes them. */
function RoomLimitsSheet({
  part,
  data,
  room,
  row,
  onDone,
}: {
  part: PartRow;
  data: PartData;
  room: StoreroomRow;
  row: PartRoomLimitsRow | undefined;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const ids = { min: useId(), max: useId() };
  const [min, setMin] = useState(row?.min_qty == null ? "" : String(row.min_qty));
  const [max, setMax] = useState(row?.max_qty == null ? "" : String(row.max_qty));
  const [problem, setProblem] = useState<{ min?: string; max?: string }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = roomLabel(room);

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

  async function run(limits: { min_qty: number | null; max_qty: number | null } | null) {
    const write = roomLimitsWrite(data, part, room, limits);
    if (!write) {
      onDone();
      return;
    }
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

  function save(event: FormEvent<HTMLFormElement>): void {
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
    void run(a.value === null && b.value === null ? null : { min_qty: a.value, max_qty: b.value });
  }

  return (
    <form
      className="part__sheet"
      onSubmit={save}
      noValidate
      aria-label={t`Limits in ${label}`}
      data-testid="room-limits-sheet"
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
      <p className="ui-muted part__note">
        <Trans>
          A storeroom's own levels; the site's minimum and maximum keep holding the site's total.
        </Trans>
      </p>
      <div className="wo__buttons">
        <Button type="submit" variant="primary" disabled={busy}>
          <Trans>Save</Trans>
        </Button>
        {row ? (
          <Button disabled={busy} onClick={() => void run(null)} data-testid="room-limits-clear">
            <Trans>Clear</Trans>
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
 * Transfer… (contracts §100.4): from a storeroom to another of the same site — or, for an org-wide
 * part, of another site where the person is a manager — a quantity no larger than the source holds
 * on this device; one `writeMany` of the two halves.
 */
function TransferSheet({
  part,
  data,
  rooms,
  siteName,
  onDone,
}: {
  part: PartRow;
  data: PartData;
  rooms: ReadonlyArray<{ room: StoreroomRow; site: string }>;
  siteName: (siteId: string) => string;
  onDone: () => void;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const problemText = useQuantityProblemText();
  const ids = { from: useId(), to: useId(), qty: useId(), note: useId() };
  const orgWide = part.site_id === null;
  const severalSites = new Set(rooms.map((r) => r.site)).size > 1;
  const label = (x: { room: StoreroomRow; site: string }) =>
    severalSites ? `${siteName(x.site)} · ${roomLabel(x.room)}` : roomLabel(x.room);
  // the source: the storeroom with the most of the part, the default on a tie
  const firstFrom =
    [...rooms].sort(
      (a, b) => data.stockIn(part.id, b.room.id) - data.stockIn(part.id, a.room.id),
    )[0]?.room.id ?? "";
  const [from, setFrom] = useState(firstFrom);
  const fromRoom = rooms.find((r) => r.room.id === from);
  // a site's part stays at its site; an org-wide part may go to another site's storeroom
  const targets = rooms.filter((r) => r.room.id !== from && (orgWide || r.site === fromRoom?.site));
  const [to, setTo] = useState("");
  const toRoom = targets.find((r) => r.room.id === to) ?? targets[0];
  const [qty, setQty] = useState("");
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onHand = fromRoom ? data.stockIn(part.id, fromRoom.room.id) : 0;

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || !fromRoom || !toRoom) return;
    const parsed = parseQuantity(qty, part.unit);
    if ("problem" in parsed) {
      setProblem(problemText(parsed.problem, part.unit));
      return;
    }
    if (parsed.qty > onHand) {
      const have = formatQty(onHand, part.unit, i18n.locale);
      setProblem(t`Only ${have} in that storeroom.`);
      return;
    }
    setProblem(null);
    setBusy(true);
    setError(null);
    try {
      await sync.writeMany(
        transferWrites({
          part,
          from: { site_id: fromRoom.site, storeroom_id: fromRoom.room.id },
          to: { site_id: toRoom.site, storeroom_id: toRoom.room.id },
          qty: parsed.qty,
          note: note.trim() || null,
        }),
      );
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="part__sheet"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={t`Transfer between storerooms`}
      data-testid="transfer-sheet"
    >
      <div className="part__fields">
        <Field label={t`From`} htmlFor={ids.from}>
          <Select
            id={ids.from}
            value={from}
            disabled={busy}
            onChange={(e) => {
              setFrom(e.target.value);
              setTo("");
            }}
            data-testid="transfer-from"
          >
            {rooms.map((r) => (
              <option key={r.room.id} value={r.room.id}>
                {`${label(r)} · ${formatQty(data.stockIn(part.id, r.room.id), part.unit, i18n.locale)}`}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t`To`} htmlFor={ids.to}>
          <Select
            id={ids.to}
            value={toRoom?.room.id ?? ""}
            disabled={busy || targets.length === 0}
            onChange={(e) => setTo(e.target.value)}
            data-testid="transfer-to"
          >
            {targets.map((r) => (
              <option key={r.room.id} value={r.room.id}>
                {label(r)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t`Quantity`} htmlFor={ids.qty} error={problem ?? undefined}>
          <Input
            id={ids.qty}
            value={qty}
            inputMode="decimal"
            className="ui-mono"
            disabled={busy}
            invalid={problem !== null}
            onChange={(e) => setQty(e.target.value)}
          />
        </Field>
      </div>
      <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`}>
        <Textarea
          id={ids.note}
          rows={2}
          value={note}
          disabled={busy}
          onChange={(e) => setNote(e.target.value)}
        />
      </Field>
      {targets.length === 0 ? (
        <p className="ui-muted part__note">
          <Trans>No other storeroom to move it to.</Trans>
        </p>
      ) : null}
      <div className="wo__buttons">
        <Button type="submit" variant="primary" disabled={busy || targets.length === 0}>
          <Trans>Transfer</Trans>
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
