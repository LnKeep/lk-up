// «On the drawing» in the machine's Bill of materials (contracts §189.3): the part numbers the
// machine's LineKeeper On device read from the drawing, one row each with what it is for, a trust
// word and one state — already in this machine's parts, in the catalog, or not in the catalog — and
// for a manager the button that turns it into the person's own records: **Add to this machine** (a
// compatibility row), **Add as a new part** (a part without stock and its row), **Add all**, **Hide**
// and **Show again**. The list is the server's, read online only (`useAssetDevice`); offline, on an
// older server, on a refusal, for an operator and when the machine has no drawing nothing is drawn.
// Nothing here is written by the device, and nothing goes back to it. A number on the drawing is not
// stock: a part made here has none.

import "./drawing-parts.css";
import { plural } from "@lingui/core/macro";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { useMemo, useState } from "react";
import type { AssetRow } from "../lib/asset-tree.ts";
import {
  type AddContext,
  addAllPlan,
  addAllWrites,
  addNewPartWrites,
  addToMachineWrite,
  type DrawingPartState,
  forWords,
  headDocumentWords,
  partKey,
  setNumberHidden,
  sheetsWords,
  splitHidden,
  stateOfNumber,
} from "../lib/drawing-parts.ts";
import {
  type DrawingPart,
  type DrawingPartsSnapshot,
  useAssetDevice,
} from "../lib/lk-device-asset.ts";
import type { PartData } from "../lib/parts.tsx";
import { formatAge } from "../lib/requests.tsx";
import { useSync } from "../sync/context.tsx";

/** The block, or nothing: the machine's page only places it (the parent has judged the role). */
export function DrawingParts({
  asset,
  data,
  manager,
}: {
  asset: AssetRow;
  data: PartData;
  manager: boolean;
}) {
  const answer = useAssetDevice(asset.id);
  const snapshot = answer?.drawing_parts;
  if (!answer?.device || !snapshot || snapshot.documents.length === 0) return null;
  return (
    <DrawingBlock
      asset={asset}
      data={data}
      manager={manager}
      deviceName={answer.device.name}
      snapshot={snapshot}
    />
  );
}

