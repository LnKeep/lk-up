// Use the BOM… on a work order (contracts §80.3): every BOM line of the work order's machine that
// the work order's site may take (its own parts and the org-wide ones, §76.5) with a tick (on) and
// the quantity prefilled from the BOM — editable, any positive number (whole for a count unit,
// §72.3) — the stock of the work order's site beside it and a short line flagged (allowed, like
// §36: the movement is the truth of what was taken). **Use** writes one consumption per ticked
// line — exactly what «Use a part…» writes for it (`bomUseWrites` → `consumptionWrite`) — in one
// `writeMany`. The Parts used section opens it beside Use a part…. Contracts §105.5: **Reserve N
// lines** beside it (while the work order may still reserve) writes a reservation of each ticked
// line's quantity as the total in the default storeroom — a create or the line's total set
// (`bomReserveWrites`) — in one `writeMany`, so reserving the BOM twice does not double it.

import "../pages/parts.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { ReservationLine } from "@lkup/schema";
import { Button, Input } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { type BomLine, type BomPick, bomUseWrites, machineBom } from "../lib/bom.ts";
import { formatQty, type PartData, parseQuantity, useQuantityProblemText } from "../lib/parts.tsx";
import { bomReserveWrites } from "../lib/reservations.ts";
import { useSync } from "../sync/context.tsx";
import { RoomSelect } from "./PartStorerooms.tsx";

/** The BOM lines of a machine a work order of `siteId` may take (its site's and org-wide parts). */
export function usableBomLines(
  data: Pick<PartData, "compat" | "partById" | "stockAt">,
  assetId: string | null,
  siteId: string | null,
): BomLine[] {
  if (!assetId || !siteId) return [];
  return machineBom(data, assetId, siteId).lines.filter(
    (l) => l.part.site_id === siteId || l.part.site_id === null,
  );
}

interface LineState {
  on: boolean;
  text: string;
}

