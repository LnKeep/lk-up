// «Same as last time» (contracts §154): under the asset of a new work order or request, a note that
// the machine was fixed lately — «This machine was repaired recently · fixed 3 days ago · WO-12 …» —
// and a button that copies the earlier fix. The rule is `findRepeat` of @lkup/schema over the
// replica (offline too); the form that hosts the notice decides what the copy does and writes.

import "./repeat-notice.css";
import { plural } from "@lingui/core/macro";
import { Plural, useLingui } from "@lingui/react/macro";
import { findRepeat, type RepeatMatch } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button } from "@lkup/ui";
import { useCallback, useMemo } from "react";
import { Link } from "react-router";
import { useNow } from "../lib/downtime-hooks.ts";
import { useCodeLabel } from "../lib/failure-codes.tsx";
import { toMovementRow } from "../lib/parts.tsx";
import {
  machineHistory,
  machineOfAsset,
  type RepeatCopy,
  repeatCopyOf,
  repeatPartLines,
} from "../lib/repeat.ts";
import { mayReserve } from "../lib/reservations.ts";
import { estimateText } from "../lib/timer.ts";
import { fieldString, useActor, useLive, useReplica } from "../sync/replica.ts";

/** The earlier fix the rule found, with its record. */
export interface RepeatHit {
  match: RepeatMatch;
  earlier: EditableState;
}

/**
 * The earlier fix of the machine `assetId` is on, or null: neither form knows a failure code, so
 * the rule is asked without one (the 30-day branch; contracts §154). From the replica only.
 */
export function useRepeatHit(assetId: string | null): RepeatHit | null {
  const workOrders = useLive("work_order");
  const assetStates = useReplica("asset");
  const now = useNow(60_000);
  return useMemo(() => {
    if (!assetId) return null;
    const assets = assetStates.filter((a): a is EditableState => a.cls === "editable");
    const match = findRepeat(machineHistory(workOrders, assets, null), {
      machine_id: machineOfAsset(assetId, assets),
      problem_code_id: null,
      now,
    });
    if (match === null) return null;
    const earlier = workOrders.find((w) => w.entity_id === match.work_order_id);
    return earlier ? { match, earlier } : null;
  }, [assetId, workOrders, assetStates, now]);
}

/**
 * What the button copies from the earlier work order for a new one at `siteId` on `assetId`:
 * its codes, cause, estimate and — when the person may reserve there — the parts it used.
 */
export function useRepeatCopier(): (hit: RepeatHit, assetId: string, siteId: string) => RepeatCopy {
  const actor = useActor();
  const movements = useReplica("inventory_movement");
  const parts = useLive("part");
  const rooms = useLive("storeroom");
  return useCallback(
    (hit, assetId, siteId) => {
      const lines = mayReserve(actor, siteId)
        ? repeatPartLines(
            hit.earlier.entity_id,
            movements.filter((s) => s.cls === "row").map((s) => toMovementRow(s)),
            {
              siteId,
              parts: parts.map((p) => ({ id: p.entity_id, site_id: fieldString(p, "site_id") })),
              storerooms: rooms.map((r) => ({
                id: r.entity_id,
                site_id: fieldString(r, "site_id") ?? "",
              })),
            },
          )
        : [];
      return repeatCopyOf(hit.earlier, assetId, lines);
    },
    [actor, movements, parts, rooms],
  );
}

/** «Copied from WO-12: problem BRD · Breakdown, cause …, estimate 1:30, 2 parts.» */
export function useRepeatSummary(): (copy: RepeatCopy) => string {
  const { t } = useLingui();
  const label = useCodeLabel();
  return (copy) => {
    const bits: string[] = [];
    const problem = label(copy.problem_code_id);
    const cause = label(copy.cause_code_id);
    if (problem) bits.push(t`problem ${problem}`);
    if (cause) bits.push(t`cause ${cause}`);
    if (copy.cause && !cause) bits.push(t`cause noted`);
    if (copy.estimate_min !== null) {
      const estimate = estimateText(copy.estimate_min);
      bits.push(t`estimate ${estimate}`);
    }
    const count = copy.parts.length;
    if (count > 0) bits.push(plural(count, { one: "# part reserved", other: "# parts reserved" }));
    const number = copy.number ?? t`Number pending`;
    const what = bits.length > 0 ? bits.join(", ") : t`nothing more to copy`;
    return t`Copied from ${number}: ${what}. It will be linked as related.`;
  };
}

export function RepeatNotice({
  assetId,
  copiedText,
  onCopy,
  onUndo,
  canCopy = () => true,
  disabled = false,
}: {
  /** The asset the form is on; nothing shows without one. */
  assetId: string | null;
  /** What the copy did, once the button was pressed; null before. */
  copiedText: string | null;
  onCopy: (hit: RepeatHit) => void;
  onUndo: () => void;
  /** False when the person may not link from the earlier work order: the note shows, no button. */
  canCopy?: (hit: RepeatHit) => boolean;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const hit = useRepeatHit(assetId);
  if (hit === null && copiedText === null) return null;
  const number = hit ? (fieldString(hit.earlier, "number") ?? t`Number pending`) : "";
  const title = hit ? (fieldString(hit.earlier, "title") ?? "") : "";
  return (
    <section
      className="repeat-notice"
      aria-live="polite"
      data-testid="repeat-notice"
      data-kind={hit?.match.kind}
      data-days={hit?.match.days}
      data-wo={hit?.match.work_order_id}
    >
      {hit ? (
        <p className="repeat-notice__head">
          <strong>
            {hit.match.kind === "same_code"
              ? t`The same problem happened before`
              : t`This machine was repaired recently`}
          </strong>{" "}
          <span className="ui-muted">
            <Plural
              value={hit.match.days}
              _0="Fixed today"
              one="Fixed # day ago"
              other="Fixed # days ago"
            />
          </span>
          {" · "}
          <Link to={`/work-orders/${hit.earlier.entity_id}`} data-testid="repeat-link">
            {number} · {title}
          </Link>
        </p>
      ) : null}
      {copiedText !== null ? (
        <div className="repeat-notice__done">
          <p data-testid="repeat-copied">{copiedText}</p>
          <Button size="sm" disabled={disabled} onClick={onUndo} data-testid="repeat-undo">
            {t`Undo`}
          </Button>
        </div>
      ) : hit && canCopy(hit) ? (
        <Button
          size="sm"
          variant="primary"
          disabled={disabled}
          onClick={() => onCopy(hit)}
          data-testid="repeat-copy"
        >
          {t`Same as last time`}
        </Button>
      ) : null}
    </section>
  );
}
