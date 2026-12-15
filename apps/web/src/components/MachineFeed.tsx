// «What happened here» on the scan landing (contracts §167.3, §167.4): the machine's story — remarks
// and how they ended, stops (a LineKeeper device's too), quick fixes and finished repairs, the
// requests made about it, the checks and the washdowns — newest first, the last five, and «All history» to the History section of
// the machine's page. It reads the replica through `machineFeed` (offline too) and adds no role logic
// of its own: the caller says which kinds its role lists, and the replica holds what the matrix lets
// the person read. Remarks that are still new are left out: the landing lists those just above with
// their buttons (`MachineRemarks`). Each row is one tap target to its record (a stop: the Downtime
// block of the page), at least 56 px high as the other landing rows (contracts §137). A stop the
// machine's device saw something behind has a second line, «Machine saw: …» (contracts §181.3),
// read online from the server by technicians and up; `machineFeed` itself stays pure.

import "./machine-feed.css";
import type { MessageDescriptor } from "@lingui/core";
import { useLingui } from "@lingui/react/macro";
import { readsLikeTechnician, roleAt } from "@lkup/schema";
import { NavIcon, type NavIconName } from "@lkup/ui";
import { type ReactNode, useMemo } from "react";
import { Link } from "react-router";
import { historyAssetIds } from "../lib/asset-history.ts";
import type { AssetRow } from "../lib/asset-tree.ts";
import { useAssetData } from "../lib/assets.tsx";
import { formatDuration } from "../lib/downtime.ts";
import { useNow } from "../lib/downtime-hooks.ts";
import { useStopContexts } from "../lib/lk-device-asset.ts";
import {
  FEED_KINDS,
  type FeedKind,
  type FeedRow,
  machineFeed,
  type WorkOrderRef,
} from "../lib/machine-feed.ts";
import { isRequestStatus, useRequestStatusLabels } from "../lib/requests.tsx";
import { useActor, useStore } from "../sync/replica.ts";
import { formatWhen } from "./DowntimeBlock.tsx";
import { FloorOnlyTag } from "./FloorOnlyTag.tsx";
import { RemarkAnswerNote } from "./RemarkAnswer.tsx";

/** The block lists this many rows; the machine page's History is the long list. */
export const FEED_SHOWN = 5;
/** «Machine saw: …» keeps this much of the device's message (contracts §181.3). */
export const FEED_SAW_MAX = 120;

/** The device's message cut to `FEED_SAW_MAX` characters, with an ellipsis, never inside a surrogate pair. */
export function sawLine(message: string): string {
  const chars = [...message];
  return chars.length <= FEED_SAW_MAX ? message : `${chars.slice(0, FEED_SAW_MAX - 1).join("")}…`;
}

const ICONS: Record<FeedKind, NavIconName> = {
  remark: "people",
  stop: "report",
  fix: "tools",
  request: "requests",
  check: "procedures",
  washdown: "sync",
};

export function MachineFeed({
  asset,
  kinds = FEED_KINDS,
  showEmpty = false,
}: {
  asset: AssetRow;
  /** The kinds this role lists (contracts §167.4); a constant, it keys the memo. */
  kinds?: readonly FeedKind[];
  /** Draw the block, with a line saying so, when there is nothing to list (the operator's does not). */
  showEmpty?: boolean;
}) {
  const { t } = useLingui();
  const store = useStore();
  const data = useAssetData();
  const now = useNow();
  const ids = useMemo(
    () => historyAssetIds(asset.id, data.assets, asset.kind === "machine"),
    [asset.id, asset.kind, data.assets],
  );
  const rows = useMemo(
    () =>
      store
        ? machineFeed(
            { assetIds: ids, states: (entity) => [...store.scan(entity)], now },
            { kinds, openRemarks: false, limit: FEED_SHOWN },
          )
        : [],
    [store, ids, kinds, now],
  );
  // Contracts §181.3: what the machine saw behind the machine's own stops listed here.
  const actor = useActor();
  const saw = useStopContexts(
    asset.id,
    {
      stops: rows.flatMap((r) =>
        r.kind === "stop" && r.asset_id === asset.id ? [r.entity_id] : [],
      ),
    },
    actor !== null && readsLikeTechnician(roleAt(actor, asset.site_id)),
  );
  if (rows.length === 0 && !showEmpty) return null;
  return (
    <section
      className="home-sec scan-landing__sec"
      aria-labelledby="landing-feed-title"
      data-testid="landing-feed"
    >
      <div className="home-sec__head">
        <h3 id="landing-feed-title" className="home-sec__title">
          {t`What happened here`}
        </h3>
        <a href="#asset-history-title" className="home-sec__all" data-testid="landing-history">
          {t`All history`}
        </a>
      </div>
      {rows.length > 0 ? (
        <ul className="home-list">
          {rows.map((row) => (
            <FeedLine
              key={row.key}
              row={row}
              now={now}
              part={row.asset_id !== asset.id ? data.assetById.get(row.asset_id) : undefined}
              saw={
                row.kind === "stop" && row.asset_id === asset.id
                  ? saw[row.entity_id]?.message
                  : undefined
              }
            />
          ))}
        </ul>
      ) : (
        <p className="ui-muted home-sec__empty">{t`Nothing has happened on this asset yet.`}</p>
      )}
    </section>
  );
}

