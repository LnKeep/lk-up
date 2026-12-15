// The component of a position and the positions of a machine (plan 4.3 item 5, 4.4; contracts
// §37). On an asset of `kind: position`: **Installed now** — the instance (serial, name, since) or
// "Nothing installed" — and, for technicians and up, **Replace…** / **Install…** / **Remove…**: a
// sheet that picks a spare of the site or creates a component in place, names an optional work
// order (prefilled from `?work_order=` when the page was reached from one) and a note, and writes
// one batch in the contract's order through the sync queue, offline too. Below, the position's
// installation history. On a machine or a sub-assembly, **Positions**: each position below it with
// what is installed, one line each.

import "../pages/components.css";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  COMPONENT_NOTE_MAX,
  COMPONENT_SERIAL_MAX,
  readsLikeTechnician,
  roleAt,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input, Select, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { type AssetRow, compareAssets, descendantsOf } from "../lib/asset-tree.ts";
import {
  type ComponentRow,
  componentLabel,
  type InstallationHistoryItem,
  installedIn,
  mayWriteComponents,
  positionHistory,
  replacePlan,
  serialTaken,
  sparesOf,
} from "../lib/components.ts";
import {
  useComponentLabels,
  useComponents,
  useInstallations,
  useNewId,
  useWriteAll,
} from "../lib/components.tsx";
import { isOpenWork, statusOf, usePersonNames } from "../lib/work-orders.tsx";
import { formatDateTime } from "../pages/settings/shared.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";

type SheetMode = "replace" | "install" | "remove";

/** `WO-12 · Belt slipping`, or the title alone while the number is pending. */
function orderLabel(wo: EditableState, pending: string): string {
  const number = fieldString(wo, "number") ?? pending;
  const title = fieldString(wo, "title") ?? "";
  return title ? `${number} · ${title}` : number;
}

/** The position and its ancestors: the work orders a replacement may belong to. */
function chainOf(asset: AssetRow, assets: readonly AssetRow[]): Set<string> {
  const byId = new Map(assets.map((a) => [a.id, a]));
  const ids = new Set<string>([asset.id]);
  let cursor = asset.parent_id;
  while (cursor && !ids.has(cursor)) {
    ids.add(cursor);
    cursor = byId.get(cursor)?.parent_id ?? null;
  }
  return ids;
}

