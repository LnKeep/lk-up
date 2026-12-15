// "Machine is running again" in the work order's Done sheet (contracts §29): when the work
// order's asset has an ongoing downtime the person may end, a checkbox (checked) that ends it
// with the work order — `ended_at = now`, and the work order on the event when it has none (an
// operator ends any stop of the site, §173, and never sets the work order; the matrix). When every
// stop it would end has no reason yet and the person may set one (technician and up), a **Reason**
// select appears under the checkbox and a choice goes into the same patch (contracts §144).

import { Trans } from "@lingui/react/macro";
import { DEFAULT_DOWNTIME_REASON } from "@lkup/schema";
import { useCallback, useId, useMemo, useState } from "react";
import { asksReason, endPatches, ongoing } from "../lib/downtime.ts";
import { useDowntimeEvents, useWriteDowntimePatches } from "../lib/downtime-hooks.ts";
import { reasonChoiceFields } from "../lib/downtime-reasons.ts";
import { useActor } from "../sync/replica.ts";
import { DowntimeReasonSelect } from "./DowntimeReasonSelect.tsx";

export interface DoneDowntime {
  /** The asset is down and the person may end at least one of its events. */
  show: boolean;
  checked: boolean;
  setChecked(checked: boolean): void;
  /** The stops carry no reason and the person may set one: the Reason select shows. */
  askReason: boolean;
  /** The Reason select's value: a built-in code or `def:<id>`; `unspecified` leaves it be. */
  reason: string;
  setReason(reason: string): void;
  /** The site of the stops, for the site's own reasons. */
  siteId: string | null;
  /** Back to checked, no reason chosen, for the next time the sheet opens. */
  reset(): void;
  /** Ends the events when checked (after the work order is done); nothing otherwise. */
  apply(): Promise<void>;
}

export function useDoneDowntime(assetId: string | null, workOrderId: string): DoneDowntime {
  const actor = useActor();
  const events = useDowntimeEvents();
  const write = useWriteDowntimePatches();
  const [checked, setChecked] = useState(true);
  const [reason, setReason] = useState<string>(DEFAULT_DOWNTIME_REASON);
  const down = useMemo(() => (assetId ? ongoing(events, assetId) : []), [events, assetId]);
  const show = endPatches(down, actor, Date.now(), workOrderId).length > 0;
  const askReason = show && asksReason(down, actor, Date.now(), workOrderId);
  const siteId = down[0]?.site_id ?? null;
  const apply = useCallback(async () => {
    if (!checked || !show) return;
    const choice = askReason ? reasonChoiceFields(reason) : null;
    await write(endPatches(down, actor, Date.now(), workOrderId, choice));
  }, [checked, show, askReason, reason, write, down, actor, workOrderId]);
  const reset = useCallback(() => {
    setChecked(true);
    setReason(DEFAULT_DOWNTIME_REASON);
  }, []);
  return { show, checked, setChecked, askReason, reason, setReason, siteId, reset, apply };
}

export function DoneDowntimeCheck({
  state,
  disabled,
}: {
  state: DoneDowntime;
  disabled?: boolean;
}) {
  const id = useId();
  if (!state.show) return null;
  return (
    <>
      <label className="settings__check wo__running" htmlFor={id} data-testid="wo-done-running">
        <input
          id={id}
          type="checkbox"
          checked={state.checked}
          disabled={disabled}
          onChange={(e) => state.setChecked(e.target.checked)}
        />
        <Trans>Machine is running again</Trans>
      </label>
      {state.askReason && state.checked ? (
        <DowntimeReasonSelect
          value={state.reason}
          onChange={state.setReason}
          siteId={state.siteId}
          disabled={disabled}
          testId="wo-done-reason"
        />
      ) : null}
    </>
  );
}
