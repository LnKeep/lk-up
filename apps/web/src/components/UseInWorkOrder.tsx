// Use in a work order… on the part page (contracts §36; the "scan the bin → the part → take it
// into the current work order" of docs/QR_SCENARIOS.md), technician and up: the person's open or
// in-progress work orders of the part's site — assigned to them first, then the site's others the
// matrix lets them update — the quantity (1 by default; whole numbers for pieces) and a note;
// one `inventory_movement` append `{ delta: −qty, reason: consumption, work_order_id,
// unit_cost_at: the part's cost now }` through `useSync().write`, queued offline like every op.
// The stock warning never refuses. Contracts §76.5: an org-wide part is taken from the storeroom of
// the site the part page acts on (`siteId`), into that site's work orders. The part page only
// places this sheet.

import { Trans, useLingui } from "@lingui/react/macro";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input, Select, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import {
  formatQty,
  movementWrite,
  type PartRow,
  parseQuantity,
  useQuantityProblemText,
} from "../lib/parts.tsx";
import { compareWorkOrders, mayUpdateWorkOrder, statusOf } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";
import { useMyRunningTimer } from "./WorkTimer.tsx";

/**
 * Contracts §137.3: the work order the sheet opens on — the one the person's timer runs on, else
 * their only open or in-progress one, else none (they choose). Pure: the lists → an id or "".
 */
export function defaultWorkOrder(mine: readonly EditableState[], runningOn: string | null): string {
  if (runningOn && mine.some((wo) => wo.entity_id === runningOn)) return runningOn;
  const inProgress = mine.filter((wo) => statusOf(wo) === "in_progress");
  if (inProgress.length === 1) return inProgress[0]?.entity_id ?? "";
  if (mine.length === 1) return mine[0]?.entity_id ?? "";
  return "";
}

/** Work orders a part can be taken into: open or in progress (contracts §36). */
const TAKING_STATUSES = new Set(["open", "in_progress"]);

function label(wo: EditableState): string {
  const number = fieldString(wo, "number");
  const title = fieldString(wo, "title") ?? "";
  return number ? `${number} · ${title}` : title;
}

export function UseInWorkOrderSheet({
  part,
  siteId,
  storeroomId,
  stock,
  onDone,
}: {
  part: PartRow;
  /** The storeroom's site: its work orders take the part (a site's part: its own site). */
  siteId: string;
  storeroomId: string;
  stock: number;
  onDone: () => void;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const workOrders = useLive("work_order");
  const problemText = useQuantityProblemText();
  const ids = { wo: useId(), qty: useId(), note: useId() };
  const timer = useMyRunningTimer();

  const { mine, others } = useMemo(() => {
    const open = workOrders
      .filter(
        (wo) =>
          wo.fields.site_id === siteId &&
          TAKING_STATUSES.has(statusOf(wo)) &&
          mayUpdateWorkOrder(actor, wo.fields, {}),
      )
      .sort(compareWorkOrders);
    const me = sync.personId;
    return {
      mine: open.filter((wo) => me !== null && wo.fields.assignee_id === me),
      others: open.filter((wo) => me === null || wo.fields.assignee_id !== me),
    };
  }, [workOrders, siteId, actor, sync.personId]);

  // Contracts §137.3: the sheet opens on the work order in hand; the person can still change it.
  const [choice, setChoice] = useState(() => defaultWorkOrder(mine, timer?.work_order_id ?? null));
  const [qty, setQty] = useState("1");
  const [note, setNote] = useState("");
  const [woProblem, setWoProblem] = useState<string | null>(null);
  const [qtyProblem, setQtyProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parsed = parseQuantity(qty, part.unit);
  const amount = "qty" in parsed ? parsed.qty : null;
  const short = amount !== null && stock - amount < 0;

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    let bad = false;
    if (choice === "") {
      setWoProblem(t`Choose a work order.`);
      bad = true;
    }
    if (!("qty" in parsed)) {
      setQtyProblem(problemText(parsed.problem, part.unit));
      bad = true;
    }
    if (bad || !("qty" in parsed)) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write(
        movementWrite({
          site_id: siteId,
          part_id: part.id,
          storeroom_id: storeroomId,
          delta: -parsed.qty,
          reason: "consumption",
          work_order_id: choice,
          unit_cost_at: part.unit_cost,
          note: note.trim() || null,
        }),
      );
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const title = t`Use in a work order`;
  return (
    <form
      className="part__sheet"
      onSubmit={onSubmit}
      noValidate
      aria-label={title}
      data-testid="use-wo-sheet"
    >
      <h3 className="wo__sheet-title">{title}</h3>
      {mine.length === 0 && others.length === 0 ? (
        <p className="ui-muted part__note" data-testid="use-wo-none">
          <Trans>No open work order on this site yet. Create one first.</Trans>
        </p>
      ) : null}
      <div className="part__fields">
        <Field
          label={t`Work order`}
          htmlFor={ids.wo}
          error={woProblem ?? undefined}
          className="part__wide"
        >
          <Select
            id={ids.wo}
            value={choice}
            disabled={busy}
            invalid={woProblem !== null}
            data-testid="use-wo-select"
            onChange={(e) => {
              setChoice(e.target.value);
              setWoProblem(null);
            }}
          >
            <option value="">{t`Choose a work order`}</option>
            {mine.length > 0 ? (
              <optgroup label={t`Assigned to me`}>
                {mine.map((wo) => (
                  <option key={wo.entity_id} value={wo.entity_id}>
                    {label(wo)}
                  </option>
                ))}
              </optgroup>
            ) : null}
            {others.length > 0 ? (
              <optgroup label={mine.length > 0 ? t`Other open work orders` : t`Open work orders`}>
                {others.map((wo) => (
                  <option key={wo.entity_id} value={wo.entity_id}>
                    {label(wo)}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </Select>
        </Field>
        <Field
          label={t`Quantity`}
          htmlFor={ids.qty}
          error={qtyProblem ?? undefined}
          hint={
            part.unit === "pc"
              ? t`Whole pieces. The stock now is ${formatQty(stock, part.unit, i18n.locale)}.`
              : t`In ${part.unit}; decimals allowed. The stock now is ${formatQty(stock, part.unit, i18n.locale)}.`
          }
        >
          <Input
            id={ids.qty}
            value={qty}
            inputMode="decimal"
            className="ui-mono"
            disabled={busy}
            invalid={qtyProblem !== null}
            data-testid="use-wo-qty"
            onChange={(e) => {
              setQty(e.target.value);
              setQtyProblem(null);
            }}
          />
        </Field>
        <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`}>
          <Textarea
            id={ids.note}
            rows={2}
            value={note}
            maxLength={200}
            disabled={busy}
            placeholder={t`Where it went, what was wrong…`}
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
      </div>
      {short ? (
        <p className="wo__warn part__note" role="status" data-testid="use-part-warning">
          {stock > 0 ? (
            <Trans>
              Only {formatQty(stock, part.unit, i18n.locale)} in stock. The movement is recorded
              anyway; the manager is told when the stock goes below zero.
            </Trans>
          ) : (
            <Trans>
              Out of stock ({formatQty(stock, part.unit, i18n.locale)} now). The movement is
              recorded anyway; the manager is told when the stock goes below zero.
            </Trans>
          )}
        </p>
      ) : null}
      <div className="wo__buttons">
        <Button type="submit" variant="primary" disabled={busy} data-testid="use-wo-confirm">
          <Trans context="verb: take this part">Use</Trans>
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