function DrawingBlock({
  asset,
  data,
  manager,
  deviceName,
  snapshot,
}: {
  asset: AssetRow;
  data: PartData;
  manager: boolean;
  deviceName: string;
  snapshot: DrawingPartsSnapshot;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  // The machine's hidden numbers after this person's own taps; before one, the snapshot's.
  const [hiddenNow, setHiddenNow] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);

  const { documents } = snapshot;
  const hidden = hiddenNow ?? snapshot.hidden;
  const { shown, hidden: folded } = useMemo(
    () => splitHidden(snapshot, hidden),
    [snapshot, hidden],
  );
  const stateOf = (item: DrawingPart): DrawingPartState =>
    stateOfNumber(item, data.parts, data.compat, asset.id, asset.site_id);
  const plan = addAllPlan(shown, stateOf);
  const toAdd = plan.links.length + plan.created.length;

  const from = documents.map(headDocumentWords).join(" · ");
  const taken = formatAge(snapshot.at, Date.now(), i18n.locale);

  function context(): AddContext | null {
    if (!sync.node) return null;
    const node = sync.node;
    return {
      siteId: asset.site_id,
      assetId: asset.id,
      documents,
      deviceName,
      now: Date.now(),
      newId: () => node.node.newId(),
    };
  }

  async function run(inputs: () => import("@lkup/sync").LocalWrite[]): Promise<boolean> {
    const ctx = context();
    if (busy || !ctx) return false;
    setBusy(true);
    setError(null);
    try {
      await sync.writeMany(inputs());
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function hide(catalog: string, value: boolean): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setHiddenNow(await setNumberHidden(asset.id, catalog, value));
    } catch {
      setError(value ? t`Could not hide this number.` : t`Could not show this number again.`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="drawing-parts" data-testid="drawing-parts">
      <h3 className="ui-field__label bom__also">
        <Trans>On the drawing</Trans>
      </h3>
      <p className="ui-muted drawing-parts__from" data-testid="drawing-parts-from">
        <Trans>
          From the drawing {from}, read by LineKeeper device {deviceName} · {taken}
        </Trans>
      </p>
      {snapshot.parts.length === 0 ? (
        <p className="ui-muted" data-testid="drawing-parts-empty">
          <Trans>No part numbers on this drawing.</Trans>
        </p>
      ) : null}
      {manager && toAdd > 0 ? (
        confirmAll ? (
          <div className="drawing-parts__all" data-testid="drawing-parts-all-sheet">
            <p>
              {t`${plural(plan.links.length, {
                one: "# link to a part you have",
                other: "# links to parts you have",
              })}, ${plural(plan.created.length, {
                one: "# new part",
                other: "# new parts",
              })}. No stock is added.`}
            </p>
            <div className="drawing-parts__actions">
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                data-testid="drawing-parts-all-go"
                onClick={() => {
                  const ctx = context();
                  if (!ctx) return;
                  void run(() => addAllWrites(plan, ctx)).then((ok) => ok && setConfirmAll(false));
                }}
              >
                <Trans>Add all</Trans>
              </Button>
              <Button size="sm" disabled={busy} onClick={() => setConfirmAll(false)}>
                <Trans>Cancel</Trans>
              </Button>
            </div>
          </div>
        ) : (
          <div className="drawing-parts__actions">
            <Button
              size="sm"
              disabled={busy}
              data-testid="drawing-parts-all"
              onClick={() => setConfirmAll(true)}
            >
              {t`Add all (${toAdd})`}
            </Button>
          </div>
        )
      ) : null}
      {shown.length > 0 ? (
        <ul className="drawing-parts__list" data-testid="drawing-parts-list">
          {shown.map((item) => (
            <PartItem
              key={partKey(item.catalog)}
              item={item}
              documents={documents}
              state={stateOf(item)}
              manager={manager}
              busy={busy}
              onLink={(part) => {
                const ctx = context();
                if (ctx) void run(() => [addToMachineWrite(item, part, ctx)]);
              }}
              onNew={() => {
                const ctx = context();
                if (ctx) void run(() => addNewPartWrites(item, ctx));
              }}
              onHide={() => void hide(item.catalog, true)}
            />
          ))}
        </ul>
      ) : null}
      {folded.length > 0 ? (
        <details className="drawing-parts__hidden" data-testid="drawing-parts-hidden">
          <summary>{t`Hidden: ${folded.length}`}</summary>
          <ul className="drawing-parts__list">
            {folded.map((item) => (
              <li
                key={partKey(item.catalog)}
                className="drawing-parts__item"
                data-testid="drawing-part-hidden"
                data-catalog={item.catalog}
              >
                <div className="drawing-parts__head">
                  <span className="ui-mono drawing-parts__number">{item.catalog}</span>
                  {item.words ? <span>{item.words}</span> : null}
                </div>
                {manager ? (
                  <div className="drawing-parts__actions">
                    <Button
                      size="sm"
                      disabled={busy}
                      data-testid="drawing-part-show"
                      aria-label={t`Show again: ${item.catalog}`}
                      onClick={() => void hide(item.catalog, false)}
                    >
                      <Trans>Show again</Trans>
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {snapshot.more > 0 ? (
        <p className="ui-muted drawing-parts__foot" data-testid="drawing-parts-more">
          <Plural
            value={snapshot.more}
            one="+# more part on the device"
            other="+# more parts on the device"
          />
        </p>
      ) : null}
      {snapshot.without_number > 0 ? (
        <p className="ui-muted drawing-parts__foot" data-testid="drawing-parts-nonumber">
          <Plural
            value={snapshot.without_number}
            one="# part on the drawing has no number and is not listed"
            other="# parts on the drawing have no number and are not listed"
          />
        </p>
      ) : null}
      <p className="ui-muted drawing-parts__foot" data-testid="drawing-parts-note">
        <Trans>
          A number on the drawing is what the drawing says: it is not stock, and nobody has checked
          that this part is fitted.
        </Trans>
      </p>
      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function PartItem({
  item,
  documents,
  state,
  manager,
  busy,
  onLink,
  onNew,
  onHide,
}: {
  item: DrawingPart;
  documents: DrawingPartsSnapshot["documents"];
  state: DrawingPartState;
  manager: boolean;
  busy: boolean;
  onLink: (part: import("../lib/parts.tsx").PartRow) => void;
  onNew: () => void;
  onHide: () => void;
}) {
  const { t } = useLingui();
  const forText = forWords(item);
  const more = item.more_for;
  const sheets = sheetsWords(item, documents);
  const where = [forText === "" ? "" : t`For ${forText}`, sheets].filter((p) => p !== "");
  const whereText = where.join(" · ");
  const partName = state.kind === "new" ? "" : (state.part.code ?? state.part.name);
  const others = state.kind === "new" ? 0 : state.others;
  return (
    <li
      className="drawing-parts__item"
      data-testid="drawing-part"
      data-catalog={item.catalog}
      data-state={state.kind}
    >
      <div className="drawing-parts__head">
        <span className="ui-mono drawing-parts__number" data-testid="drawing-part-number">
          {item.catalog}
        </span>
        {item.maker ? <span>{item.maker}</span> : null}
        {item.words ? <span>{item.words}</span> : null}
      </div>
      {whereText !== "" || more > 0 ? (
        <p className="drawing-parts__where" data-testid="drawing-part-where">
          {whereText}
          {more > 0 ? ` +${more}` : ""}
        </p>
      ) : null}
      <p className="drawing-parts__trust" data-testid="drawing-part-trust">
        {item.checked ? t`Checked` : t`Not checked`}
        {item.uncertain ? (
          <>
            {" · "}
            <span data-trust="doubt" className="drawing-parts__trust">
              <Trans>Read with doubt</Trans>
            </span>
          </>
        ) : null}
      </p>
      <p className="drawing-parts__state" data-testid="drawing-part-state">
        {state.kind === "linked" ? t`In this machine's parts: ${partName}` : null}
        {state.kind === "catalog" ? t`In your catalog: ${partName}` : null}
        {state.kind === "new" ? t`Not in your catalog` : null}
        {others > 0 ? <span className="ui-muted"> {t`+${others} with this number`}</span> : null}
      </p>
      {manager ? (
        <div className="drawing-parts__actions">
          {state.kind === "catalog" ? (
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              data-testid="drawing-part-link"
              aria-label={t`Add to this machine: ${item.catalog}`}
              onClick={() => onLink(state.part)}
            >
              <Trans>Add to this machine</Trans>
            </Button>
          ) : null}
          {state.kind === "new" ? (
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              data-testid="drawing-part-new"
              aria-label={t`Add as a new part: ${item.catalog}`}
              onClick={onNew}
            >
              <Trans>Add as a new part</Trans>
            </Button>
          ) : null}
          <Button
            size="sm"
            disabled={busy}
            data-testid="drawing-part-hide"
            aria-label={t`Hide: ${item.catalog}`}
            onClick={onHide}
          >
            <Trans>Hide</Trans>
          </Button>
        </div>
      ) : null}
    </li>
  );
}
