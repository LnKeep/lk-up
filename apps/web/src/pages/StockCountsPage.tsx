// `/parts/counts` (contracts §104.7): the inventory counts of the person's sites — technicians,
// viewers and up. The open sessions first (storeroom, site, scope, blind, who started it and when,
// «Counted 12 of 40»), then the history (closed or cancelled, when and by whom, the differences and
// their value at the unit cost written with them). A manager at a site starts a count: the site,
// the storeroom (the default first), an optional part category and bin prefix, Blind, a note —
// refused on the device while that storeroom has an open count (one at a time, §104.1).

import "./parts.css";
import "./stock-count.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { lineCost, PART_BIN_MAX, STOCK_COUNT_NOTE_MAX } from "@lkup/schema";
import { Button, EmptyState, Field, Input, PageHeader, Select, StatusBadge } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useCategories, useCategoryName } from "../lib/categories.tsx";
import { formatCost, PartsGate, useCurrency, usePartData } from "../lib/parts.tsx";
import {
  type CountRow,
  countListRows,
  mayManageCounts,
  openCountOf,
  startCountWrite,
  useStockCounts,
} from "../lib/stock-count.ts";
import { roomLabel } from "../lib/storerooms.ts";
import { useAuthorNames, useSiteNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor } from "../sync/replica.ts";
import { formatDateTime } from "./settings/shared.tsx";

export function StockCountsPage() {
  return (
    <PartsGate>
      <CountsScreen />
    </PartsGate>
  );
}

interface Draft {
  site: string;
  room: string;
  category: string;
  bin: string;
  blind: boolean;
  note: string;
}

/** The scope of a session in a few words: «Bearings · bins A-», or null for the whole storeroom. */
export function useScopeText(): (c: Pick<CountRow, "category_id" | "bin_prefix">) => string | null {
  const { t } = useLingui();
  const categoryName = useCategoryName();
  return (c) => {
    const parts: string[] = [];
    const cat = categoryName(c.category_id);
    if (cat) parts.push(cat);
    if (c.bin_prefix) {
      const bin = c.bin_prefix;
      parts.push(t`bins ${bin}…`);
    }
    return parts.length > 0 ? parts.join(" · ") : null;
  };
}

