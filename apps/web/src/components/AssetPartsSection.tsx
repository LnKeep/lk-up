// The Bill of materials section of the asset page (contracts §35, §80.2): first the BOM lines —
// the parts this machine holds with their quantity and unit, the stock at the machine's site
// (org-wide parts included, §76.5), the unit cost, the line cost and a total — with CSV / PDF /
// Excel / Print of them (§80.4 through §70), then «Also fits»: the compatible parts without a
// quantity (§35). Managers edit a quantity inline (or clear it: the part stays compatible), put
// a compatible part on the BOM, **Add to BOM…** any part of the site (the part picker; a part that
// already fits gets the quantity on its row, never a second row), and **Add part…** a part that
// only fits. Quantities follow §72's rule: more than zero, whole for a count unit. The asset page
// only places this section.

import "../pages/parts.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { readsLikeTechnician, roleAt } from "@lkup/schema";
import { Button, Input } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { Link } from "react-router";
import type { AssetRow } from "../lib/asset-tree.ts";
import {
  type BomLine,
  bomAddWrite,
  bomLineCost,
  bomQtyWrite,
  type MachineBom,
  machineBom,
} from "../lib/bom.ts";
import { usePartsEnabled } from "../lib/modules.ts";
import {
  compatibilityWrite,
  formatCost,
  formatQty,
  formatUnitPrice,
  isOrgWide,
  mayWriteParts,
  OrgWideChip,
  type PartData,
  type PartRow,
  parseQuantity,
  searchParts,
  useCurrency,
  usePartData,
  useQuantityProblemText,
} from "../lib/parts.tsx";
import { StockCell } from "../pages/PartsPage.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor } from "../sync/replica.ts";
import { BomExport } from "./BomExport.tsx";
import { DrawingParts } from "./DrawingParts.tsx";

/** How many matches the search shows. */
const SHOWN = 8;

/** The machine's BOM lines and «also fits» parts: the pure part of the section, the asset page's row count. */
export function bomOf(data: PartData, asset: AssetRow): MachineBom {
  return machineBom(data, asset.id, asset.site_id);
}

export function AssetPartsSection({ asset }: { asset: AssetRow }) {
  // Contracts §45: nothing while the Parts module is off for the organization.
  const partsOn = usePartsEnabled();
  if (!partsOn) return null;
  return <AssetPartsBody asset={asset} />;
}

type Adding = null | "fits" | "bom";

