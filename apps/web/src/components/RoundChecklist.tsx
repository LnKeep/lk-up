// A round on the work order page (contracts §62; decisions 1–2 of part XI): a work order with
// several assets. "Assets" lists them in order — the main asset first — each with its progress
// ("2 of 3 items"), Open (the checklist below then answers that asset) and, for a listed asset,
// Skip with a reason ("No access") or Unskip; the line above says how many assets are answered.
// What counts per asset is the authority's own reading (`roundSlots`, `countingAnswers` of
// `@lkup/sync` for one asset), so the Done sheet's list of what is missing is the server's
// `checklist_incomplete`: every asset not skipped needs its visible required items. A skip is one
// `work_order_asset` update (an operator on the work order may do only that, the matrix); the list
// of a finished work order no longer changes. The page only places this; a work order without
// extra assets never shows it.

import "./rounds.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { ChecklistItem } from "@lkup/schema";
import type { AnswerSlot, EditableState } from "@lkup/sync";
import { Button, Input } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { Link } from "react-router";
import { checklistAnswers, checklistOf, missingRequired, unansweredItems } from "../lib/pm.ts";
import { roundSlotsOf } from "../lib/rounds.ts";
import { assetLabel, statusOf } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useLive, useReplica } from "../sync/replica.ts";
import { itemNumbers } from "./WoChecklist.tsx";

/** One asset of a round as the page shows it. */
export interface RoundAssetView {
  /** The answers' key: null for the main asset. */
  key: string | null;
  assetId: string | null;
  /** The `work_order_asset` row; null for the main asset. */
  rowId: string | null;
  skippedReason: string | null;
  label: string;
  /** Visible answerable items, and how many of them have an answer. */
  total: number;
  answered: number;
  /** Visible required items still without an answer, with their numbers for this asset. */
  missing: Array<{ n: number; item: ChecklistItem }>;
}

export interface RoundState {
  /** More than the main asset: the page shows the round. */
  isRound: boolean;
  assets: RoundAssetView[];
  /** The asset the checklist answers now. */
  selected: RoundAssetView | undefined;
  select(key: string | null): void;
  /** What `useChecklist` reads for the selected asset (undefined: not a round). */
  slot: AnswerSlot | undefined;
  /** Assets not skipped, and how many of them have every visible item answered. */
  counted: number;
  done: number;
  skipped: number;
  /** Visible items without an answer over every asset not skipped. */
  unanswered: number;
  /** "Filler 2: 1. Nozzle clean" per required item missing on an asset not skipped. */
  missingRequired: string[];
}

/** The round of a work order: its assets, their progress and the one being answered. */
export function useRound(wo: EditableState): RoundState {
  const { t } = useLingui();
  const rows = useReplica("work_order_asset");
  const answers = useReplica("checklist_result");
  const assets = useLive("asset");
  const [chosen, setChosen] = useState<string | null>(null);
  const workOrderId = wo.entity_id;
  const main = fieldString(wo, "asset_id");
  const snapshot = wo.fields.checklist_snapshot;
  const views = useMemo(() => {
    const slots = roundSlotsOf(rows, workOrderId, main);
    if (slots.length < 2) return [];
    const byId = new Map(assets.map((a) => [a.entity_id, a]));
    const entries = checklistOf(snapshot)?.items ?? [];
    const items = entries.filter((i) => i.kind !== "section");
    return slots.map((slot): RoundAssetView => {
      const record = slot.asset_id ? byId.get(slot.asset_id) : undefined;
      const counting = checklistAnswers(answers, workOrderId, entries, {
        key: slot.key,
        main,
      });
      const numbers = itemNumbers(items, counting.visible);
      const total = items.filter((i) => counting.visible.has(i.id)).length;
      const unanswered = unansweredItems(entries, counting.answers).length;
      return {
        key: slot.key,
        assetId: slot.asset_id,
        rowId: slot.row_id,
        skippedReason: slot.skipped_reason,
        label: record ? assetLabel(record) : (slot.asset_id ?? t`No asset`),
        total,
        answered: total - unanswered,
        missing: missingRequired(entries, counting.answers).map((item) => ({
          n: numbers.get(item.id) ?? 0,
          item,
        })),
      };
    });
  }, [rows, answers, assets, workOrderId, main, snapshot, t]);
  const selected = views.find((v) => v.key === chosen) ?? views[0];
  const counted = views.filter((v) => v.skippedReason === null);
  return {
    isRound: views.length > 1,
    assets: views,
    selected,
    select: setChosen,
    slot: selected ? { key: selected.key, main } : undefined,
    counted: counted.length,
    done: counted.filter((v) => v.answered === v.total).length,
    skipped: views.length - counted.length,
    unanswered: counted.reduce((sum, v) => sum + (v.total - v.answered), 0),
    missingRequired: counted.flatMap((v) =>
      v.missing.map(({ n, item }) => `${v.label}: ${n}. ${item.label}`),
    ),
  };
}