function CountsScreen() {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const navigate = useNavigate();
  const data = usePartData();
  const { counts, lines } = useStockCounts();
  const siteNames = useSiteNames();
  const people = useAuthorNames();
  const currency = useCurrency();
  const categories = useCategories();
  const scopeText = useScopeText();
  const ids = {
    site: useId(),
    room: useId(),
    category: useId(),
    bin: useId(),
    blind: useId(),
    note: useId(),
  };
  const mySites = useMemo(
    () =>
      [...(actor?.site_ids ?? [])].sort((a, b) =>
        (siteNames.get(a) ?? "").localeCompare(siteNames.get(b) ?? ""),
      ),
    [actor, siteNames],
  );
  const startSites = mySites.filter(
    (s) => mayManageCounts(actor, s) && data.roomsOfSite(s).length > 0,
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const mine = useMemo(() => {
    const sites = new Set(mySites);
    return counts.filter((c) => sites.has(c.site_id));
  }, [counts, mySites]);
  const open = mine.filter((c) => c.status === "open");
  const done = mine.filter((c) => c.status !== "open");
  const roomName = (id: string) => {
    const room = data.allStorerooms.find((r) => r.id === id);
    return room ? roomLabel(room) : t`Unknown storeroom`;
  };
  const progress = (c: CountRow) => {
    const rows = countListRows({ session: c, data, lines });
    return { counted: rows.filter((r) => r.line !== null).length, total: rows.length };
  };
  /** The `count` movements a closed session wrote: how many, and their value. */
  const outcome = (c: CountRow) => {
    let n = 0;
    let value = 0;
    for (const m of data.movements) {
      if (m.reason !== "count" || m.count_id !== c.id) continue;
      if (m.retracts !== null || m.retracted_by !== null) continue;
      n += 1;
      if (m.unit_cost_at !== null)
        value = Math.round((value + lineCost(m.delta, m.unit_cost_at)) * 100) / 100;
    }
    return { n, value };
  };

  function startDraft(): void {
    const site = startSites[0];
    if (!site) return;
    setDraft({
      site,
      room: data.roomsOfSite(site)[0]?.id ?? "",
      category: "",
      bin: "",
      blind: false,
      note: "",
    });
    setProblem(null);
  }

  async function start(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!draft || busy || !actor) return;
    if (!draft.room) {
      setProblem(t`Pick a storeroom.`);
      return;
    }
    const already = openCountOf(counts, draft.room);
    if (already) {
      setProblem(t`A count is already open in this storeroom.`);
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const write = startCountWrite({
        site_id: draft.site,
        storeroom_id: draft.room,
        category_id: draft.category || null,
        bin_prefix: draft.bin,
        blind: draft.blind,
        note: draft.note,
        started_by: actor.person_id,
      });
      await sync.write(write);
      setDraft(null);
      await navigate(`/parts/counts/${write.entity_id}`);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const money = (v: number) => formatCost(v, i18n.locale, currency);
  const head = (c: CountRow) => (
    <span className="count__title">
      <Link to={`/parts/counts/${c.id}`}>{roomName(c.storeroom_id)}</Link>
      {mySites.length > 1 ? (
        <span className="ui-muted">{` · ${siteNames.get(c.site_id) ?? ""}`}</span>
      ) : null}
      {c.blind ? (
        <StatusBadge data-testid="count-blind-chip">
          <Trans>Blind</Trans>
        </StatusBadge>
      ) : null}
    </span>
  );
  return (
    <div data-testid="counts-page">
      <PageHeader
        title={t`Counts`}
        essential
        description={t`Count a storeroom on the phone, then close the count to correct the stock.`}
        actions={
          <nav className="parts-actions" aria-label={t`Count actions`}>
            <Link to="/parts" className="ui-btn ui-btn--secondary">
              {t`Back to parts`}
            </Link>
          </nav>
        }
      />
      {draft ? (
        <form
          className="part__sheet"
          onSubmit={(e) => void start(e)}
          noValidate
          aria-label={t`Start a count`}
          data-testid="count-form"
        >
          <div className="part__fields">
            {startSites.length > 1 ? (
              <Field label={t`Site`} htmlFor={ids.site}>
                <Select
                  id={ids.site}
                  value={draft.site}
                  disabled={busy}
                  data-testid="count-site"
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      site: e.target.value,
                      room: data.roomsOfSite(e.target.value)[0]?.id ?? "",
                    })
                  }
                >
                  {startSites.map((s) => (
                    <option key={s} value={s}>
                      {siteNames.get(s) ?? s}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            <Field label={t`Storeroom`} htmlFor={ids.room}>
              <Select
                id={ids.room}
                value={draft.room}
                disabled={busy}
                data-testid="count-room"
                onChange={(e) => setDraft({ ...draft, room: e.target.value })}
              >
                {data.roomsOfSite(draft.site).map((r) => (
                  <option key={r.id} value={r.id}>
                    {roomLabel(r)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={t`Part category`} htmlFor={ids.category} optional={t`optional`}>
              <Select
                id={ids.category}
                value={draft.category}
                disabled={busy}
                data-testid="count-category"
                onChange={(e) => setDraft({ ...draft, category: e.target.value })}
              >
                <option value="">{t`Every category`}</option>
                {categories.live("part").map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={t`Bins starting with`} htmlFor={ids.bin} optional={t`optional`}>
              <Input
                id={ids.bin}
                value={draft.bin}
                maxLength={PART_BIN_MAX}
                className="ui-mono"
                placeholder="A-"
                disabled={busy}
                data-testid="count-bin"
                onChange={(e) => setDraft({ ...draft, bin: e.target.value })}
              />
            </Field>
            <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`}>
              <Input
                id={ids.note}
                value={draft.note}
                maxLength={STOCK_COUNT_NOTE_MAX}
                disabled={busy}
                placeholder={t`e.g. Year-end count`}
                data-testid="count-note"
                onChange={(e) => setDraft({ ...draft, note: e.target.value })}
              />
            </Field>
            <label className="count__check" htmlFor={ids.blind}>
              <input
                id={ids.blind}
                type="checkbox"
                checked={draft.blind}
                disabled={busy}
                data-testid="count-blind"
                onChange={(e) => setDraft({ ...draft, blind: e.target.checked })}
              />{" "}
              <Trans>Blind: counters do not see the expected quantity</Trans>
            </label>
          </div>
          {problem ? (
            <p className="wo__error" role="alert" data-testid="count-problem">
              {problem}
            </p>
          ) : null}
          <div className="wo__buttons">
            <Button type="submit" variant="primary" disabled={busy} data-testid="count-save">
              <Trans>Start the count</Trans>
            </Button>
            <Button disabled={busy} onClick={() => setDraft(null)}>
              <Trans>Cancel</Trans>
            </Button>
          </div>
        </form>
      ) : startSites.length > 0 ? (
        <div className="part__buttons">
          <Button variant="primary" onClick={startDraft} data-testid="count-start">
            <Trans>Start a count</Trans>
          </Button>
        </div>
      ) : null}

      <section className="wo__section" aria-labelledby="counts-open-title">
        <h2 id="counts-open-title" className="wo__section-title">
          <Trans>Open counts</Trans>
        </h2>
        {open.length === 0 ? (
          <p className="ui-muted" data-testid="counts-open-empty">
            <Trans>No count is open.</Trans>
          </p>
        ) : (
          <ul className="count__sessions">
            {open.map((c) => {
              const p = progress(c);
              const who = people.get(c.started_by) ?? t`Someone`;
              const when = formatDateTime(c.created_at, i18n.locale);
              const counted = p.counted;
              const total = p.total;
              const scope = scopeText(c);
              return (
                <li
                  key={c.id}
                  className="count__session"
                  data-testid="count-open-row"
                  data-count={c.id}
                >
                  {head(c)}
                  <span className="ui-muted">
                    {scope ? `${scope} · ` : ""}
                    <Trans>
                      Started by {who}, {when}
                    </Trans>
                  </span>
                  <span className="ui-mono" data-testid="count-progress">
                    <Trans>
                      Counted {counted} of {total}
                    </Trans>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="wo__section" aria-labelledby="counts-history-title">
        <h2 id="counts-history-title" className="wo__section-title">
          <Trans>History</Trans>
        </h2>
        {done.length === 0 ? (
          <EmptyState
            title={<Trans>No count closed yet</Trans>}
            description={
              <Trans>
                A closed count corrects the stock of every counted part by one movement «Counted».
              </Trans>
            }
          />
        ) : (
          <ul className="count__sessions">
            {done.map((c) => {
              const o = outcome(c);
              const who = c.closed_by ? (people.get(c.closed_by) ?? t`Someone`) : t`Someone`;
              const when = formatDateTime(c.closed_at, i18n.locale);
              const n = o.n;
              const value = money(o.value);
              return (
                <li
                  key={c.id}
                  className="count__session"
                  data-testid="count-history-row"
                  data-count={c.id}
                  data-status={c.status}
                >
                  {head(c)}
                  <span className="ui-muted">
                    {c.status === "closed" ? (
                      <Trans>
                        Closed by {who}, {when}
                      </Trans>
                    ) : (
                      <Trans>
                        Cancelled by {who}, {when}
                      </Trans>
                    )}
                  </span>
                  {c.status === "closed" ? (
                    <span className="ui-mono" data-testid="count-outcome">
                      <Trans>
                        {n} corrected · {value}
                      </Trans>
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
