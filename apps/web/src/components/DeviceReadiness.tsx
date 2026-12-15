// «Recovery readiness» and the «Control cabinet» of the machine's page (contracts §181.1): what the
// machine's LineKeeper On device says it has saved for a recovery, row by row with a lamp, and the
// modules the kept program expects, with a read-only «In stock?» lookup against the parts of the
// replica. The snapshot is the server's, read online only (`useAssetDevice`) by those who read like
// a technician at the machine's site; offline, on an older server, on a refusal and when the
// machine has no device the block is not drawn. Nothing here writes, and nothing is asked of the
// device: the page shows what it pushed last.

import "../pages/parts.css";
import "./device-readiness.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { readsLikeTechnician, roleAt } from "@lkup/schema";
import { Lamp, type LampState } from "@lkup/ui";
import { type ReactNode, useId } from "react";
import { Link } from "react-router";
import type { AssetRow } from "../lib/asset-tree.ts";
import {
  type AssetDevice,
  type Cabinet,
  type CabinetModule,
  type CabinetRole,
  partForCatalog,
  type ReadinessRow,
  type ReadinessStatus,
  useAssetDevice,
} from "../lib/lk-device-asset.ts";
import { usePartsEnabled } from "../lib/modules.ts";
import { type PartData, usePartData } from "../lib/parts.tsx";
import { formatAge } from "../lib/requests.tsx";
import { StockCell } from "../pages/PartsPage.tsx";
import { useActor } from "../sync/replica.ts";

/** A snapshot older than this adds «The device last reported …». */
export const READINESS_OLD_MS = 24 * 60 * 60 * 1000;

/** The lamp of a status: saved green, out of date amber, missing red, unknown a grey hollow one. */
export function readinessLamp(status: ReadinessStatus): { state: LampState; lit: boolean } {
  switch (status) {
    case "saved":
      return { state: "run", lit: true };
    case "stale":
      return { state: "warn", lit: true };
    case "missing":
      return { state: "stop", lit: true };
    default:
      return { state: "run", lit: false };
  }
}

/** The block, or nothing: for a technician and up at the machine's site, when the machine has a device. */
export function DeviceReadiness({ asset }: { asset: AssetRow }) {
  const actor = useActor();
  const may = actor !== null && readsLikeTechnician(roleAt(actor, asset.site_id));
  const answer = useAssetDevice(asset.id, may);
  if (!may || !answer?.device) return null;
  return <ReadinessBlock answer={answer} device={answer.device} asset={asset} />;
}

function ReadinessBlock({
  answer,
  device,
  asset,
}: {
  answer: AssetDevice;
  device: NonNullable<AssetDevice["device"]>;
  asset: AssetRow;
}) {
  const { i18n } = useLingui();
  const titleId = useId();
  const snapshot = answer.readiness;
  const now = Date.now();
  const name = device.name;
  // The last word of the device: its last call of any kind, else the snapshot's own time.
  const lastHeard = device.last_seen_at ?? snapshot?.at ?? null;
  const old = snapshot !== null && now - snapshot.at > READINESS_OLD_MS;
  const taken = snapshot ? formatAge(snapshot.at, now, i18n.locale) : "";
  const reported = lastHeard === null ? "" : formatAge(lastHeard, now, i18n.locale);
  return (
    <section
      className="wo__section readiness"
      aria-labelledby={titleId}
      data-testid="device-readiness"
    >
      <h2 id={titleId} className="wo__section-title">
        <Trans>Recovery readiness</Trans>
      </h2>
      {snapshot ? (
        <>
          <p className="ui-muted readiness__from" data-testid="readiness-from">
            <Trans>
              From LineKeeper device {name} · {taken}
            </Trans>
          </p>
          {old && lastHeard !== null ? (
            <p className="readiness__old" data-testid="readiness-old">
              <Trans>The device last reported {reported}.</Trans>
            </p>
          ) : null}
          <ul className="readiness__rows" data-testid="readiness-rows">
            {snapshot.rows.map((row) => (
              <ReadinessLine key={row.key} row={row} now={now} />
            ))}
          </ul>
          {snapshot.cabinet ? <CabinetBlock cabinet={snapshot.cabinet} asset={asset} /> : null}
        </>
      ) : (
        <p className="ui-muted readiness__from" data-testid="readiness-empty">
          <Trans>LineKeeper device {name} has not reported its recovery readiness yet.</Trans>
        </p>
      )}
    </section>
  );
}

