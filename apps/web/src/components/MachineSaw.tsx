// «What the machine saw» (contracts §181.3): the finding the machine's LineKeeper On device had
// behind a stop, kept once per stop by the server — the first of the stop's own `stopped`, a
// finding that opened during it or soon after, or a call for help. It sits under the stop in the
// Downtime block (`DowntimeBlock.tsx`), under the description on the work order made from the
// stop's request or the finding's (`WorkOrderMachineSaw`), and, as one line, in the machine feed
// (`MachineFeed.tsx`). The words are the device's data (English); the labels are LK Up's. The
// server's read is online only, for those who read like a technician at the machine's site
// (`useStopContexts`): offline, on an older server, on a refusal and for an operator nothing is
// drawn and no error shown. Nothing here writes, and nothing is asked of the device.

import "./machine-saw.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { readsLikeTechnician, roleAt } from "@lkup/schema";
import { useMemo } from "react";
import { useDowntimeEvents } from "../lib/downtime-hooks.ts";
import { type StopContext, useStopContexts } from "../lib/lk-device-asset.ts";
import { useActor, usePendingKeys } from "../sync/replica.ts";

/** How the context is dated against its stop: «at the stop», or «n min after the stop began». */
export function minutesAfterStart(context: StopContext, startedAt: number | null): number | null {
  if (context.kind === "run_state") return 0;
  if (startedAt === null) return null;
  return Math.max(0, Math.round((context.at - startedAt) / 60_000));
}

/**
 * One stop's context. `startedAt` is when the stop began (the replica's record); without it a
 * context that did not come with the stop says only which device saw it.
 */
export function MachineSaw({
  context,
  startedAt,
  testId = "machine-saw",
}: {
  context: StopContext;
  startedAt: number | null;
  testId?: string;
}) {
  const { t } = useLingui();
  const name = context.device;
  const minutes = minutesAfterStart(context, startedAt);
  const from =
    minutes === null
      ? t`LineKeeper device ${name}`
      : minutes === 0
        ? t`LineKeeper device ${name} · at the stop`
        : t`LineKeeper device ${name} · ${minutes} min after the stop began`;
  const { upstream, downstream } = context;
  const look = context.candidates.join("; ");
  const checkFirst = context.check_first;
  return (
    <div className="machine-saw" data-testid={testId}>
      <p className="machine-saw__head">
        <strong className="machine-saw__title">
          <Trans>What the machine saw</Trans>
        </strong>
        <span className="ui-muted machine-saw__from" data-testid="machine-saw-from">
          {from}
        </span>
      </p>
      <p className="machine-saw__message" data-testid="machine-saw-message">
        {context.message}
      </p>
      {upstream && downstream ? (
        <p className="machine-saw__line" data-testid="machine-saw-between">
          <Trans>
            Between: {upstream} → {downstream}
          </Trans>
        </p>
      ) : null}
      {look !== "" ? (
        <p className="machine-saw__line" data-testid="machine-saw-look">
          <Trans>Look at: {look}</Trans>
        </p>
      ) : null}
      {checkFirst ? (
        <p className="machine-saw__line" data-testid="machine-saw-check">
          <Trans>Check first: {checkFirst}</Trans>
        </p>
      ) : null}
      {context.summary ? (
        <p className="ui-muted machine-saw__line" data-testid="machine-saw-summary">
          {context.summary}
        </p>
      ) : null}
    </div>
  );
}

/**
 * How often the work order page asks again while this phone still has changes to push: the server
 * finds the order's stops from its own copy of the order and of the request accepted into it, so
 * an ask made at once for an order made a moment ago can reach it before the push does.
 */
const ORDER_STOP_REFRESH_MS = 3000;

/**
 * The contexts of a work order (contracts §181.3): the stops that are the order's, or that its
 * request names, or whose finding's request was accepted into it — as the server finds them, the
 * newest three. Under the description of the work order page; nothing for an operator, offline, on
 * an older server, or when no stop of the order has one. While the outbox holds changes it asks
 * every few seconds and once more when the last one is confirmed (`ORDER_STOP_REFRESH_MS`).
 */
export function WorkOrderMachineSaw({
  assetId,
  siteId,
  workOrderId,
}: {
  assetId: string | null;
  siteId: string | null;
  workOrderId: string;
}) {
  const actor = useActor();
  const may = actor !== null && readsLikeTechnician(roleAt(actor, siteId));
  const unsent = usePendingKeys().size > 0;
  const contexts = useStopContexts(
    assetId ?? "",
    { workOrder: workOrderId },
    may && !!assetId,
    unsent ? ORDER_STOP_REFRESH_MS : undefined,
  );
  const events = useDowntimeEvents();
  const items = useMemo(() => {
    const startedAt = new Map(events.map((e) => [e.id, e.started_at]));
    return Object.entries(contexts)
      .map(([id, context]) => ({ id, context, startedAt: startedAt.get(id) ?? null }))
      .sort(
        (a, b) =>
          (b.startedAt ?? b.context.at) - (a.startedAt ?? a.context.at) || (a.id < b.id ? 1 : -1),
      );
  }, [contexts, events]);
  if (items.length === 0) return null;
  return (
    <div className="machine-saw__list" data-testid="wo-machine-saw">
      {items.map((item) => (
        <MachineSaw key={item.id} context={item.context} startedAt={item.startedAt} />
      ))}
    </div>
  );
}
