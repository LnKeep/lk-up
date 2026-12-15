// «Machine map» of the machine's page (contracts §181.2): the mechanisms the machine's LineKeeper On
// device knows by name, one chip each with a lamp and a word — Finding (red), Slower than before
// (amber), Nothing flagged (neutral, never green: it is not «healthy»). A tap on a chip opens
// **Records that mention <name>**: the records of the machine that say that name. LK Up has no
// binding from a mechanism to an asset, so the match is by text, and the sheet says so. The map is
// the server's, read online only (`useAssetDevice`) by those who read like a technician at the
// machine's site; offline, on an older server, on a refusal, for an operator and when the machine
// has no device (or the device has sent no map) the block is not drawn. Nothing here writes, and
// nothing is asked of the device: the page shows what it pushed last.

import "./machine-map.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { readsLikeTechnician, roleAt } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Lamp, type LampState } from "@lkup/ui";
import { type ReactNode, useId, useMemo, useState } from "react";
import { Link } from "react-router";
import type { AssetRow } from "../lib/asset-tree.ts";
import { machineBom } from "../lib/bom.ts";
import { useDocumentIndex } from "../lib/documents.tsx";
import {
  type AssetDevice,
  type DeviceMap,
  type MapGroup,
  type MapState,
  useAssetDevice,
} from "../lib/lk-device-asset.ts";
import {
  type Capped,
  type MapMentions,
  type MentionedPart,
  mapMentions,
} from "../lib/machine-map.ts";
import { useModuleEnabled, usePartsEnabled } from "../lib/modules.ts";
import { usePartData } from "../lib/parts.tsx";
import { formatAge, RequestStatusBadge, requestStatusOf } from "../lib/requests.tsx";
import { statusOf, WoStatusBadge } from "../lib/work-orders.tsx";
import { fieldString, useActor, useLive, useReplica } from "../sync/replica.ts";

/** The lamp of a state: finding red, slower than before amber, nothing flagged a neutral hollow one. */
export function mapLamp(state: MapState): { state: LampState; lit: boolean } {
  switch (state) {
    case "finding":
      return { state: "stop", lit: true };
    case "drift":
      return { state: "warn", lit: true };
    default:
      return { state: "run", lit: false };
  }
}

/** The block, or nothing: for a technician and up at the machine's site, when the device sent a map. */
export function MachineMap({ asset }: { asset: AssetRow }) {
  const actor = useActor();
  const may = actor !== null && readsLikeTechnician(roleAt(actor, asset.site_id));
  const answer = useAssetDevice(asset.id, may);
  if (!may || !answer?.device || !answer.map) return null;
  return <MapBlock device={answer.device} map={answer.map} asset={asset} />;
}

function useStateWords(): Record<MapState, string> {
  const { t } = useLingui();
  return {
    finding: t`Finding`,
    drift: t`Slower than before`,
    ok: t`Nothing flagged`,
  };
}

