// The Tool section of an asset that is a tool (plan 6.1 П3; contracts §106.5): where it is — in
// the crib (the asset's location) or out to someone since when, due back when, for which work
// order, Overdue in red —, «Out twice» with who has it when an offline race kept two checkouts
// (§106.4), the next PM due (calibration is a PM schedule on the tool, §106.6), the buttons Check
// out to me (one tap), Check out… (to whom, work order, due back, note) and Check in, the history,
// and for managers the loan period and Not a tool. A check-out of a tool that is out closes, in the
// same batch, the open checkouts the person may close (a hand-over). The asset page places it at
// the top, so a scan of the label lands on it (`?from=scan`). Everything works offline.

import "./tools.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { roleAt, TOOL_NOTE_MAX, type ToolCheckout, type ToolState } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input, Select, StatusBadge, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { Link } from "react-router";
import { type AssetRow, locationPath } from "../lib/asset-tree.ts";
import { useAssetData } from "../lib/assets.tsx";
import { useNow } from "../lib/downtime-hooks.ts";
import { useModuleEnabled } from "../lib/modules.ts";
import {
  checkinWrites,
  checkoutWrites,
  closableBy,
  mayCheckIn,
  mayCheckOut,
  nextPmDue,
  type ToolRow,
  useToolStates,
  useTools,
} from "../lib/tools.ts";
import { compareWorkOrders, isOpenWork, statusOf, usePersonNames } from "../lib/work-orders.tsx";
import { atLeast } from "../pages/settings/shared.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";
import { formatWhen } from "./DowntimeBlock.tsx";