export function UseBomSheet({
  workOrderId,
  siteId,
  assetId,
  storeroomId,
  data,
  onDone,
  reserveLines,
}: {
  workOrderId: string;
  siteId: string;
  assetId: string;
  storeroomId: string;
  data: PartData;
  onDone: () => void;
  /**
   * Contracts §105.5: the work order's reservation lines when the person may reserve on it — the
   * sheet then offers Reserve N lines; undefined = no reserving here.
   */
  reserveLines?: readonly ReservationLine[];
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const problemText = useQuantityProblemText();
  const rooms = useMemo(() => data.roomsOfSite(siteId), [data, siteId]);
  const [room, setRoom] = useState(storeroomId);
  const lines = useMemo(() => {
    const all = usableBomLines(data, assetId, siteId);
    // Contracts §109.5: with several storerooms each line's stock is the chosen one's.
    return rooms.length > 1
      ? all.map((l) => ({ ...l, stock: data.stockIn(l.part.id, room) }))
      : all;
  }, [data, assetId, siteId, rooms, room]);
  const [state, setState] = useState<Record<string, LineState>>({});
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const baseId = useId();

  const stateOf = (l: BomLine): LineState =>
    state[l.compat.id] ?? { on: true, text: String(l.qty) };
  const ticked = lines.filter((l) => stateOf(l).on);

  function set(l: BomLine, next: Partial<LineState>): void {
    setState((s) => ({ ...s, [l.compat.id]: { ...stateOf(l), ...next } }));
    setProblems((p) => {
      const { [l.compat.id]: _gone, ...rest } = p;
      return rest;
    });
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    await submit("use");
  }

  async function submit(mode: "use" | "reserve"): Promise<void> {
    if (busy) return;
    if (ticked.length === 0) {
      setError(t`Tick at least one line.`);
      return;
    }
    const picks: BomPick[] = [];
    const found: Record<string, string> = {};
    for (const l of ticked) {
      const parsed = parseQuantity(stateOf(l).text, l.part.unit);
      if ("qty" in parsed) picks.push({ part: l.part, qty: parsed.qty });
      else found[l.compat.id] = problemText(parsed.problem, l.part.unit);
    }
    if (Object.keys(found).length > 0) {
      setProblems(found);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const where = { site_id: siteId, storeroom_id: room, work_order_id: workOrderId };
      await sync.writeMany(
        mode === "reserve"
          ? bomReserveWrites(picks, where, reserveLines ?? [])
          : bomUseWrites(picks, where),
      );
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const count = ticked.length;
  return (
    <form
      className="part__sheet used__sheet"
      onSubmit={onSubmit}
      noValidate
      aria-label={t`Use the BOM`}
      data-testid="use-bom-sheet"
    >
      <h3 className="wo__sheet-title">
        <Trans>Use the BOM</Trans>
      </h3>
      <p className="ui-muted part__note">
        <Trans>
          Untick what was not used and change the quantities to what was taken. Each line is
          recorded as its own use of the part.
        </Trans>
      </p>
      <RoomSelect
        rooms={rooms}
        value={room}
        onChange={setRoom}
        testId="use-bom-room"
        disabled={busy}
      />
      <ul className="fits">
        {lines.map((l) => {
          const st = stateOf(l);
          const parsed = parseQuantity(st.text, l.part.unit);
          const amount = "qty" in parsed ? parsed.qty : null;
          const short = st.on && amount !== null && l.stock - amount < 0;
          const qtyId = `${baseId}-${l.compat.id}`;
          const problem = problems[l.compat.id];
          return (
            <li
              key={l.compat.id}
              className="bom-use__line"
              data-testid="use-bom-line"
              data-part={l.part.id}
              data-short={short ? "true" : "false"}
            >
              <input
                type="checkbox"
                className="bom-use__check"
                checked={st.on}
                disabled={busy}
                aria-label={t`Use ${l.part.name}`}
                data-testid="use-bom-tick"
                onChange={(e) => set(l, { on: e.target.checked })}
              />
              <label className="fits__link" htmlFor={qtyId}>
                <span className="ui-mono fits__code">{l.part.code ?? "—"}</span>
                <span className="fits__name">{l.part.name}</span>
              </label>
              <Input
                id={qtyId}
                value={st.text}
                inputMode="decimal"
                className="ui-mono"
                disabled={busy || !st.on}
                invalid={problem !== undefined}
                aria-label={t`Quantity of ${l.part.name}`}
                data-testid="use-bom-qty"
                onChange={(e) => set(l, { text: e.target.value })}
              />
              <span className="bom-use__meta ui-muted">
                {l.part.bin ? (
                  <Trans>
                    BOM {formatQty(l.qty, l.part.unit, i18n.locale)} · bin {l.part.bin} · stock{" "}
                    {formatQty(l.stock, l.part.unit, i18n.locale)}
                  </Trans>
                ) : (
                  <Trans>
                    BOM {formatQty(l.qty, l.part.unit, i18n.locale)} · stock{" "}
                    {formatQty(l.stock, l.part.unit, i18n.locale)}
                  </Trans>
                )}
                {short ? (
                  <>
                    {" · "}
                    <span className="wo__warn" data-testid="use-bom-short">
                      <Trans>short</Trans>
                    </span>
                  </>
                ) : null}
              </span>
              {problem ? (
                <span className="ui-field__error" role="alert">
                  {problem}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
      {lines.some((l) => {
        const st = stateOf(l);
        const parsed = parseQuantity(st.text, l.part.unit);
        return st.on && "qty" in parsed && l.stock - parsed.qty < 0;
      }) ? (
        <p className="wo__warn part__note" role="status" data-testid="use-bom-warning">
          <Trans>
            Some lines are short of stock. The movements are recorded anyway; the manager is told
            when the stock goes below zero.
          </Trans>
        </p>
      ) : null}
      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="wo__buttons">
        <Button type="submit" variant="primary" disabled={busy} data-testid="use-bom-confirm">
          <Plural value={count} one="Use # line" other="Use # lines" />
        </Button>
        {reserveLines ? (
          <Button disabled={busy} onClick={() => submit("reserve")} data-testid="use-bom-reserve">
            <Plural value={count} one="Reserve # line" other="Reserve # lines" />
          </Button>
        ) : null}
        <Button disabled={busy} onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </form>
  );
}
