// `/parts/counts/:id` (contracts §104.7): one inventory count. The head (storeroom, scope, Blind,
// status, progress); **Scan** (the phone's scanner, or the browser's camera) and a **Part code** field
// (a typed `P-0042`, a hardware scanner, a pasted label link); a search; the list — not counted
// first, then by bin and code — with the expected quantity unless the count is blind for this
// person, the count with who and when, the difference and the flags (moved after the count, counts
// differ; on a closed count: changed since the close, counted after the close). A tap or a scan
// opens the count sheet: one `stock_count_line` append, offline like every write. Managers close
// the count — the review, then one `writeMany` of the `count` movements and the status — or cancel
// it.

import "./parts.css";
import "./stock-count.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { canScan, ScannerError, scanQrText } from "@lkup/mobile";
import { differenceValue, STOCK_COUNT_NOTE_MAX, seesExpected } from "@lkup/schema";
import { Button, Dialog, EmptyState, Field, Input, PageHeader, StatusBadge } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { Link, useParams } from "react-router";
import { barcodeDetector, WebScanner } from "../components/AssetScan.tsx";
import { formatWhen } from "../components/DowntimeBlock.tsx";
import { useInstanceId } from "../lib/assets.tsx";
import { useOnline } from "../lib/doc-open.ts";
import {
  formatCost,
  formatQty,
  type PartRow,
  PartsGate,
  useCurrency,
  usePartData,
  usePartRefs,
} from "../lib/parts.tsx";
import {
  type CountListRow,
  type CountProblem,
  type CountRow,
  cancelCountWrite,
  closeCountWrites,
  countLineWrite,
  countListRows,
  mayCount,
  mayManageCounts,
  parseCount,
  resolveCountScan,
  useStockCounts,
} from "../lib/stock-count.ts";
import { roomLabel } from "../lib/storerooms.ts";
import { useAuthorNames, useSiteNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor } from "../sync/replica.ts";
import { useScopeText } from "./StockCountsPage.tsx";
import { formatDateTime } from "./settings/shared.tsx";

export function StockCountPage() {
  return (
    <PartsGate>
      <CountScreen />
    </PartsGate>
  );
}

function CountScreen() {
  const { id } = useParams();
  const { t } = useLingui();
  const { byId } = useStockCounts();
  const session = id ? byId.get(id) : undefined;
  if (!session) {
    return (
      <EmptyState
        title={<Trans>This count is not on this device</Trans>}
        description={<Trans>Sync and try again, or open the counts.</Trans>}
        action={
          <Link to="/parts/counts" className="ui-btn ui-btn--secondary">
            {t`Counts`}
          </Link>
        }
      />
    );
  }
  return <CountView session={session} />;
}

function useCountProblemText(): (problem: CountProblem, unit: string) => string {
  const { t } = useLingui();
  return (problem, unit) => {
    switch (problem) {
      case "empty":
        return t`Enter a quantity.`;
      case "not_a_number":
        return t`Enter a number.`;
      case "negative":
        return t`A count is zero or more.`;
      case "not_whole":
        return t`Whole numbers only for ${unit}.`;
    }
  };
}