export function PositionSection({
  asset,
  assets,
}: {
  asset: AssetRow;
  /** Live assets, for the work orders of the machine above the position. */
  assets: readonly AssetRow[];
}) {
  const { i18n } = useLingui();
  const actor = useActor();
  const components = useComponents();
  const installations = useInstallations();
  const workOrders = useLive("work_order");
  const [params] = useSearchParams();
  const [sheet, setSheet] = useState<SheetMode | null>(null);

  const installed = useMemo(() => installedIn(components, asset.id), [components, asset.id]);
  const history = useMemo(
    () => positionHistory(installations, components, asset.id),
    [installations, components, asset.id],
  );
  const chain = useMemo(() => chainOf(asset, assets), [asset, assets]);
  const fromParam = params.get("work_order");
  const orders = useMemo(() => {
    const open = workOrders.filter(
      (w) => isOpenWork(statusOf(w)) && chain.has(fieldString(w, "asset_id") ?? ""),
    );
    if (fromParam && !open.some((w) => w.entity_id === fromParam)) {
      const named = workOrders.find((w) => w.entity_id === fromParam);
      if (named) open.unshift(named);
    }
    return open;
  }, [workOrders, chain, fromParam]);

  // Operators read no components (the matrix): the block would only ever say "Nothing installed".
  // Contracts §68.2: by the role at the position's site (a viewer reads, writes nothing).
  if (asset.kind !== "position" || actor === null) return null;
  if (!readsLikeTechnician(roleAt(actor, asset.site_id))) return null;
  const current = installed[0];
  const mayWrite = mayWriteComponents(actor, asset.site_id);
  return (
    <section
      className="wo__section cmp"
      aria-labelledby="position-component-title"
      data-testid="position-component"
      data-installed={current ? "true" : "false"}
    >
      <h2 id="position-component-title" className="wo__section-title">
        <Trans>Component</Trans>
      </h2>
      <h3 className="asset__subtitle">
        <Trans>Installed now</Trans>
      </h3>
      {current ? (
        <p className="cmp-now" data-testid="installed-now">
          <Link to={`/components/${current.id}`} className="cmp-now__serial ui-mono">
            {current.serial}
          </Link>
          <span className="cmp-now__name">{current.name}</span>
          {current.installed_at !== null ? (
            <span className="ui-muted">
              <Trans>since {formatDateTime(current.installed_at, i18n.locale)}</Trans>
            </span>
          ) : null}
          {installed.length > 1 ? (
            <span className="cmp-now__race" role="status">
              <Trans>Two installs are waiting for the server; one will need attention.</Trans>
            </span>
          ) : null}
        </p>
      ) : (
        <p className="cmp-now ui-muted" data-testid="installed-now">
          <Trans>Nothing installed</Trans>
        </p>
      )}

      {sheet ? (
        <ReplaceSheet
          mode={sheet}
          asset={asset}
          current={current ?? null}
          components={components}
          orders={orders}
          defaultOrder={fromParam ?? ""}
          onDone={() => setSheet(null)}
        />
      ) : mayWrite ? (
        <div className="cmp-buttons">
          {current ? (
            <>
              <Button
                variant="primary"
                onClick={() => setSheet("replace")}
                data-testid="cmp-replace"
              >
                <Trans>Replace…</Trans>
              </Button>
              <Button onClick={() => setSheet("remove")} data-testid="cmp-remove">
                <Trans>Remove…</Trans>
              </Button>
            </>
          ) : (
            <Button variant="primary" onClick={() => setSheet("install")} data-testid="cmp-install">
              <Trans>Install…</Trans>
            </Button>
          )}
        </div>
      ) : null}

      <h3 className="asset__subtitle">
        <Trans>Installations</Trans>
      </h3>
      {history.length === 0 ? (
        <p className="ui-muted wo__desc">
          <Trans>Nothing has been installed here yet.</Trans>
        </p>
      ) : (
        <ol className="cmp-list" data-testid="position-history">
          {history.map((item) => (
            <PositionHistoryLine key={item.record.id} item={item} />
          ))}
        </ol>
      )}
    </section>
  );
}

function PositionHistoryLine({ item }: { item: InstallationHistoryItem }) {
  const { t, i18n } = useLingui();
  const labels = useComponentLabels();
  const people = usePersonNames();
  const workOrders = useLive("work_order");
  const { record, component } = item;
  const wo = record.work_order_id
    ? workOrders.find((w) => w.entity_id === record.work_order_id)
    : undefined;
  return (
    <li className="cmp-list__item" data-action={record.action}>
      <span className="cmp-list__when">{formatDateTime(record.at, i18n.locale)}</span>
      <span className="cmp-list__action">{labels.action[record.action]}</span>
      <Link to={`/components/${record.instance_id}`} className="cmp-list__serial ui-mono">
        {component?.serial ?? t`Component`}
      </Link>
      {component ? <span className="cmp-list__name">{component.name}</span> : null}
      {record.work_order_id ? (
        <Link to={`/work-orders/${record.work_order_id}`} className="cmp-list__wo ui-mono">
          {(wo && fieldString(wo, "number")) ?? t`Work order`}
        </Link>
      ) : null}
      <span className="cmp-list__by ui-muted">{people.get(record.by) ?? ""}</span>
      {record.note ? <span className="cmp-list__note">{record.note}</span> : null}
    </li>
  );
}