/** A work order's number as a link (when the replica holds it) in a row's muted line. */
function WorkOrderLink({ workOrder }: { workOrder: WorkOrderRef | null }) {
  if (!workOrder?.number) return null;
  return (
    <Link to={`/work-orders/${workOrder.id}`} data-testid="feed-work-order">
      {workOrder.number}
    </Link>
  );
}

/** One row: icon, the headline (the tap target), the time, and a muted line with the details. */
function FeedLine({
  row,
  now,
  part,
  saw,
}: {
  row: FeedRow;
  now: number;
  part: AssetRow | undefined;
  /** The device's message behind a stop (contracts §181.3). */
  saw: string | undefined;
}) {
  const { t, i18n } = useLingui();
  const statuses = useRequestStatusLabels();
  const text = (d: string | MessageDescriptor) => (typeof d === "string" ? d : i18n._(d));
  const join = (...parts: Array<string | null | undefined | false>) =>
    parts.filter(Boolean).join(" · ");
  const statusWord = (status: string) =>
    isRequestStatus(status) ? statuses[status] : statuses.new;
  let headline: string;
  let meta: ReactNode;
  switch (row.kind) {
    case "remark": {
      // Contracts §167.3: who wrote it, the Floor only tag, then how it ended (§166.6) or New.
      headline = row.title;
      meta = (
        <>
          <span>{join(t`Remark`, row.who ?? t`Someone`)}</span>
          {row.floorOnly ? <FloorOnlyTag /> : null}
          {row.answer ? (
            <RemarkAnswerNote answer={row.answer} testId="feed-remark-answer" />
          ) : row.status === "accepted" ? (
            <span data-testid="feed-remark-state">
              {t`Accepted as a work order`} <WorkOrderLink workOrder={row.workOrder} />
            </span>
          ) : (
            <span data-testid="feed-remark-state">{statusWord(row.status)}</span>
          )}
        </>
      );
      break;
    }
    case "stop": {
      // The Downtime block's own words: the reason (Not specified when nobody said), the duration
      // or «still down», From the device, and the note's first line (a device's alarm, §148).
      const duration = formatDuration(row.durationMs);
      headline = join(t`Machine stopped`, text(row.reason));
      meta = (
        <>
          <span className="ui-mono">
            {row.endedAt === null ? t`${duration}, still down` : duration}
          </span>
          {row.device ? <span data-testid="feed-stop-device">{t`From the device`}</span> : null}
          {row.title ? <span data-testid="feed-stop-note">{row.title}</span> : null}
        </>
      );
      break;
    }
    case "fix": {
      if (row.quick) {
        const minutes = row.minutes !== null ? formatDuration(row.minutes * 60_000) : null;
        headline = join(t`Quick fix`, minutes, row.who);
        meta = <span>{row.title}</span>;
      } else {
        headline = row.title;
        meta = <span>{join(t`Work order done`, row.who, row.detail)}</span>;
      }
      break;
    }
    case "check": {
      // Contracts §170.5: «Check · 1 No» (or «all Yes»), then who ran it and the procedure's title.
      const no = row.no;
      headline = join(t`Check`, no === 0 ? t`all Yes` : t`${no} No`);
      meta = <span>{join(row.who, row.title)}</span>;
      break;
    }
    case "washdown": {
      // Contracts §171.4: «Washdown done», then who recorded it; a run (§172.3) adds «1 No» / «all Yes».
      headline = t`Washdown done`;
      const no = row.no;
      meta = (
        <span>
          {join(row.who ?? t`Someone`, no === null ? null : no === 0 ? t`all Yes` : t`${no} No`)}
        </span>
      );
      break;
    }
    case "request": {
      headline = row.title;
      meta = (
        <>
          <span>{join(t`Problem reported`, row.who)}</span>
          <span data-testid="feed-request-state">
            {statusWord(row.status)}{" "}
            {row.status === "accepted" ? <WorkOrderLink workOrder={row.workOrder} /> : null}
          </span>
        </>
      );
      break;
    }
  }
  const partName = part ? (part.code ? `${part.code} · ${part.name}` : part.name) : null;
  const sawText = saw ? sawLine(saw) : null;
  const classes = "home-row__title home-row__name feed-row__title";
  return (
    <li
      className="home-row feed-row"
      data-testid="feed-row"
      data-kind={row.kind}
      data-id={row.entity_id}
    >
      <div className="home-row__body">
        <span className="home-row__line">
          <NavIcon name={ICONS[row.kind]} className="feed-row__icon" />
          {row.href.startsWith("#") ? (
            <a href={row.href} className={classes} data-testid="feed-row-link">
              {headline}
            </a>
          ) : (
            <Link to={row.href} className={classes} data-testid="feed-row-link">
              {headline}
            </Link>
          )}
          <span className="home-row__end ui-mono">{formatWhen(row.at, now, i18n.locale)}</span>
        </span>
        <span className="home-row__meta">
          {partName ? <span>{partName}</span> : null}
          {meta}
        </span>
        {sawText ? (
          <span className="home-row__meta" data-testid="feed-stop-saw">
            <span>{t`Machine saw: ${sawText}`}</span>
          </span>
        ) : null}
      </div>
    </li>
  );
}
