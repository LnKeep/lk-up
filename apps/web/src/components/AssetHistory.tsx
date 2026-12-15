// The History section of the asset page (plan 3.3 item 9, 4.2, 4.4; contracts §29): everything
// that happened on the asset — work orders, requests, downtime, comments and files, and whatever
// source joins `historySources` — newest first, from the replica (offline too). Filter chips
// All · Work · Requests · Remarks · Downtime · Notes & files (a remark, the mechanic's «Seen» and
// «Fixed» and a quick fix are lines of it, contracts §167.2); the latest 20, then Show more in pages of 50;
// for a machine with parts, a switch Include its parts (on by default).

import type { MessageDescriptor } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { useId, useMemo, useState } from "react";
import { Link } from "react-router";
import {
  buildAssetHistory,
  countHistory,
  filterHistory,
  HISTORY_FILTERS,
  HISTORY_FIRST_PAGE,
  HISTORY_PAGE,
  type HistoryFilter,
  type HistoryItem,
  historyAssetIds,
} from "../lib/asset-history.ts";
import type { AssetRow } from "../lib/asset-tree.ts";
import { formatDateTime } from "../pages/settings/shared.tsx";
import { useStore } from "../sync/replica.ts";
import { MentionText } from "./MentionText.tsx";

export function AssetHistory({
  asset,
  assets,
}: {
  asset: AssetRow;
  /** Live assets, for the parts of a machine. */
  assets: readonly AssetRow[];
}) {
  const { t } = useLingui();
  const store = useStore();
  const partsId = useId();
  const [filter, setFilter] = useState<HistoryFilter>("all");
  const [includeParts, setIncludeParts] = useState(true);
  const [shown, setShown] = useState(HISTORY_FIRST_PAGE);

  const hasParts = asset.kind === "machine" && assets.some((a) => a.parent_id === asset.id);
  const ids = useMemo(
    () => historyAssetIds(asset.id, assets, hasParts && includeParts),
    [asset.id, assets, hasParts, includeParts],
  );
  const items = useMemo(
    () =>
      store
        ? buildAssetHistory({
            assetIds: ids,
            states: (entity) => [...store.scan(entity)],
            now: Date.now(),
          })
        : [],
    [store, ids],
  );
  const counts = countHistory(items);
  const visible = filterHistory(items, filter);
  const byId = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);

  const chipLabel: Record<HistoryFilter, string> = {
    all: t`All`,
    work: t`Work`,
    requests: t`Requests`,
    remarks: t`Remarks`,
    downtime: t`Downtime`,
    notes: t`Notes & files`,
  };

  return (
    <section
      className="wo__section asset-history"
      aria-labelledby="asset-history-title"
      data-testid="asset-history"
    >
      <h2 id="asset-history-title" className="wo__section-title">
        <Trans>History</Trans>
      </h2>
      <div className="asset-history__bar">
        <fieldset className="asset-history__chips" data-testid="history-filters">
          <legend className="ui-visually-hidden">{t`Show`}</legend>
          {HISTORY_FILTERS.map((f) => (
            <button
              key={f}
              type="button"
              className="asset-history__chip"
              aria-pressed={filter === f}
              data-filter={f}
              onClick={() => {
                setFilter(f);
                setShown(HISTORY_FIRST_PAGE);
              }}
            >
              {chipLabel[f]}
              <span className="asset-history__count ui-mono">{counts[f]}</span>
            </button>
          ))}
        </fieldset>
        {hasParts ? (
          <label className="settings__check asset-history__parts" htmlFor={partsId}>
            <input
              id={partsId}
              type="checkbox"
              checked={includeParts}
              onChange={(e) => {
                setIncludeParts(e.target.checked);
                setShown(HISTORY_FIRST_PAGE);
              }}
            />
            <Trans>Include its parts</Trans>
          </label>
        ) : null}
      </div>
      {visible.length === 0 ? (
        <p className="ui-muted wo__desc">
          {filter === "all" ? (
            <Trans>Nothing has happened on this asset yet.</Trans>
          ) : (
            <Trans>Nothing of this kind yet.</Trans>
          )}
        </p>
      ) : (
        <ol className="wo__history asset-history__list" data-testid="history-items">
          {visible.slice(0, shown).map((item) => (
            <HistoryLine
              key={`${item.entity}/${item.entity_id}/${item.kind}`}
              item={item}
              part={item.asset_id !== asset.id ? byId.get(item.asset_id) : undefined}
            />
          ))}
        </ol>
      )}
      {visible.length > shown ? (
        <Button size="sm" onClick={() => setShown((n) => n + HISTORY_PAGE)}>
          <Trans>Show more</Trans>
        </Button>
      ) : null}
    </section>
  );
}

function HistoryLine({ item, part }: { item: HistoryItem; part: AssetRow | undefined }) {
  // `i18n._` renders a descriptor in the current language; the hook re-renders on a switch.
  const { i18n } = useLingui();
  const text = (d: string | MessageDescriptor) => (typeof d === "string" ? d : i18n._(d));
  const partLabel = part ? (part.code ? `${part.code} · ${part.name}` : part.name) : null;
  return (
    <li className="wo__event asset-history__item" data-kind={item.kind} data-group={item.group}>
      <span className="wo__event-change">
        {text(item.label)}
        {item.title ? (
          <>
            {" · "}
            {item.href ? (
              <Link to={item.href} className="asset-history__title">
                {item.title}
              </Link>
            ) : item.kind === "comment" ? (
              <MentionText className="asset-history__title" body={item.title} />
            ) : (
              <span className="asset-history__title">{item.title}</span>
            )}
          </>
        ) : item.href ? (
          <>
            {" · "}
            <Link to={item.href} className="asset-history__title">
              <Trans>Open</Trans>
            </Link>
          </>
        ) : null}
      </span>
      {item.detail ? <span className="asset-history__detail">{text(item.detail)}</span> : null}
      <span className="wo__event-meta ui-muted">
        {partLabel ? `${partLabel} · ` : ""}
        {formatDateTime(item.at, i18n.locale)}
      </span>
    </li>
  );
}