/** The Replace / Install / Remove sheet. */
function ReplaceSheet({
  mode,
  asset,
  current,
  components,
  orders,
  defaultOrder,
  onDone,
}: {
  mode: SheetMode;
  asset: AssetRow;
  current: ComponentRow | null;
  components: readonly ComponentRow[];
  orders: readonly EditableState[];
  defaultOrder: string;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const writeAll = useWriteAll();
  const newId = useNewId();
  const parts = useLive("part");
  const ids = {
    source: useId(),
    serial: useId(),
    name: useId(),
    part: useId(),
    manufacturer: useId(),
    model: useId(),
    order: useId(),
    note: useId(),
  };
  const spares = useMemo(() => sparesOf(components, asset.site_id), [components, asset.site_id]);
  const [source, setSource] = useState<string>(spares[0]?.id ?? "new");
  const [serial, setSerial] = useState("");
  const [name, setName] = useState("");
  const [partId, setPartId] = useState("");
  const [manufacturer, setManufacturer] = useState("");
  const [model, setModel] = useState("");
  const [order, setOrder] = useState(defaultOrder);
  const [note, setNote] = useState("");
  const [errors, setErrors] = useState<{ serial?: string; name?: string }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const installing = mode !== "remove";
  const creating = installing && source === "new";
  const title =
    mode === "replace"
      ? t`Replace the component`
      : mode === "install"
        ? t`Install a component`
        : t`Remove the component`;

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const problems: { serial?: string; name?: string } = {};
    if (creating) {
      const trimmed = serial.trim();
      if (trimmed === "") problems.serial = t`Enter the serial number.`;
      else if (trimmed.length > COMPONENT_SERIAL_MAX)
        problems.serial = t`At most ${COMPONENT_SERIAL_MAX} characters.`;
      else {
        const taken = serialTaken(components, asset.site_id, trimmed);
        if (taken) {
          const other = taken.name;
          problems.serial = t`${other} already has this serial on this site.`;
        }
      }
      if (name.trim() === "") problems.name = t`Enter the name.`;
    }
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    setBusy(true);
    setError(null);
    try {
      const install = !installing
        ? null
        : creating
          ? {
              id: newId(),
              existing: false as const,
              spec: {
                serial,
                name,
                part_id: partId || null,
                manufacturer: manufacturer || null,
                model: model || null,
              },
            }
          : { id: source, existing: true as const };
      await writeAll(
        replacePlan({
          position: { id: asset.id, site_id: asset.site_id },
          remove: mode === "install" ? null : current,
          install,
          workOrderId: order || null,
          note: note.trim() || null,
          now: Date.now(),
        }),
      );
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="cmp-sheet"
      onSubmit={(e) => void onSubmit(e)}
      noValidate
      aria-label={title}
      data-testid="cmp-sheet"
    >
      <p className="wo__sheet-title">{title}</p>
      {current && mode !== "install" ? (
        <p className="cmp-sheet__current">
          <Trans>Installed now: {componentLabel(current)}</Trans>
        </p>
      ) : null}
      <div className="cmp-sheet__fields">
        {installing ? (
          <Field label={t`Which component`} htmlFor={ids.source}>
            <Select
              id={ids.source}
              value={source}
              disabled={busy}
              onChange={(e) => setSource(e.target.value)}
            >
              {spares.map((s) => (
                <option key={s.id} value={s.id}>
                  {componentLabel(s)}
                </option>
              ))}
              <option value="new">{t`New component…`}</option>
            </Select>
          </Field>
        ) : null}
        {creating ? (
          <>
            <Field label={t`Serial number`} htmlFor={ids.serial} error={errors.serial}>
              <Input
                id={ids.serial}
                value={serial}
                maxLength={COMPONENT_SERIAL_MAX}
                className="ui-mono"
                autoCorrect="off"
                spellCheck={false}
                invalid={Boolean(errors.serial)}
                disabled={busy}
                onChange={(e) => {
                  setSerial(e.target.value);
                  setErrors((prev) => ({ ...prev, serial: undefined }));
                }}
              />
            </Field>
            <Field label={t`Name`} htmlFor={ids.name} error={errors.name}>
              <Input
                id={ids.name}
                value={name}
                maxLength={200}
                placeholder={t`Motor 2.2 kW`}
                invalid={Boolean(errors.name)}
                disabled={busy}
                onChange={(e) => {
                  setName(e.target.value);
                  setErrors((prev) => ({ ...prev, name: undefined }));
                }}
              />
            </Field>
            {parts.length > 0 ? (
              <Field label={t`Part`} htmlFor={ids.part} optional={t`optional`}>
                <Select
                  id={ids.part}
                  value={partId}
                  disabled={busy}
                  onChange={(e) => setPartId(e.target.value)}
                >
                  <option value="">{t`No catalog part`}</option>
                  {parts.map((p) => (
                    <option key={p.entity_id} value={p.entity_id}>
                      {[fieldString(p, "code"), fieldString(p, "name")].filter(Boolean).join(" · ")}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            <Field label={t`Manufacturer`} htmlFor={ids.manufacturer} optional={t`optional`}>
              <Input
                id={ids.manufacturer}
                value={manufacturer}
                maxLength={200}
                disabled={busy}
                onChange={(e) => setManufacturer(e.target.value)}
              />
            </Field>
            <Field label={t`Model`} htmlFor={ids.model} optional={t`optional`}>
              <Input
                id={ids.model}
                value={model}
                maxLength={200}
                disabled={busy}
                onChange={(e) => setModel(e.target.value)}
              />
            </Field>
          </>
        ) : null}
        <Field label={t`Work order`} htmlFor={ids.order} optional={t`optional`}>
          <Select
            id={ids.order}
            value={order}
            disabled={busy}
            onChange={(e) => setOrder(e.target.value)}
          >
            <option value="">{t`No work order`}</option>
            {orders.map((w) => (
              <option key={w.entity_id} value={w.entity_id}>
                {orderLabel(w, t`Not numbered yet`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label={t`Note`}
          htmlFor={ids.note}
          optional={t`optional`}
          className="cmp-sheet__wide"
        >
          <Textarea
            id={ids.note}
            rows={2}
            value={note}
            maxLength={COMPONENT_NOTE_MAX}
            disabled={busy}
            placeholder={t`What was found, where the old one went`}
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
      </div>
      <div className="wo__buttons">
        <Button type="submit" variant="primary" disabled={busy}>
          {mode === "replace" ? (
            <Trans>Replace</Trans>
          ) : mode === "install" ? (
            <Trans>Install</Trans>
          ) : (
            <Trans>Remove</Trans>
          )}
        </Button>
        <Button disabled={busy} onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </form>
  );
}

/** The positions below a machine or a sub-assembly (a position has none): the list and the row's count. */
export function positionsBelow(asset: AssetRow, assets: readonly AssetRow[]): AssetRow[] {
  if (asset.kind === "position") return [];
  const below = descendantsOf(asset.id, assets);
  return assets.filter((a) => below.has(a.id) && a.kind === "position").sort(compareAssets);
}

/** The positions of a machine or a sub-assembly with what is installed, one line each. */
export function PositionsList({ asset, assets }: { asset: AssetRow; assets: readonly AssetRow[] }) {
  const actor = useActor();
  const components = useComponents();
  const [params] = useSearchParams();
  // Reached from a work order: the position pages keep it, so a Replace there is prefilled.
  const workOrder = params.get("work_order");
  const fromWorkOrder = workOrder ? `?work_order=${encodeURIComponent(workOrder)}` : "";
  const positions = useMemo(() => positionsBelow(asset, assets), [asset, assets]);
  if (positions.length === 0 || actor === null) return null;
  if (!readsLikeTechnician(roleAt(actor, asset.site_id))) return null;
  return (
    <section className="wo__section cmp" aria-labelledby="positions-title" data-testid="positions">
      <h2 id="positions-title" className="wo__section-title">
        <Trans>Positions</Trans>
      </h2>
      <ul className="cmp-list">
        {positions.map((p) => {
          const now = installedIn(components, p.id)[0];
          return (
            <li key={p.id} className="cmp-list__item" data-position={p.id}>
              <Link to={`/assets/${p.id}${fromWorkOrder}`} className="cmp-list__position">
                {p.code ? `${p.code} · ${p.name}` : p.name}
              </Link>
              {now ? (
                <>
                  <Link to={`/components/${now.id}`} className="cmp-list__serial ui-mono">
                    {now.serial}
                  </Link>
                  <span className="cmp-list__name">{now.name}</span>
                </>
              ) : (
                <span className="ui-muted">
                  <Trans>Nothing installed</Trans>
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
