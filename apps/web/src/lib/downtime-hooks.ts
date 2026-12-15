// Downtime read from the replica and written through the sync queue (contracts §29): the events
// as `DowntimeEvent`s, a clock that ticks for the "down for 1 h 12 min" lamps, the reasons in the
// reader's language, and the writes of a list of patches.

import { useLingui } from "@lingui/react";
import { useLingui as useLinguiMacro } from "@lingui/react/macro";
import { DOWNTIME_REASONS, type DowntimeReason } from "@lkup/schema";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSync } from "../sync/context.tsx";
import { useReplica } from "../sync/replica.ts";
import { type DowntimeEvent, type DowntimePatch, downtimeFromFields } from "./downtime.ts";
import { DOWNTIME_REASON_LABELS } from "./downtime-labels.ts";
import { downtimeReasonText, useDowntimeReasonDefs } from "./downtime-reasons.ts";

/** Every downtime event in the replica's view, soft-deleted ones marked. */
export function useDowntimeEvents(): DowntimeEvent[] {
  const states = useReplica("downtime_event");
  return useMemo(() => {
    const out: DowntimeEvent[] = [];
    for (const s of states) {
      if (s.cls === "editable") out.push(downtimeFromFields(s.entity_id, s.fields));
    }
    return out;
  }, [states]);
}

/** `Date.now()`, refreshed every `intervalMs` while mounted. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** Reason → its wording in the current language. */
export function useDowntimeReasonLabels(): Record<DowntimeReason, string> {
  // `_` changes with the language, `i18n` itself does not.
  const { _ } = useLingui();
  return useMemo(() => {
    const out = {} as Record<DowntimeReason, string>;
    for (const r of DOWNTIME_REASONS) out[r] = _(DOWNTIME_REASON_LABELS[r]);
    return out;
  }, [_]);
}

/**
 * A stop's reason in the reader's words (contracts §86): the configurable reason's label when the
 * stop names one (marked when deleted since), else the built-in reason's words.
 */
export function useDowntimeReasonWords(): (
  e: Pick<DowntimeEvent, "reason" | "reason_def_id">,
) => string {
  const { t } = useLinguiMacro();
  const builtIn = useDowntimeReasonLabels();
  const defs = useDowntimeReasonDefs();
  return useCallback(
    (e) => downtimeReasonText(e, defs, builtIn, (label) => t`${label} (removed)`),
    [defs, builtIn, t],
  );
}

/** Writes each patch as one `downtime_event` update, in order. */
export function useWriteDowntimePatches(): (patches: readonly DowntimePatch[]) => Promise<void> {
  const sync = useSync();
  return useCallback(
    async (patches) => {
      for (const p of patches) {
        await sync.write({
          entity: "downtime_event",
          entity_id: p.id,
          kind: "update",
          payload: { ...p.patch },
        });
      }
    },
    [sync],
  );
}