/** `YYYY-MM-DDTHH:MM` of the device's clock, for a `datetime-local` input. */
export function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A `datetime-local` value as unix ms of the device's clock; null when empty or invalid. */
export function fromLocalInput(value: string): number | null {
  if (value.trim() === "") return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** The person's name, «you» for the reader. */
function useWho(): (personId: string) => string {
  const { t } = useLingui();
  const names = usePersonNames();
  const sync = useSync();
  return (id) => (id === sync.personId ? t`you` : (names.get(id) ?? t`someone`));
}

/** Work order id → its number (or title while it waits for one). */
function useWoNumbers(): Map<string, string> {
  const workOrders = useLive("work_order");
  return useMemo(() => {
    const out = new Map<string, string>();
    for (const wo of workOrders)
      out.set(wo.entity_id, fieldString(wo, "number") ?? fieldString(wo, "title") ?? "");
    return out;
  }, [workOrders]);
}

/** The section on the asset page: nothing unless the asset is a tool or has a tool history. */
export function ToolSection({ asset }: { asset: AssetRow }) {
  const on = useModuleEnabled("tools");
  const { byAsset } = useTools();
  const now = useNow();
  const states = useToolStates(now);
  const tool = byAsset.get(asset.id) ?? null;
  const state = states.get(asset.id);
  if (!on || !state || (tool === null && state.history.length === 0)) return null;
  return <ToolBlock asset={asset} tool={tool} state={state} now={now} />;
}

function ToolBlock({
  asset,
  tool,
  state,
  now,
}: {
  asset: AssetRow;
  tool: ToolRow | null;
  state: ToolState;
  now: number;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const who = useWho();
  const woNumbers = useWoNumbers();
  const data = useAssetData();
  const schedules = useLive("pm_schedule");
  const me = sync.personId;
  const [sheet, setSheet] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const when = (ms: number) => formatWhen(ms, now, i18n.locale);
  const crib = locationPath(asset.location_id, data.locationById)
    .map((p) => p.name)
    .join(" / ");
  const pm = nextPmDue(schedules, asset.id);
  const pmOverdue = pm !== null && pm.at < now;
  const handOver = closableBy(actor, state);
  const mine = state.open.filter((c) => c.person_id === me);
  const mayOut = me !== null && mayCheckOut(actor, asset.site_id, me);
  const manager = atLeast(actor ? roleAt(actor, asset.site_id) : null, "manager");

  async function run(writes: Parameters<typeof sync.writeMany>[0]): Promise<void> {
    if (busy || writes.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      await sync.writeMany(writes);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const outToMe = () => {
    if (me === null) return;
    void run(
      checkoutWrites(
        {
          site_id: asset.site_id,
          asset_id: asset.id,
          person_id: me,
          due_back_at: defaultDue(Date.now(), tool),
        },
        handOver,
      ),
    );
  };

  return (
    <section className="wo__section tool" aria-labelledby="tool-title" data-testid="tool-section">
      <h2 id="tool-title" className="wo__section-title">
        <Trans>Tool</Trans>
      </h2>
      <div className="tool__state" data-testid="tool-state" data-kind={state.kind}>
        {state.kind === "in" ? (
          <p className="tool__line">
            <StatusBadge tone="run">{t`In the crib`}</StatusBadge>
            {crib ? <span className="ui-muted">{crib}</span> : null}
          </p>
        ) : (
          state.open.map((c) => (
            <OpenLine key={c.id} checkout={c} now={now} who={who} woNumbers={woNumbers} />
          ))
        )}
      </div>
      {state.kind === "twice" ? <TwiceBlock state={state} onRun={run} busy={busy} /> : null}
      {pm ? (
        <p className="tool__pm" data-testid="tool-pm">
          <span className="ui-muted">{t`Next PM due:`}</span>{" "}
          <Link to={`/pm/${pm.scheduleId}`}>{when(pm.at)}</Link>
          {pmOverdue ? (
            <span className="tool__warn" data-testid="tool-pm-overdue">
              {" "}
              {t`PM overdue since ${when(pm.at)}: check the calibration before use.`}
            </span>
          ) : null}
        </p>
      ) : null}
      {tool === null ? (
        <p className="ui-muted tool__note">
          <Trans>No longer a tool; its history stays.</Trans>
        </p>
      ) : null}
      {error ? (
        <p className="tool__error" role="alert">
          {error}
        </p>
      ) : null}
      {tool !== null ? (
        <div className="tool__buttons">
          {mayOut && mine.length === 0 ? (
            <>
              <Button
                variant="primary"
                disabled={busy}
                onClick={outToMe}
                data-testid="tool-checkout-me"
              >
                <Trans>Check out to me</Trans>
              </Button>
              <Button
                disabled={busy}
                onClick={() => setSheet((s) => !s)}
                data-testid="tool-checkout"
              >
                <Trans>Check out…</Trans>
              </Button>
            </>
          ) : null}
          {handOver.length > 0 ? (
            <Button
              variant={mine.length > 0 ? "primary" : "secondary"}
              disabled={busy}
              onClick={() => void run(checkinWrites(handOver))}
              data-testid="tool-checkin"
            >
              <Trans>Check in</Trans>
            </Button>
          ) : null}
        </div>
      ) : null}
      {sheet && tool !== null ? (
        <CheckoutSheet
          asset={asset}
          tool={tool}
          handOver={handOver}
          pmOverdueAt={pmOverdue && pm ? pm.at : null}
          now={now}
          onDone={() => setSheet(false)}
        />
      ) : null}
      <ToolHistory state={state} now={now} who={who} woNumbers={woNumbers} />
      {manager && tool !== null ? <ToolSettings tool={tool} /> : null}
    </section>
  );
}

function defaultDue(now: number, tool: ToolRow | null): number | null {
  return tool?.loan_hours ? now + tool.loan_hours * 3_600_000 : null;
}

function OpenLine({
  checkout,
  now,
  who,
  woNumbers,
}: {
  checkout: ToolCheckout;
  now: number;
  who: (id: string) => string;
  woNumbers: Map<string, string>;
}) {
  const { t, i18n } = useLingui();
  const when = (ms: number) => formatWhen(ms, now, i18n.locale);
  const holder = who(checkout.person_id);
  const since = when(checkout.at);
  const overdue = checkout.due_back_at !== null && checkout.due_back_at < now;
  const due = checkout.due_back_at !== null ? when(checkout.due_back_at) : null;
  const wo = checkout.work_order_id ? woNumbers.get(checkout.work_order_id) : undefined;
  return (
    <p className="tool__line" data-testid="tool-open">
      <StatusBadge tone={overdue ? "stop" : "warn"}>
        {overdue ? t({ message: "Overdue", context: "tool" }) : t`Out`}
      </StatusBadge>
      <span>{t`Out to ${holder} since ${since}`}</span>
      {due ? (
        <span className={overdue ? "tool__overdue" : "ui-muted"} data-testid="tool-due">
          {t`due back ${due}`}
        </span>
      ) : null}
      {checkout.work_order_id && wo !== undefined ? (
        <Link to={`/work-orders/${checkout.work_order_id}`}>{wo}</Link>
      ) : null}
      {checkout.note ? <span className="ui-muted">{checkout.note}</span> : null}
    </p>
  );
}

/**
 * «Out twice» (contracts §106.4): the open checkouts with their times, and who has it — each
 * choice checks in the other open checkouts, offered only when the person may close them all;
 * «I don't have it» checks in the reader's own. Shared by the tool page and the card on /sync.
 */
export function TwiceBlock({
  state,
  onRun,
  busy,
  compact = false,
}: {
  state: ToolState;
  onRun: (writes: ReturnType<typeof checkinWrites>) => Promise<void>;
  busy: boolean;
  compact?: boolean;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const who = useWho();
  const now = useNow();
  const me = sync.personId;
  const mine = state.open.filter((c) => c.person_id === me);
  const holders = [...new Set(state.open.map((c) => c.person_id))];
  const names = state.open
    .map((c) => `${who(c.person_id)} (${formatWhen(c.at, now, i18n.locale)})`)
    .join(", ");
  const othersOf = (holder: string) => state.open.filter((c) => c.person_id !== holder);
  const mayClose = (list: readonly ToolCheckout[]) => list.every((c) => mayCheckIn(actor, c));
  return (
    <div className="tool__twice" data-testid="tool-twice">
      {compact ? null : (
        <p className="tool__twice-title">
          <StatusBadge tone="stop">{t`Out twice`}</StatusBadge>{" "}
          <Trans>Checked out to {names} while offline. Both are kept; say who has it.</Trans>
        </p>
      )}
      <div className="tool__buttons">
        {holders.map((holder) => {
          const others = othersOf(holder);
          if (others.length === 0 || !mayClose(others)) return null;
          const label = holder === me ? t`I have it` : t`${who(holder)} has it`;
          return (
            <Button
              key={holder}
              size="sm"
              variant={holder === me ? "primary" : "secondary"}
              disabled={busy}
              onClick={() => void onRun(checkinWrites(others))}
              data-testid={holder === me ? "tool-twice-mine" : "tool-twice-has"}
            >
              {label}
            </Button>
          );
        })}
        {mine.length > 0 && mayClose(mine) ? (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => void onRun(checkinWrites(mine))}
            data-testid="tool-twice-not-mine"
          >
            <Trans>I don't have it</Trans>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** Check out…: to whom, for which work order, until when, a note (contracts §106.5). */
function CheckoutSheet({
  asset,
  tool,
  handOver,
  pmOverdueAt,
  now,
  onDone,
}: {
  asset: AssetRow;
  tool: ToolRow;
  handOver: readonly ToolCheckout[];
  pmOverdueAt: number | null;
  now: number;
  onDone: () => void;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const people = useLive("person");
  const memberships = useLive("membership");
  const workOrders = useLive("work_order");
  const me = sync.personId ?? "";
  const ids = { person: useId(), wo: useId(), due: useId(), note: useId() };
  const [person, setPerson] = useState(me);
  const [wo, setWo] = useState("");
  const firstDue = defaultDue(now, tool);
  const [due, setDue] = useState(firstDue !== null ? toLocalInput(firstDue) : "");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const holders = useMemo(() => {
    const names = new Map<string, string>();
    for (const p of people) names.set(p.entity_id, fieldString(p, "name") ?? p.entity_id);
    const list: Array<{ id: string; name: string }> = [];
    for (const m of memberships) {
      const id = fieldString(m, "person_id");
      if (!id || m.fields.site_id !== asset.site_id || !names.has(id)) continue;
      if (list.some((x) => x.id === id) || !mayCheckOut(actor, asset.site_id, id)) continue;
      list.push({ id, name: names.get(id) ?? id });
    }
    if (me && !list.some((x) => x.id === me) && mayCheckOut(actor, asset.site_id, me))
      list.push({ id: me, name: names.get(me) ?? me });
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }, [people, memberships, asset.site_id, actor, me]);

  const openWos = useMemo(() => {
    const list = workOrders
      .filter((w) => w.fields.site_id === asset.site_id && isOpenWork(statusOf(w)))
      .sort(compareWorkOrders);
    const here = list.filter((w) => w.fields.asset_id === asset.id);
    return [...here, ...list.filter((w) => w.fields.asset_id !== asset.id)];
  }, [workOrders, asset.site_id, asset.id]);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || person === "") return;
    const dueAt = fromLocalInput(due);
    if (due.trim() !== "" && dueAt === null) {
      setError(t`Enter a valid date and time.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await sync.writeMany(
        checkoutWrites(
          {
            site_id: asset.site_id,
            asset_id: asset.id,
            person_id: person,
            work_order_id: wo || null,
            due_back_at: dueAt,
            note: note.trim() || null,
          },
          handOver,
        ),
      );
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const label = (w: EditableState) => {
    const number = fieldString(w, "number");
    const title = fieldString(w, "title") ?? "";
    return number ? `${number} · ${title}` : title;
  };
  const title = t`Check out`;
  return (
    <form
      className="tool__sheet"
      onSubmit={onSubmit}
      noValidate
      aria-label={title}
      data-testid="tool-checkout-sheet"
    >
      {pmOverdueAt !== null ? (
        <p className="tool__warn" role="status">
          {t`PM overdue since ${formatWhen(pmOverdueAt, now, i18n.locale)}: check the calibration before use.`}
        </p>
      ) : null}
      <Field label={t`To`} htmlFor={ids.person}>
        <Select
          id={ids.person}
          value={person}
          disabled={busy || holders.length <= 1}
          onChange={(e) => setPerson(e.target.value)}
          data-testid="tool-checkout-person"
        >
          {holders.map((h) => (
            <option key={h.id} value={h.id}>
              {h.id === me ? t`Me (${h.name})` : h.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Work order`} htmlFor={ids.wo} optional={t`optional`}>
        <Select
          id={ids.wo}
          value={wo}
          disabled={busy}
          onChange={(e) => setWo(e.target.value)}
          data-testid="tool-checkout-wo"
        >
          <option value="">{t`No work order`}</option>
          {openWos.map((w) => (
            <option key={w.entity_id} value={w.entity_id}>
              {label(w)}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        label={t`Due back`}
        htmlFor={ids.due}
        optional={t`optional`}
        hint={
          tool.loan_hours
            ? t`The tool's loan period is ${tool.loan_hours} h.`
            : t`Leave empty when it has no due-back time.`
        }
      >
        <Input
          id={ids.due}
          type="datetime-local"
          value={due}
          disabled={busy}
          onChange={(e) => setDue(e.target.value)}
          data-testid="tool-checkout-due"
        />
      </Field>
      <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`}>
        <Textarea
          id={ids.note}
          rows={2}
          maxLength={TOOL_NOTE_MAX}
          value={note}
          disabled={busy}
          onChange={(e) => setNote(e.target.value)}
          data-testid="tool-checkout-note"
        />
      </Field>
      {error ? (
        <p className="tool__error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="tool__buttons">
        <Button type="submit" variant="primary" disabled={busy} data-testid="tool-checkout-save">
          <Trans>Check out</Trans>
        </Button>
        <Button disabled={busy} onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </form>
  );
}

/** Newest first: each checkout — to whom, by whom, when, due back, work order — and its return. */
function ToolHistory({
  state,
  now,
  who,
  woNumbers,
}: {
  state: ToolState;
  now: number;
  who: (id: string) => string;
  woNumbers: Map<string, string>;
}) {
  const { t, i18n } = useLingui();
  const when = (ms: number) => formatWhen(ms, now, i18n.locale);
  if (state.history.length === 0) {
    return (
      <p className="ui-muted tool__note" data-testid="tool-history-empty">
        <Trans>Never checked out yet.</Trans>
      </p>
    );
  }
  return (
    <>
      <h3 className="asset__subtitle">
        <Trans>Checkouts</Trans>
      </h3>
      <ul className="tool__history" data-testid="tool-history">
        {state.history.map((c) => {
          const holder = who(c.person_id);
          const at = when(c.at);
          const back = c.checkins[0];
          const wo = c.work_order_id ? woNumbers.get(c.work_order_id) : undefined;
          return (
            <li key={c.id} className="tool__history-row" data-testid="tool-history-row">
              <span>{t`Out to ${holder} — ${at}`}</span>
              {c.by !== c.person_id ? <span className="ui-muted">{t`by ${who(c.by)}`}</span> : null}
              {c.due_back_at !== null ? (
                <span className="ui-muted">{t`due back ${when(c.due_back_at)}`}</span>
              ) : null}
              {c.work_order_id && wo !== undefined ? (
                <Link to={`/work-orders/${c.work_order_id}`}>{wo}</Link>
              ) : null}
              {back ? (
                <span data-testid="tool-history-back">
                  {t`back ${when(back.at)} — by ${who(back.by)}`}
                </span>
              ) : (
                <span className="tool__out">{t`not back yet`}</span>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** Managers: the loan period, and Not a tool (the row's delete; the history stays). */
function ToolSettings({ tool }: { tool: ToolRow }) {
  const { t } = useLingui();
  const sync = useSync();
  const id = useId();
  const [hours, setHours] = useState(tool.loan_hours === null ? "" : String(tool.loan_hours));
  const [confirm, setConfirm] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save(): Promise<void> {
    const text = hours.trim();
    const value = text === "" ? null : Number(text);
    if (value !== null && (!Number.isInteger(value) || value < 1 || value > 8_760)) {
      setProblem(t`Whole hours from 1 to 8760, or empty for none.`);
      return;
    }
    setBusy(true);
    try {
      await sync.write({
        entity: "tool",
        entity_id: tool.id,
        kind: "update",
        payload: { loan_hours: value },
      });
      setProblem(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="tool__settings" data-testid="tool-settings">
      <Field
        label={t`Loan period, hours`}
        htmlFor={id}
        optional={t`optional`}
        error={problem ?? undefined}
        hint={t`Fills in Due back on each checkout.`}
      >
        <Input
          id={id}
          inputMode="numeric"
          value={hours}
          disabled={busy}
          invalid={problem !== null}
          onChange={(e) => {
            setHours(e.target.value);
            setProblem(null);
          }}
          data-testid="tool-loan-hours"
        />
      </Field>
      <div className="tool__buttons">
        <Button size="sm" disabled={busy} onClick={() => void save()} data-testid="tool-loan-save">
          <Trans>Save</Trans>
        </Button>
        {confirm ? (
          <>
            <Button
              size="sm"
              variant="danger"
              disabled={busy}
              onClick={() =>
                void sync.write({ entity: "tool", entity_id: tool.id, kind: "delete", payload: {} })
              }
              data-testid="tool-remove-confirm"
            >
              <Trans>Yes, not a tool</Trans>
            </Button>
            <Button size="sm" onClick={() => setConfirm(false)}>
              <Trans>Keep it</Trans>
            </Button>
          </>
        ) : (
          <Button size="sm" onClick={() => setConfirm(true)} data-testid="tool-remove">
            <Trans>Not a tool</Trans>
          </Button>
        )}
      </div>
    </div>
  );
}