/** LK Up's words for the six rows the device knows today; any other key shows the device's label. */
function useRowLabels(): Record<string, string> {
  const { t } = useLingui();
  return {
    program: t`PLC program`,
    hmi: t`HMI project`,
    drive: t`Drive parameters`,
    identity: t`Controller identity`,
    backup: t`Device configuration backup`,
    recording: t`Recordings`,
  };
}

function useStatusWords(): Record<ReadinessStatus, string> {
  const { t } = useLingui();
  return {
    saved: t`Saved`,
    stale: t`Out of date`,
    missing: t`Missing`,
    unknown: t`Unknown`,
  };
}

function ReadinessLine({ row, now }: { row: ReadinessRow; now: number }) {
  const { t, i18n } = useLingui();
  const labels = useRowLabels();
  const words = useStatusWords();
  const lamp = readinessLamp(row.status);
  return (
    <li
      className="readiness__row"
      data-testid="readiness-row"
      data-key={row.key}
      data-status={row.status}
    >
      <span
        className="readiness__status"
        data-testid="readiness-status"
        title={row.status === "unknown" ? t`The device does not know` : undefined}
      >
        <Lamp state={lamp.state} lit={lamp.lit} />
        <span>{words[row.status]}</span>
      </span>
      <span className="readiness__label">
        {Object.hasOwn(labels, row.key) ? labels[row.key] : row.label}
      </span>
      <span className="ui-muted readiness__at" data-testid="readiness-at">
        {row.at === undefined ? t`No date` : formatAge(row.at, now, i18n.locale)}
      </span>
      {row.detail !== "" ? (
        <span className="ui-muted readiness__detail" data-testid="readiness-detail">
          {row.detail}
        </span>
      ) : null}
    </li>
  );
}

// ----- the control cabinet ---------------------------------------------------------------------

function CabinetBlock({ cabinet, asset }: { cabinet: Cabinet; asset: AssetRow }) {
  const partsOn = usePartsEnabled();
  return (
    <details className="cabinet" data-testid="cabinet">
      <summary className="cabinet__title">
        <Trans>Control cabinet</Trans>
      </summary>
      <CabinetSummary cabinet={cabinet} />
      {cabinet.modules.length === 0 ? (
        <p className="ui-muted cabinet__none" data-testid="cabinet-none">
          <Trans>No modules listed.</Trans>
        </p>
      ) : partsOn ? (
        <StockedTable cabinet={cabinet} siteId={asset.site_id} />
      ) : (
        <CabinetTable cabinet={cabinet} lookup={null} />
      )}
      {cabinet.more > 0 ? (
        <p className="ui-muted cabinet__more" data-testid="cabinet-more">
          <Plural
            value={cabinet.more}
            one="+# more module on the device"
            other="+# more modules on the device"
          />
        </p>
      ) : null}
      <p className="ui-muted cabinet__note" data-testid="cabinet-note">
        <Trans>
          Rev is what the program expects, read from the program file, not from the modules.
        </Trans>
      </p>
    </details>
  );
}

/** «Controller 1769-L33ER rev 33.011 · 13 I/O · 1 communication module», a part for each count that is not 0. */
function CabinetSummary({ cabinet }: { cabinet: Cabinet }) {
  const { counts } = cabinet;
  const controller = cabinet.modules.find((m) => m.role === "controller");
  const parts: ReactNode[] = [];
  if (counts.controller > 1) {
    parts.push(
      <Plural
        key="controller"
        value={counts.controller}
        one="# controller"
        other="# controllers"
      />,
    );
  } else if (controller) {
    const catalog = controller.catalog === "" ? controller.name : controller.catalog;
    const revision = controller.revision;
    parts.push(
      <span key="controller">
        {revision ? (
          <Trans>
            Controller {catalog} rev {revision}
          </Trans>
        ) : (
          <Trans>Controller {catalog}</Trans>
        )}
      </span>,
    );
  }
  if (counts.io > 0) parts.push(<Plural key="io" value={counts.io} one="# I/O" other="# I/O" />);
  if (counts.drive > 0) {
    parts.push(<Plural key="drive" value={counts.drive} one="# drive" other="# drives" />);
  }
  if (counts.comm > 0) {
    parts.push(
      <Plural
        key="comm"
        value={counts.comm}
        one="# communication module"
        other="# communication modules"
      />,
    );
  }
  if (counts.other > 0) {
    parts.push(
      <Plural key="other" value={counts.other} one="# other module" other="# other modules" />,
    );
  }
  if (parts.length === 0) return null;
  return (
    <p className="cabinet__summary" data-testid="cabinet-summary">
      {parts.map((part, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed-order list of at most five parts
        <span key={i}>
          {i > 0 ? " · " : null}
          {part}
        </span>
      ))}
    </p>
  );
}

