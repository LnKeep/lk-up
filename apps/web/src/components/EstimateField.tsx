// "Estimate" in the work order and PM forms (contracts §64.4): how long the work should take,
// typed as `h:mm` or whole minutes (`parseEstimate`, up to a week). The PM form keeps the
// schedule's hint «Last 5 took 1:20 on average» (tier 1). Contracts §74.3: the work order form
// (and the card, `TypicalEstimate`) shows «Typical: 1:20 — average of 7 similar (same
// procedure)» — the first tier of similar done work orders with at least three that have
// labour — and **Use** fills it in. Nothing is written until Use (and Save) is pressed. No AI.

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { formatDuration, type SimilarTarget, type SimilarTier } from "@lkup/schema";
import { Button, Field, Input } from "@lkup/ui";
import { useId, useMemo } from "react";
import {
  estimateSamples,
  estimateSuggestion,
  laborMinutesByWo,
  similarCandidates,
  similarEstimate,
} from "../lib/timer.ts";
import { useLive, useReplica } from "../sync/replica.ts";
import "./work-timer.css";

/** The suggestion for a schedule's work order, or null (none without done work with labour). */
export function useEstimateSuggestion(
  scheduleId: string | null | undefined,
): { minutes: number; runs: number } | null {
  const workOrders = useLive("work_order");
  const laborRows = useReplica("labor_entry");
  return useMemo(() => {
    if (!scheduleId) return null;
    const minutes = laborMinutesByWo(laborRows);
    return estimateSuggestion(estimateSamples(workOrders, scheduleId, minutes));
  }, [scheduleId, workOrders, laborRows]);
}

/** Contracts §74.3: what each tier says in «… similar (same procedure)». */
const TIER_NAMES: Record<SimilarTier, MessageDescriptor> = {
  schedule: msg`same schedule`,
  procedure_asset: msg`same procedure and asset`,
  procedure: msg`same procedure`,
  asset_type: msg`same asset and type`,
  category_type: msg`same asset category and type`,
};

/** The work order «Typical» is for; its asset's category is read from the replica. */
export type SimilarFor = Omit<SimilarTarget, "asset_category_id">;

/** «Typical» for a work order (contracts §74.3), or null when no tier has three. */
export function useSimilarEstimate(
  target: SimilarFor | null,
): { minutes: number; runs: number; tier: SimilarTier } | null {
  const workOrders = useLive("work_order");
  const assets = useLive("asset");
  const laborRows = useReplica("labor_entry");
  const key = target ? JSON.stringify(target) : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for the target's fields
  return useMemo(() => {
    if (!target) return null;
    const categories = new Map(
      assets.map((a) => [
        a.entity_id,
        typeof a.fields.category_id === "string" ? a.fields.category_id : null,
      ]),
    );
    const candidates = similarCandidates(
      workOrders,
      laborMinutesByWo(laborRows),
      (id) => categories.get(id) ?? null,
    );
    const category = target.asset_id ? (categories.get(target.asset_id) ?? null) : null;
    return similarEstimate({ ...target, asset_category_id: category }, candidates);
  }, [key, workOrders, assets, laborRows]);
}

/** «Typical: 1:20 — average of 7 similar (same procedure)» with **Use**. */
export function TypicalHint({
  typical,
  onUse,
  disabled,
}: {
  typical: { minutes: number; runs: number; tier: SimilarTier };
  onUse: (text: string) => void;
  disabled?: boolean | undefined;
}) {
  const { t, i18n } = useLingui();
  const text = formatDuration(typical.minutes);
  const runs = typical.runs;
  const basis = i18n._(TIER_NAMES[typical.tier]);
  return (
    <span className="wo-estimate__suggest" data-testid="estimate-typical">
      <span>{t`Typical: ${text} — average of ${runs} similar (${basis})`}</span>
      <Button
        size="sm"
        disabled={disabled}
        onClick={() => onUse(text)}
        data-testid="estimate-typical-use"
      >
        {t`Use`}
      </Button>
    </span>
  );
}

export function EstimateField({
  value,
  onChange,
  error,
  disabled,
  scheduleId,
  similar,
}: {
  value: string;
  onChange: (value: string) => void;
  error?: string | undefined;
  disabled?: boolean;
  /** The PM form's own schedule: offers «Last 5 took …» (contracts §64.4). */
  scheduleId?: string | null;
  /** Contracts §74.3: the work order the form edits or creates — offers «Typical: …». */
  similar?: SimilarFor | null;
}) {
  const { t } = useLingui();
  const id = useId();
  const suggestion = useEstimateSuggestion(similar ? null : scheduleId);
  const typical = useSimilarEstimate(similar ?? null);
  const suggested = suggestion ? formatDuration(suggestion.minutes) : null;
  const runs = suggestion?.runs ?? 0;
  return (
    <Field
      label={t`Estimate`}
      htmlFor={id}
      optional={t`optional`}
      error={error}
      hint={t`How long the work should take: h:mm or minutes, e.g. 1:30.`}
    >
      <Input
        id={id}
        className="ui-mono"
        value={value}
        placeholder="1:30"
        autoComplete="off"
        invalid={error !== undefined}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        data-testid="estimate-input"
      />
      {typical !== null && value.trim() !== formatDuration(typical.minutes) ? (
        <TypicalHint typical={typical} onUse={onChange} disabled={disabled} />
      ) : null}
      {suggested !== null && value.trim() !== suggested ? (
        <span className="wo-estimate__suggest" data-testid="estimate-suggestion">
          <span>
            {runs === 1
              ? t`The last one took ${suggested}.`
              : t`Last ${runs} took ${suggested} on average.`}
          </span>
          <Button size="sm" disabled={disabled} onClick={() => onChange(suggested)}>
            {t`Use ${suggested}`}
          </Button>
        </span>
      ) : null}
    </Field>
  );
}