/** The "Assets" section of a round: progress, the list, Open, Skip / Unskip. */
export function RoundAssets({
  wo,
  round,
  mayAnswer,
  scanned,
}: {
  wo: EditableState;
  round: RoundState;
  /** Whoever may update the work order answers, skips and unskips (the matrix). */
  mayAnswer: boolean;
  /** Contracts §89: whether a listed asset was scanned; null when no scan is asked for. */
  scanned?: (assetId: string) => boolean | null;
}) {
  const [error, setError] = useState<string | null>(null);
  if (!round.isRound) return null;
  const status = statusOf(wo);
  const finished = status === "done" || status === "closed";
  return (
    <section className="wo__section" aria-labelledby="wo-round-title" data-testid="wo-round">
      <h2 id="wo-round-title" className="wo__section-title">
        <Trans>Assets</Trans>
      </h2>
      <p className="ui-muted wo-round__progress" data-testid="wo-round-progress">
        <Trans>
          {round.done} of {round.counted} answered
        </Trans>
        {round.skipped > 0 ? (
          <>
            {" · "}
            <Plural value={round.skipped} one="# skipped" other="# skipped" />
          </>
        ) : null}
      </p>
      <ol className="wo-round">
        {round.assets.map((asset, i) => (
          <RoundAssetRow
            key={asset.key ?? "main"}
            n={i + 1}
            asset={asset}
            selected={round.selected?.key === asset.key}
            onOpen={() => round.select(asset.key)}
            mayChange={mayAnswer && !finished}
            onError={setError}
            scanned={
              asset.key !== null && asset.assetId ? (scanned?.(asset.assetId) ?? null) : null
            }
          />
        ))}
      </ol>
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </section>
  );
}

function RoundAssetRow({
  n,
  asset,
  selected,
  onOpen,
  mayChange,
  onError,
  scanned,
}: {
  n: number;
  asset: RoundAssetView;
  selected: boolean;
  onOpen: () => void;
  mayChange: boolean;
  onError: (message: string | null) => void;
  /** Contracts §89: scanned or not (a listed asset of a work order asking for scans), else null. */
  scanned: boolean | null;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const reasonId = useId();
  const [skipping, setSkipping] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const skipped = asset.skippedReason !== null;
  const complete = !skipped && asset.answered === asset.total;

  async function setSkip(skipped_reason: string | null): Promise<void> {
    if (!asset.rowId) return;
    setBusy(true);
    onError(null);
    try {
      await sync.write({
        entity: "work_order_asset",
        entity_id: asset.rowId,
        kind: "update",
        payload: { skipped_reason },
      });
      setSkipping(false);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function submitSkip(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const text = reason.trim() || t`No access`;
    void setSkip(text.slice(0, 200));
  }

  return (
    <li
      className="wo-round__asset"
      data-testid="wo-round-asset"
      data-asset={asset.assetId ?? ""}
      data-state={skipped ? "skipped" : complete ? "answered" : "open"}
      aria-current={selected || undefined}
    >
      <span className="wo-round__label">
        <span className="ui-mono ui-muted wo-round__n">{n}</span>{" "}
        {asset.assetId ? <Link to={`/assets/${asset.assetId}`}>{asset.label}</Link> : asset.label}
        {asset.key === null ? (
          <span className="ui-muted wo-round__main"> · {t`main asset`}</span>
        ) : null}
      </span>
      <span className="ui-muted wo-round__state" data-testid="wo-round-state">
        {skipped ? (
          <Trans>Skipped: {asset.skippedReason}</Trans>
        ) : (
          <Trans>
            {asset.answered} of {asset.total} items
          </Trans>
        )}
      </span>
      {scanned !== null && !skipped ? (
        <span className="wo-round__scan" data-scanned={scanned} data-testid="wo-round-scan">
          {scanned ? <Trans>Scanned</Trans> : <Trans>Not scanned</Trans>}
        </span>
      ) : null}
      <span className="wo-round__actions">
        {skipped ? null : (
          <Button
            size="sm"
            variant={selected ? "primary" : "secondary"}
            aria-pressed={selected}
            onClick={onOpen}
            data-testid="wo-round-open"
          >
            {selected ? <Trans>Answering</Trans> : <Trans>Open</Trans>}
          </Button>
        )}
        {mayChange && asset.rowId && skipped ? (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => void setSkip(null)}
            data-testid="wo-round-unskip"
          >
            <Trans>Unskip</Trans>
          </Button>
        ) : null}
        {mayChange && asset.rowId && !skipped && !skipping ? (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => setSkipping(true)}
            data-testid="wo-round-skip"
          >
            <Trans>Skip…</Trans>
          </Button>
        ) : null}
      </span>
      {skipping ? (
        <form className="wo-round__skip" onSubmit={submitSkip} data-testid="wo-round-skip-form">
          <label className="ui-field__label" htmlFor={reasonId}>
            {t`Why is it skipped?`}
          </label>
          <Input
            id={reasonId}
            value={reason}
            placeholder={t`No access`}
            maxLength={200}
            disabled={busy}
            onChange={(e) => setReason(e.target.value)}
            data-testid="wo-round-skip-reason"
          />
          <Button type="submit" size="sm" variant="primary" disabled={busy}>
            <Trans>Skip</Trans>
          </Button>
          <Button size="sm" disabled={busy} onClick={() => setSkipping(false)}>
            <Trans>Cancel</Trans>
          </Button>
        </form>
      ) : null}
    </li>
  );
}