function MapBlock({
  device,
  map,
  asset,
}: {
  device: NonNullable<AssetDevice["device"]>;
  map: DeviceMap;
  asset: AssetRow;
}) {
  const { i18n } = useLingui();
  const words = useStateWords();
  const titleId = useId();
  const sheetId = useId();
  // The mechanism whose sheet is open, by name (the device's id for it); a tap on it again closes.
  const [openName, setOpenName] = useState<string | null>(null);
  const name = device.name;
  const more = map.more;
  const taken = formatAge(map.at, Date.now(), i18n.locale);
  const selected = map.groups.find((g) => g.group === openName) ?? null;
  return (
    <section
      className="wo__section machine-map"
      aria-labelledby={titleId}
      data-testid="machine-map"
    >
      <h2 id={titleId} className="wo__section-title">
        <Trans>Machine map</Trans>
      </h2>
      <p className="ui-muted machine-map__from" data-testid="map-from">
        <Trans>
          From LineKeeper device {name} · {taken}
        </Trans>
      </p>
      {map.groups.length === 0 ? (
        <p className="ui-muted" data-testid="map-empty">
          <Trans>The device has no named mechanisms yet.</Trans>
        </p>
      ) : (
        <ul className="machine-map__chips" data-testid="map-chips">
          {map.groups.map((g) => {
            const lamp = mapLamp(g.state);
            const open = selected?.group === g.group;
            return (
              <li key={g.group}>
                <button
                  type="button"
                  className="machine-map__chip"
                  data-testid="map-chip"
                  data-group={g.group}
                  data-state={g.state}
                  aria-expanded={open}
                  aria-controls={open ? sheetId : undefined}
                  onClick={() => setOpenName(open ? null : g.group)}
                >
                  <Lamp state={lamp.state} lit={lamp.lit} />
                  <span className="machine-map__name">{g.group}</span>
                  <span className="machine-map__word" data-testid="map-chip-word">
                    {words[g.state]}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {map.more > 0 ? (
        <p className="ui-muted machine-map__more" data-testid="map-more">
          <Trans>+{more} more on the device</Trans>
        </p>
      ) : null}
      {map.groups.some((g) => g.state === "ok") ? (
        <p className="ui-muted machine-map__note" data-testid="map-note">
          <Trans>
            Nothing flagged is not the same as healthy: the device only has no finding or slowdown
            for that mechanism.
          </Trans>
        </p>
      ) : null}
      {selected ? (
        <MapSheet id={sheetId} group={selected} asset={asset} onClose={() => setOpenName(null)} />
      ) : null}
    </section>
  );
}

// ----- the sheet: the records that mention a mechanism -------------------------------------------

/** The sheet of one mechanism. It reads the replica, so it works as the rest of the page offline. */
function MapSheet({
  id,
  group,
  asset,
  onClose,
}: {
  id: string;
  group: MapGroup;
  asset: AssetRow;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const titleId = useId();
  const name = group.group;
  const code = group.finding_code;
  const assets = useReplica("asset");
  const workOrders = useLive("work_order");
  const requests = useLive("request");
  const documents = useDocumentIndex();
  const partData = usePartData();
  const partsOn = usePartsEnabled();
  const documentsOn = useModuleEnabled("documents");

  const parts = useMemo((): MentionedPart[] => {
    if (!partsOn) return [];
    const bom = machineBom(partData, asset.id, asset.site_id);
    return [...bom.lines.map((l) => l.part), ...bom.alsoFits.map((f) => f.part)].map((p) => ({
      id: p.id,
      code: p.code,
      name: p.name,
    }));
  }, [partsOn, partData, asset.id, asset.site_id]);

  const found = useMemo(
    (): MapMentions =>
      mapMentions(name, {
        assetId: asset.id,
        assets: assets.filter((a): a is EditableState => a.cls === "editable"),
        workOrders,
        requests,
        documents,
        parts,
      }),
    [name, asset.id, assets, workOrders, requests, documents, parts],
  );

  return (
    <section
      id={id}
      className="machine-map__sheet"
      aria-labelledby={titleId}
      data-testid="map-sheet"
      data-group={name}
    >
      <h3 id={titleId} className="wo__sheet-title">
        <Trans>Records that mention {name}</Trans>
      </h3>
      {code ? (
        <p className="machine-map__code" data-testid="map-sheet-code">
          <Trans>
            Finding code: <span className="ui-mono">{code}</span>
          </Trans>
        </p>
      ) : null}
      <p className="ui-muted machine-map__match" data-testid="map-sheet-match">
        <Trans>
          Matched by name: records that mention “{name}”. Records that call it something else are
          not listed.
        </Trans>
      </p>
      {found.none ? (
        <div data-testid="map-sheet-none">
          <p className="ui-muted">
            <Trans>No record mentions “{name}”.</Trans>
          </p>
          {documentsOn && partsOn ? (
            <p className="machine-map__look" data-testid="map-sheet-look">
              <Trans>
                Look through the machine's <a href="#asset-documents">Documents</a> and{" "}
                <a href="#asset-parts">Parts</a>.
              </Trans>
            </p>
          ) : documentsOn ? (
            <p className="machine-map__look" data-testid="map-sheet-look">
              <Trans>
                Look through the machine's <a href="#asset-documents">Documents</a>.
              </Trans>
            </p>
          ) : partsOn ? (
            <p className="machine-map__look" data-testid="map-sheet-look">
              <Trans>
                Look through the machine's <a href="#asset-parts">Parts</a>.
              </Trans>
            </p>
          ) : null}
        </div>
      ) : (
        <>
          <MentionList
            testId="map-list-assets"
            title={t`Sub-assets and positions`}
            list={found.assets}
            row={(a) => (
              <Link to={`/assets/${a.entity_id}`} className="machine-map__link">
                {fieldString(a, "name") ?? ""}
                {fieldString(a, "code") ? (
                  <span className="ui-mono ui-muted"> {fieldString(a, "code")}</span>
                ) : null}
              </Link>
            )}
            keyOf={(a) => a.entity_id}
          />
          <MentionList
            testId="map-list-work-orders"
            title={t`Open work orders`}
            list={found.workOrders}
            row={(wo) => (
              <>
                <Link to={`/work-orders/${wo.entity_id}`} className="machine-map__link">
                  {fieldString(wo, "number") ? (
                    <span className="ui-mono">{fieldString(wo, "number")} </span>
                  ) : null}
                  {fieldString(wo, "title") ?? ""}
                </Link>
                <WoStatusBadge status={statusOf(wo)} />
              </>
            )}
            keyOf={(wo) => wo.entity_id}
          />
          <MentionList
            testId="map-list-requests"
            title={t`Open requests`}
            list={found.requests}
            row={(r) => (
              <>
                <Link to={`/requests/${r.entity_id}`} className="machine-map__link">
                  {fieldString(r, "number") ? (
                    <span className="ui-mono">{fieldString(r, "number")} </span>
                  ) : null}
                  {fieldString(r, "title") ?? ""}
                </Link>
                <RequestStatusBadge status={requestStatusOf(r)} />
              </>
            )}
            keyOf={(r) => r.entity_id}
          />
          <MentionList
            testId="map-list-documents"
            title={t`Documents`}
            list={found.documents}
            row={(d) => (
              <Link to={`/documents/${d.document.id}`} className="machine-map__link">
                {d.document.title}
              </Link>
            )}
            keyOf={(d) => d.document.id}
          />
          <MentionList
            testId="map-list-parts"
            title={t`Parts`}
            list={found.parts}
            row={(p) => (
              <Link to={`/parts/${p.id}`} className="machine-map__link">
                {p.code ? <span className="ui-mono">{p.code} </span> : null}
                {p.name}
              </Link>
            )}
            keyOf={(p) => p.id}
          />
        </>
      )}
      <div className="machine-map__close">
        <Button size="sm" onClick={onClose} data-testid="map-sheet-close">
          {t`Close`}
        </Button>
      </div>
    </section>
  );
}

/** One list of the sheet: a heading, its rows, and «N more» when it was cut; nothing when empty. */
function MentionList<T>({
  testId,
  title,
  list,
  row,
  keyOf,
}: {
  testId: string;
  title: string;
  list: Capped<T>;
  row: (item: T) => ReactNode;
  keyOf: (item: T) => string;
}) {
  if (list.shown.length === 0) return null;
  return (
    <div className="machine-map__list" data-testid={testId}>
      <h4 className="machine-map__list-title">{title}</h4>
      <ul>
        {list.shown.map((item) => (
          <li key={keyOf(item)} className="machine-map__item" data-testid="map-item">
            {row(item)}
          </li>
        ))}
      </ul>
      {list.more > 0 ? (
        <p className="ui-muted machine-map__list-more" data-testid="map-list-more">
          <Plural value={list.more} one="# more" other="# more" />
        </p>
      ) : null}
    </div>
  );
}