function useRoleWords(): Record<CabinetRole, string> {
  const { t } = useLingui();
  return {
    controller: t`Controller`,
    io: t`I/O`,
    drive: t`Drive`,
    comm: t`Communication`,
    other: t`Other`,
  };
}

/** The table with the «In stock?» column: reads the parts and their stock from the replica. */
function StockedTable({ cabinet, siteId }: { cabinet: Cabinet; siteId: string }) {
  const data = usePartData();
  return (
    <CabinetTable
      cabinet={cabinet}
      lookup={(module) => <CatalogStock module={module} data={data} siteId={siteId} />}
    />
  );
}

function CabinetTable({
  cabinet,
  lookup,
}: {
  cabinet: Cabinet;
  lookup: ((module: CabinetModule) => ReactNode) | null;
}) {
  const { t } = useLingui();
  const roles = useRoleWords();
  return (
    <div className="ui-table-scroll cabinet__scroll">
      <table className="ui-table cabinet__table" data-testid="cabinet-table">
        <caption className="ui-visually-hidden">{t`Control cabinet`}</caption>
        <thead>
          <tr>
            <th scope="col">{t`Name`}</th>
            <th scope="col">{t`Catalog`}</th>
            <th scope="col">{t`Rev`}</th>
            <th scope="col">{t`Slot`}</th>
            <th scope="col">{t`Role`}</th>
            {lookup ? <th scope="col">{t`In stock?`}</th> : null}
          </tr>
        </thead>
        <tbody>
          {cabinet.modules.map((module, i) => (
            // The device's order is the list's; two modules may share every field.
            // biome-ignore lint/suspicious/noArrayIndexKey: the list is a snapshot, never reordered
            <tr key={i} data-testid="cabinet-row" data-role={module.role}>
              <td>{module.name}</td>
              <td className="ui-mono">{module.catalog === "" ? "—" : module.catalog}</td>
              <td className="ui-mono">{module.revision ?? "—"}</td>
              <td>{module.slot ?? "—"}</td>
              <td>{roles[module.role]}</td>
              {lookup ? (
                <td className="cabinet__stock" data-testid="cabinet-stock">
                  {lookup(module)}
                </td>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * «In stock?» for one module: the part whose manufacturer part number is its catalog number (§139.1's
 * rule, then without the series letter) as its code, a link, with the stock at the machine's site and
 * «+N» when more parts match; else a plain «No part with this number».
 */
function CatalogStock({
  module,
  data,
  siteId,
}: {
  module: CabinetModule;
  data: PartData;
  siteId: string;
}) {
  const { t, i18n } = useLingui();
  if (module.catalog.trim() === "") {
    return (
      <span className="ui-muted" data-testid="cabinet-no-catalog">
        <Trans>No catalog number</Trans>
      </span>
    );
  }
  const found = partForCatalog(data.parts, module.catalog, siteId);
  if (!found) {
    return (
      <span className="ui-muted" data-testid="cabinet-no-part">
        <Trans>No part with this number</Trans>
      </span>
    );
  }
  const { part, more } = found;
  return (
    <span className="cabinet__part" data-testid="cabinet-part" data-part={part.id}>
      <Link to={`/parts/${part.id}`} className="ui-mono cabinet__part-link">
        {part.code ?? t`Numbering…`}
      </Link>
      <StockCell
        part={part}
        data={{
          stockOf: (id) => data.stockAt(id, siteId),
          at: (p) => data.partAtSite(p, siteId),
        }}
        locale={i18n.locale}
      />
      {more > 0 ? (
        <span className="ui-muted cabinet__part-more" data-testid="cabinet-part-more">
          +{more}
        </span>
      ) : null}
    </span>
  );
}