function AssetPartsBody({ asset }: { asset: AssetRow }) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const data = usePartData();
  const currency = useCurrency();
  const titleId = useId();
  const searchId = useId();
  const [adding, setAdding] = useState<Adding>(null);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<PartRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const bom = useMemo(() => bomOf(data, asset), [data, asset]);
  // The live row of each part on this machine (BOM line or «fits»).
  const rowOf = useMemo(
    () => new Map(data.compat.filter((c) => c.asset_id === asset.id).map((c) => [c.part_id, c])),
    [data.compat, asset.id],
  );
  const candidates = useMemo(() => {
    if (adding === null) return [];
    // contracts §76.2: the machine's site's parts and the org-wide ones; Add part… offers what
    // does not fit yet, Add to BOM… what is not on the BOM yet (a fitting part gets a quantity)
    const open = (p: PartRow) =>
      adding === "fits" ? !rowOf.has(p.id) : (rowOf.get(p.id)?.qty ?? null) === null;
    return searchParts(
      data.parts.filter((p) => (p.site_id === asset.site_id || p.site_id === null) && open(p)),
      query,
    ).slice(0, SHOWN);
  }, [adding, data.parts, asset.site_id, rowOf, query]);

  // Operators have no inventory (the matrix): the section is not for them — by the role at the
  // asset's site (contracts §68.2); a viewer reads it, the buttons ask the matrix.
  if (!actor || !readsLikeTechnician(roleAt(actor, asset.site_id))) return null;

  const manager = mayWriteParts(actor, asset.site_id);
  // contracts §76.5: an org-wide part's stock here is the machine's site's
  // contracts §94.1: and its minimum and maximum there
  const atSite = {
    stockOf: (id: string) => data.stockAt(id, asset.site_id),
    at: (p: PartRow) => data.partAtSite(p, asset.site_id),
  };

  async function run(write: Parameters<typeof sync.write>[0]): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await sync.write(write);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function close(): void {
    setAdding(null);
    setChosen(null);
    setQuery("");
  }

  const empty = bom.lines.length === 0 && bom.alsoFits.length === 0;

  return (
    <section
      id="asset-parts"
      className="wo__section"
      aria-labelledby={titleId}
      data-testid="asset-parts"
    >
      <h2 id={titleId} className="wo__section-title">
        <Trans>Bill of materials</Trans>
      </h2>
      {empty ? (
        <p className="ui-muted wo__desc">
          <Trans>No spare parts listed for this machine yet.</Trans>
        </p>
      ) : null}
      {bom.lines.length > 0 ? (
        <>
          <ul className="fits bom" data-testid="asset-bom">
            {bom.lines.map((line) => (
              <BomLineItem
                key={line.compat.id}
                line={line}
                data={atSite}
                currency={currency}
                manager={manager}
                busy={busy}
                onQty={(qty) => run(bomQtyWrite(line.compat.id, qty))}
              />
            ))}
          </ul>
          <p className="bom__total" data-testid="asset-bom-total">
            <span>
              <Trans>Total</Trans>
            </span>
            <span
              className="ui-mono"
              data-incomplete={bom.total.incomplete ? "true" : "false"}
              title={
                bom.total.incomplete ? t`A part without a unit cost is not counted.` : undefined
              }
            >
              {formatCost(bom.total.cost, i18n.locale, currency)}
              {bom.total.incomplete ? "+" : ""}
            </span>
          </p>
          <BomExport asset={asset} lines={bom.lines} total={bom.total} currency={currency} />
        </>
      ) : !empty && manager ? (
        <p className="ui-muted wo__desc">
          <Trans>
            No bill of materials yet: give a part below a quantity, or Add to BOM… what this machine
            holds.
          </Trans>
        </p>
      ) : null}
      {bom.alsoFits.length > 0 ? (
        <>
          <h3 className="ui-field__label bom__also">
            {bom.lines.length > 0 ? t`Also fits` : t`Fits this machine`}
          </h3>
          <ul className="fits" data-testid="asset-parts-list">
            {bom.alsoFits.map(({ compat, part }) => (
              <FitItem
                key={compat.id}
                part={part}
                data={atSite}
                manager={manager}
                busy={busy}
                onQty={(qty) => run(bomQtyWrite(compat.id, qty))}
              />
            ))}
          </ul>
        </>
      ) : null}
      {/* Contracts §189.3: the part numbers on the machine's drawing, from its LineKeeper device. */}
      <DrawingParts asset={asset} data={data} manager={manager} />
      {manager ? (
        adding ? (
          <div className="fits__add" data-testid="asset-parts-add" data-mode={adding}>
            {chosen ? (
              <QtyEditor
                part={chosen}
                initial="1"
                busy={busy}
                saveLabel={t`Add to BOM`}
                onSave={async (qty) => {
                  const ok = await run(
                    bomAddWrite(rowOf.get(chosen.id), asset.site_id, chosen.id, asset.id, qty),
                  );
                  if (ok) {
                    setChosen(null);
                    setQuery("");
                  }
                }}
                onCancel={() => setChosen(null)}
              />
            ) : (
              <>
                <label className="ui-field__label" htmlFor={searchId}>
                  {t`Find a part`}
                </label>
                <Input
                  id={searchId}
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t`Code, name, part number or bin`}
                  disabled={busy}
                  autoFocus
                />
                {candidates.length === 0 ? (
                  <p className="ui-muted part__note">
                    <Trans>No other part of this site matches.</Trans>
                  </p>
                ) : (
                  <ul className="fits">
                    {candidates.map((p) => (
                      <li key={p.id} className="fits__item" data-testid="bom-pick" data-part={p.id}>
                        <span className="fits__link">
                          <span className="ui-mono fits__code">{p.code ?? "—"}</span>
                          <span className="fits__name">{p.name}</span>
                          {isOrgWide(p) ? <OrgWideChip /> : null}
                        </span>
                        {adding === "fits" ? (
                          <Button
                            size="sm"
                            disabled={busy}
                            onClick={() => {
                              void run(compatibilityWrite(asset.site_id, p.id, asset.id)).then(
                                (ok) => ok && setQuery(""),
                              );
                            }}
                          >
                            <Trans context="verb: add this part">Add</Trans>
                          </Button>
                        ) : (
                          <Button size="sm" disabled={busy} onClick={() => setChosen(p)}>
                            <Trans context="verb: pick this part">Choose</Trans>
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                <div className="fits__add-actions">
                  <Button size="sm" disabled={busy} onClick={close}>
                    <Trans>Done</Trans>
                  </Button>
                </div>
              </>
            )}
          </div>
        ) : (
          <div className="docs-section__actions">
            <Button size="sm" onClick={() => setAdding("bom")} data-testid="asset-bom-add">
              <Trans>Add to BOM…</Trans>
            </Button>
            <Button size="sm" onClick={() => setAdding("fits")}>
              <Trans>Add part…</Trans>
            </Button>
          </div>
        )
      ) : null}
      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/** A BOM line: the part, the quantity, the stock here, the costs; a manager edits the quantity. */
function BomLineItem({
  line,
  data,
  currency,
  manager,
  busy,
  onQty,
}: {
  line: BomLine;
  data: { stockOf(id: string): number; at?: (part: PartRow) => PartRow };
  currency: string | null;
  manager: boolean;
  busy: boolean;
  onQty: (qty: number | null) => Promise<boolean>;
}) {
  const { t, i18n } = useLingui();
  const [editing, setEditing] = useState(false);
  const { part } = line;
  const cost = bomLineCost(line);
  return (
    <li className="fits__item bom__line" data-testid="asset-bom-line" data-part={part.id}>
      <Link to={`/parts/${part.id}`} className="fits__link">
        <span className="ui-mono fits__code">{part.code ?? t`Numbering…`}</span>
        <span className="fits__name">{part.name}</span>
        {part.bin ? <span className="ui-mono fits__code">{part.bin}</span> : null}
        {isOrgWide(part) ? <OrgWideChip /> : null}
      </Link>
      <span className="bom__qty ui-mono" data-testid="asset-bom-qty">
        {formatQty(line.qty, part.unit, i18n.locale)}
      </span>
      <StockCell part={part} data={data} locale={i18n.locale} />
      <span className="used__cost ui-mono">
        {part.unit_cost === null || cost === null ? (
          <span className="ui-muted" title={t`This part has no unit cost.`}>
            —
          </span>
        ) : (
          <>
            <span className="used__unit-cost ui-muted">
              {formatUnitPrice(part.unit_cost, i18n.locale, currency)}
            </span>
            <span data-testid="asset-bom-line-cost">{formatCost(cost, i18n.locale, currency)}</span>
          </>
        )}
      </span>
      {manager ? (
        editing ? (
          <QtyEditor
            part={part}
            initial={String(line.qty)}
            busy={busy}
            saveLabel={t`Save`}
            onSave={async (qty) => {
              if (await onQty(qty)) setEditing(false);
            }}
            onCancel={() => setEditing(false)}
            onRemove={async () => {
              if (await onQty(null)) setEditing(false);
            }}
          />
        ) : (
          <span className="used__actions">
            <Button
              size="sm"
              onClick={() => setEditing(true)}
              aria-label={t`Change the quantity of ${part.name}`}
              data-testid="asset-bom-edit"
            >
              <Trans>Quantity…</Trans>
            </Button>
          </span>
        )
      ) : null}
    </li>
  );
}

/** A part that only fits: a manager may put it on the BOM with a quantity. */
function FitItem({
  part,
  data,
  manager,
  busy,
  onQty,
}: {
  part: PartRow;
  data: { stockOf(id: string): number; at?: (part: PartRow) => PartRow };
  manager: boolean;
  busy: boolean;
  onQty: (qty: number) => Promise<boolean>;
}) {
  const { t, i18n } = useLingui();
  const [editing, setEditing] = useState(false);
  return (
    <li className="fits__item" data-part={part.id}>
      <Link to={`/parts/${part.id}`} className="fits__link">
        <span className="ui-mono fits__code">{part.code ?? t`Numbering…`}</span>
        <span className="fits__name">{part.name}</span>
        {part.bin ? <span className="ui-mono fits__code">{part.bin}</span> : null}
        {isOrgWide(part) ? <OrgWideChip /> : null}
      </Link>
      <StockCell part={part} data={data} locale={i18n.locale} />
      {manager ? (
        editing ? (
          <QtyEditor
            part={part}
            initial="1"
            busy={busy}
            saveLabel={t`Add to BOM`}
            onSave={async (qty) => {
              if (await onQty(qty)) setEditing(false);
            }}
            onCancel={() => setEditing(false)}
          />
        ) : (
          <span className="used__actions">
            <Button
              size="sm"
              onClick={() => setEditing(true)}
              aria-label={t`Add ${part.name} to the BOM`}
            >
              <Trans>To BOM…</Trans>
            </Button>
          </span>
        )
      ) : null}
    </li>
  );
}

/** The quantity of a BOM line, inline: §72's rule (more than zero, whole for a count unit). */
function QtyEditor({
  part,
  initial,
  busy,
  saveLabel,
  onSave,
  onCancel,
  onRemove,
}: {
  part: PartRow;
  initial: string;
  busy: boolean;
  saveLabel: string;
  onSave: (qty: number) => Promise<void>;
  onCancel: () => void;
  /** Off the BOM: the part stays compatible. */
  onRemove?: () => Promise<void>;
}) {
  const { t } = useLingui();
  const problemText = useQuantityProblemText();
  const id = useId();
  const [text, setText] = useState(initial);
  const [problem, setProblem] = useState<string | null>(null);

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const parsed = parseQuantity(text, part.unit);
    if (!("qty" in parsed)) {
      setProblem(problemText(parsed.problem, part.unit));
      return;
    }
    void onSave(parsed.qty);
  }

  return (
    <form
      className="bom__edit"
      onSubmit={submit}
      noValidate
      aria-label={t`Quantity of ${part.name}`}
      data-testid="bom-qty-form"
    >
      <div className={problem ? "ui-field ui-field--error" : "ui-field"}>
        <label className="ui-field__label" htmlFor={id}>
          {t`Quantity (${part.unit})`}
        </label>
        <Input
          id={id}
          value={text}
          inputMode="decimal"
          className="ui-mono"
          autoFocus
          disabled={busy}
          invalid={problem !== null}
          data-testid="bom-qty"
          onChange={(e) => {
            setText(e.target.value);
            setProblem(null);
          }}
        />
        {problem ? (
          <div className="ui-field__error" role="alert">
            {problem}
          </div>
        ) : null}
      </div>
      <div className="fits__add-actions">
        <Button
          type="submit"
          size="sm"
          variant="primary"
          disabled={busy}
          data-testid="bom-qty-save"
        >
          {saveLabel}
        </Button>
        <Button size="sm" disabled={busy} onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
        {onRemove ? (
          <Button size="sm" disabled={busy} onClick={() => void onRemove()}>
            <Trans>Remove from BOM</Trans>
          </Button>
        ) : null}
      </div>
    </form>
  );
}