function CountView({ session }: { session: CountRow }) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const online = useOnline();
  const data = usePartData();
  const refs = usePartRefs();
  const instanceId = useInstanceId();
  const { lines } = useStockCounts();
  const people = useAuthorNames();
  const siteNames = useSiteNames();
  const currency = useCurrency();
  const scopeText = useScopeText();
  const ids = { code: useId(), search: useId() };
  const manager = mayManageCounts(actor, session.site_id);
  const open = session.status === "open";
  const counting = open && mayCount(actor, session.site_id);
  const showExpected = seesExpected(session, manager);
  const [query, setQuery] = useState("");
  const [code, setCode] = useState("");
  const [scanError, setScanError] = useState<string | null>(null);
  const [webOpen, setWebOpen] = useState(false);
  const [sheet, setSheet] = useState<PartRow | null>(null);
  const [closing, setClosing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const native = canScan();
  const web = !native && barcodeDetector() !== null;
  const now = Date.now();

  const rows = useMemo(() => countListRows({ session, data, lines }), [session, data, lines]);
  const counted = rows.filter((r) => r.line !== null).length;
  const total = rows.length;
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q === "") return rows;
    return rows.filter((r) =>
      [r.part.code, r.part.name, r.part.bin]
        .filter((v): v is string => typeof v === "string")
        .some((v) => v.toLowerCase().includes(q)),
    );
  }, [rows, query]);
  const room = data.allStorerooms.find((r) => r.id === session.storeroom_id);
  const roomName = room ? roomLabel(room) : t`Unknown storeroom`;
  const scope = scopeText(session);
  const qty = (n: number, unit: string) => formatQty(n, unit, i18n.locale);
  const signed = (n: number, unit: string) => `${n > 0 ? "+" : ""}${qty(n, unit)}`;
  const who = (id: string) => people.get(id) ?? t`Someone`;

  function take(text: string): void {
    const found = resolveCountScan({ text, session, parts: data.parts, refs, instanceId });
    if ("part" in found) {
      setScanError(null);
      setCode("");
      setSheet(found.part);
      return;
    }
    switch (found.error) {
      case "other_instance":
        setScanError(t`This label belongs to another LineKeeper Up server.`);
        break;
      case "other_site":
        setScanError(t`That part is not stocked at this site.`);
        break;
      case "not_found":
        setScanError(t`That part is not on this device. Sync and try again.`);
        break;
      default:
        setScanError(t`That is not a part label or a part code.`);
    }
  }

  async function scanNative(): Promise<void> {
    setScanError(null);
    try {
      const text = await scanQrText();
      if (text !== null) take(text);
    } catch (e) {
      if (e instanceof ScannerError) {
        setScanError(
          e.reason === "permission"
            ? t`Allow the camera in the phone settings to scan the QR.`
            : t`Scanning is not available on this device.`,
        );
        return;
      }
      setScanError(e instanceof Error ? e.message : String(e));
    }
  }

  function onCode(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (code.trim() !== "") take(code);
  }

  async function run(action: () => Promise<unknown>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      await action();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function close(): Promise<void> {
    if (!actor) return;
    const writes = closeCountWrites({
      session,
      lines,
      movements: data.movements,
      unitCost: (partId) => data.partById.get(partId)?.unit_cost ?? null,
      by: actor.person_id,
      now: Date.now(),
    });
    if (await run(() => sync.writeMany(writes))) setClosing(false);
  }

  async function cancel(): Promise<void> {
    if (!actor) return;
    const write = cancelCountWrite(session, actor.person_id, Date.now());
    if (await run(() => sync.write(write))) setCancelling(false);
  }

  const statusBadge =
    session.status === "open" ? (
      <StatusBadge data-testid="count-status" data-status="open">
        <Trans>Open</Trans>
      </StatusBadge>
    ) : session.status === "closed" ? (
      <StatusBadge data-testid="count-status" data-status="closed">
        <Trans>Closed</Trans>
      </StatusBadge>
    ) : (
      <StatusBadge data-testid="count-status" data-status="cancelled">
        <Trans>Cancelled</Trans>
      </StatusBadge>
    );
  const startedBy = who(session.started_by);
  const startedAt = formatDateTime(session.created_at, i18n.locale);
  const closedBy = session.closed_by ? who(session.closed_by) : t`Someone`;
  const closedAt = formatDateTime(session.closed_at, i18n.locale);
  const siteName = siteNames.get(session.site_id) ?? "";
  return (
    <div data-testid="count-page" data-count={session.id}>
      <PageHeader
        title={t`Count: ${roomName}`}
        description={scope ?? t`The whole storeroom`}
        actions={
          <nav className="parts-actions" aria-label={t`Count actions`}>
            <Link to="/parts/counts" className="ui-btn ui-btn--secondary">
              {t`Counts`}
            </Link>
          </nav>
        }
      />
      <section className="wo__section count__head" data-testid="count-head">
        <p className="count__line">
          {statusBadge}
          {session.blind ? (
            <StatusBadge data-testid="count-blind-chip">
              <Trans>Blind</Trans>
            </StatusBadge>
          ) : null}
          <span className="ui-mono" data-testid="count-progress">
            <Trans>
              Counted {counted} of {total}
            </Trans>
          </span>
        </p>
        <p className="count__line ui-muted">
          {siteName ? `${siteName} · ` : ""}
          <Trans>
            Started by {startedBy}, {startedAt}
          </Trans>
          {session.status === "closed" ? (
            <>
              {" · "}
              <Trans>
                Closed by {closedBy}, {closedAt}
              </Trans>
            </>
          ) : null}
          {session.status === "cancelled" ? (
            <>
              {" · "}
              <Trans>
                Cancelled by {closedBy}, {closedAt}
              </Trans>
            </>
          ) : null}
        </p>
        {session.note ? <p className="count__line">{session.note}</p> : null}
        {session.blind && !showExpected ? (
          <p className="count__line ui-muted">
            <Trans>
              A blind count: count what is on the shelf; the expected quantity is hidden.
            </Trans>
          </p>
        ) : null}
        {manager && open ? (
          <div className="part__buttons">
            <Button
              variant="primary"
              disabled={busy || counted === 0}
              data-testid="count-close"
              onClick={() => setClosing(true)}
            >
              <Trans>Close count…</Trans>
            </Button>
            <Button disabled={busy} data-testid="count-cancel" onClick={() => setCancelling(true)}>
              <Trans>Cancel count</Trans>
            </Button>
          </div>
        ) : null}
        {error ? (
          <p className="wo__error" role="alert">
            <Trans>The change could not be saved: {error}</Trans>
          </p>
        ) : null}
      </section>

      {counting ? (
        <section className="wo__section count__scan" aria-label={t`Find a part`}>
          <Button
            variant="primary"
            disabled={!(native || web)}
            data-testid="count-scan"
            onClick={() => (native ? void scanNative() : setWebOpen(true))}
          >
            <Trans>Scan a part label</Trans>
          </Button>
          <form className="count__code" onSubmit={onCode} noValidate>
            <Field label={t`Part code`} htmlFor={ids.code}>
              <Input
                id={ids.code}
                value={code}
                className="ui-mono"
                autoComplete="off"
                autoCapitalize="characters"
                placeholder="P-0042"
                data-testid="count-code"
                onChange={(e) => setCode(e.target.value)}
              />
            </Field>
            <Button type="submit" data-testid="count-code-go">
              <Trans>Count it</Trans>
            </Button>
          </form>
          {scanError ? (
            <p className="wo__error" role="alert" data-testid="count-scan-error">
              {scanError}
            </p>
          ) : null}
        </section>
      ) : null}

      {sheet ? (
        <CountSheet
          key={sheet.id}
          session={session}
          part={sheet}
          row={rows.find((r) => r.part.id === sheet.id) ?? null}
          showExpected={showExpected}
          onDone={() => setSheet(null)}
        />
      ) : null}

      <section className="wo__section" aria-labelledby="count-list-title">
        <h2 id="count-list-title" className="wo__section-title">
          <Trans>Parts</Trans>
        </h2>
        <Field label={t`Search`} htmlFor={ids.search}>
          <Input
            id={ids.search}
            type="search"
            value={query}
            placeholder={t`Code, name or bin`}
            data-testid="count-search"
            onChange={(e) => setQuery(e.target.value)}
          />
        </Field>
        {shown.length === 0 ? (
          <p className="ui-muted" data-testid="count-empty">
            <Trans>No part to count here.</Trans>
          </p>
        ) : (
          <ul className="count__list">
            {shown.map((r) => (
              <CountItem
                key={r.part.id}
                row={r}
                session={session}
                showExpected={showExpected}
                canCount={counting}
                onOpen={() => setSheet(r.part)}
                qty={qty}
                signed={signed}
                who={who}
                now={now}
              />
            ))}
          </ul>
        )}
      </section>

      {webOpen ? (
        <WebScanner
          title={<Trans>Scan a part label</Trans>}
          onText={(text) => {
            setWebOpen(false);
            take(text);
          }}
          onClose={() => setWebOpen(false)}
        />
      ) : null}

      {closing ? (
        <CloseReview
          rows={rows}
          online={online}
          busy={busy}
          currency={currency}
          onConfirm={() => void close()}
          onClose={() => setClosing(false)}
          qty={qty}
          signed={signed}
        />
      ) : null}

      {cancelling ? (
        <Dialog
          title={t`Cancel this count?`}
          onClose={() => setCancelling(false)}
          closeLabel={t`Keep it open`}
          busy={busy}
          data-testid="count-cancel-dialog"
          actions={
            <>
              <Button
                variant="danger"
                disabled={busy}
                data-testid="count-cancel-confirm"
                onClick={() => void cancel()}
              >
                <Trans>Cancel count</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setCancelling(false)}>
                <Trans>Keep it open</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              No stock changes. The counts stay in the history; a new count of this storeroom can
              start.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}

function CountItem({
  row,
  session,
  showExpected,
  canCount,
  onOpen,
  qty,
  signed,
  who,
  now,
}: {
  row: CountListRow;
  session: CountRow;
  showExpected: boolean;
  canCount: boolean;
  onOpen: () => void;
  qty: (n: number, unit: string) => string;
  signed: (n: number, unit: string) => string;
  who: (id: string) => string;
  now: number;
}) {
  const { t, i18n } = useLingui();
  const { part, line } = row;
  const unit = part.unit;
  const label = part.code ? `${part.code} · ${part.name}` : part.name;
  const countedQty = line ? qty(line.qty, unit) : "";
  const countedBy = line ? who(line.by) : "";
  const countedWhen = line ? formatWhen(line.at, now, i18n.locale) : "";
  const moved = row.moved_after ? signed(row.moved_after.qty, unit) : "";
  const gap = row.gap ? signed(row.gap, unit) : "";
  return (
    <li
      className="count__item"
      data-testid="count-row"
      data-part={part.id}
      data-counted={line ? "true" : "false"}
    >
      <span className="count__what">
        {canCount ? (
          <button
            type="button"
            className="count__open"
            data-testid="count-row-open"
            onClick={onOpen}
          >
            {label}
          </button>
        ) : (
          <Link to={`/parts/${part.id}`}>{label}</Link>
        )}
        <span className="ui-muted count__meta">
          {part.bin ? <span className="ui-mono">{part.bin}</span> : null}
          {row.found ? (
            <StatusBadge data-testid="count-found">
              <Trans>Found here</Trans>
            </StatusBadge>
          ) : null}
        </span>
        {line ? (
          <span className="ui-muted count__meta" data-testid="count-who">
            <Trans>
              {countedBy}, {countedWhen}
            </Trans>
          </span>
        ) : null}
        {row.moved_after ? (
          <span className="count__flag" data-testid="count-flag-moved">
            <Trans>Moved after the count: {moved} (kept on top of it)</Trans>
          </span>
        ) : null}
        {row.differing.length > 0 ? (
          <span className="count__flag" data-testid="count-flag-differ">
            <Trans>Counts differ:</Trans>{" "}
            {row.differing.map((l) => `${qty(l.qty, unit)} · ${who(l.by)}`).join("; ")}
          </span>
        ) : null}
        {row.gap ? (
          <span className="count__flag" data-testid="count-flag-gap">
            <Trans>Changed since the close by {gap}: check the part.</Trans>
          </span>
        ) : null}
        {row.after_close ? (
          <span className="count__flag" data-testid="count-flag-late">
            <Trans>Counted after the close: not applied.</Trans>
          </span>
        ) : null}
      </span>
      <span className="count__nums">
        {showExpected ? (
          <span
            className="ui-mono count__expected"
            data-testid="count-expected"
            title={t`Expected`}
          >
            {qty(row.expected, unit)}
          </span>
        ) : null}
        <span className="ui-mono count__counted" data-testid="count-counted" title={t`Counted`}>
          {line ? countedQty : "—"}
        </span>
        {showExpected && row.difference !== null ? (
          <span
            className="ui-mono count__diff"
            data-testid="count-diff"
            data-sign={row.difference < 0 ? "minus" : row.difference > 0 ? "plus" : "zero"}
            title={session.status === "closed" ? t`Corrected` : t`Difference`}
          >
            {row.difference === 0 ? "=" : signed(row.difference, unit)}
          </span>
        ) : null}
      </span>
    </li>
  );
}

function CountSheet({
  session,
  part,
  row,
  showExpected,
  onDone,
}: {
  session: CountRow;
  part: PartRow;
  row: CountListRow | null;
  showExpected: boolean;
  onDone: () => void;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const people = useAuthorNames();
  const problemText = useCountProblemText();
  const ids = { qty: useId(), note: useId() };
  const [raw, setRaw] = useState("");
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const unit = part.unit;
  const label = part.code ? `${part.code} · ${part.name}` : part.name;
  const last = row?.line ?? null;
  const lastQty = last ? formatQty(last.qty, unit, i18n.locale) : "";
  const lastBy = last ? (people.get(last.by) ?? t`Someone`) : "";
  const lastAt = last ? formatDateTime(last.at, i18n.locale) : "";
  const expected = row ? formatQty(row.expected, unit, i18n.locale) : "";
  const outside = row === null || row.found;

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const parsed = parseCount(raw, unit);
    if ("problem" in parsed) {
      setProblem(problemText(parsed.problem, unit));
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      await sync.write(countLineWrite(session, part.id, parsed.qty, note));
      onDone();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="part__sheet count__sheet"
      onSubmit={(e) => void save(e)}
      noValidate
      aria-label={t`Count ${label}`}
      data-testid="count-sheet"
      data-part={part.id}
    >
      <p className="count__sheet-title">
        <strong>{label}</strong>
        {part.bin ? <span className="ui-mono">{` · ${part.bin}`}</span> : null}
      </p>
      {outside ? (
        <p className="ui-muted" data-testid="count-sheet-found">
          <Trans>Not on the list — counted here anyway.</Trans>
        </p>
      ) : null}
      {showExpected && row ? (
        <p className="ui-muted" data-testid="count-sheet-expected">
          <Trans>Expected here: {expected}</Trans>
        </p>
      ) : null}
      {last ? (
        <p className="ui-muted" data-testid="count-sheet-last">
          <Trans>
            Counted {lastQty} by {lastBy} at {lastAt} — a new count replaces it.
          </Trans>
        </p>
      ) : null}
      <div className="part__fields">
        <Field label={t`Counted (${unit})`} htmlFor={ids.qty} error={problem ?? undefined}>
          <Input
            id={ids.qty}
            value={raw}
            inputMode="decimal"
            autoFocus
            className="ui-mono"
            disabled={busy}
            invalid={problem !== null}
            data-testid="count-qty"
            onChange={(e) => setRaw(e.target.value)}
          />
        </Field>
        <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`}>
          <Input
            id={ids.note}
            value={note}
            maxLength={STOCK_COUNT_NOTE_MAX}
            disabled={busy}
            data-testid="count-sheet-note"
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
      </div>
      <div className="wo__buttons">
        <Button type="submit" variant="primary" disabled={busy} data-testid="count-sheet-save">
          <Trans>Save count</Trans>
        </Button>
        <Button disabled={busy} onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </form>
  );
}

function CloseReview({
  rows,
  online,
  busy,
  currency,
  onConfirm,
  onClose,
  qty,
  signed,
}: {
  rows: readonly CountListRow[];
  online: boolean;
  busy: boolean;
  currency: string | null;
  onConfirm: () => void;
  onClose: () => void;
  qty: (n: number, unit: string) => string;
  signed: (n: number, unit: string) => string;
}) {
  const { t, i18n } = useLingui();
  const counted = rows.filter((r) => r.line !== null);
  const changes = counted.filter((r) => r.difference !== null && r.difference !== 0);
  const flagged = counted.filter((r) => r.moved_after !== null || r.differing.length > 0);
  const notCounted = rows.length - counted.length;
  const unitCost = new Map(rows.map((r) => [r.part.id, r.part.unit_cost]));
  const value = formatCost(
    differenceValue(
      changes.map((r) => ({ part_id: r.part.id, difference: r.difference ?? 0 })),
      (id) => unitCost.get(id) ?? null,
    ),
    i18n.locale,
    currency,
  );
  const nChanges = changes.length;
  const nFlagged = flagged.length;
  return (
    <Dialog
      title={t`Close this count?`}
      onClose={onClose}
      closeLabel={t`Back`}
      busy={busy}
      data-testid="count-close-dialog"
      actions={
        <>
          <Button
            variant="primary"
            disabled={busy}
            data-testid="count-close-confirm"
            onClick={onConfirm}
          >
            <Trans>Close and adjust stock</Trans>
          </Button>
          <Button disabled={busy} onClick={onClose}>
            <Trans>Back</Trans>
          </Button>
        </>
      }
    >
      <p data-testid="count-close-summary">
        <Trans>
          Parts with a «Counted» movement: {nChanges}, worth {value} in all.
        </Trans>
      </p>
      {changes.length > 0 ? (
        <ul className="count__review" data-testid="count-close-changes">
          {changes.map((r) => {
            const label = r.part.code ?? r.part.name;
            const was = qty(r.line ? r.line.qty - (r.difference ?? 0) : 0, r.part.unit);
            const now = qty(r.line?.qty ?? 0, r.part.unit);
            return (
              <li key={r.part.id} data-testid="count-close-line" data-part={r.part.id}>
                <span className="ui-mono">{label}</span>{" "}
                <Trans>
                  {was} → {now}
                </Trans>{" "}
                <span className="ui-mono">({signed(r.difference ?? 0, r.part.unit)})</span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {flagged.length > 0 ? (
        <p className="count__flag" data-testid="count-close-flagged">
          <Trans>
            Flagged (moved after the count or counted differently): {nFlagged}. The movements after
            a count are kept on top of it; recount first if in doubt.
          </Trans>
        </p>
      ) : null}
      {notCounted > 0 ? (
        <p className="ui-muted" data-testid="count-close-uncounted">
          <Trans>Not counted, left as they are: {notCounted}.</Trans>
        </p>
      ) : null}
      {!online ? (
        <p className="ui-muted" data-testid="count-close-offline">
          <Trans>
            You are offline: movements other phones have not synced yet are not in these figures.
          </Trans>
        </p>
      ) : null}
    </Dialog>
  );
}
