// `/search?q=` (contracts §42), everyone: the replica searched on this device — offline too — with
// the results grouped (Assets, Locations, Work orders, Requests, Parts, Components, Documents), up
// to twenty per group with "Show all", the match highlighted, and the keyboard: up and down move
// through the rows, Enter opens the chosen one. A person finds only what their replica holds.

import { Trans, useLingui } from "@lingui/react/macro";
import { EmptyState, PageHeader } from "@lkup/ui";
import { type FormEvent, type KeyboardEvent, useEffect, useId, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import {
  GROUP_LIMIT,
  type Highlight,
  highlights,
  SEARCH_GROUPS,
  type SearchGroup,
  type SearchHit,
} from "../lib/search.ts";
import { useSearch } from "../lib/search-hooks.ts";

function isGroup(value: string | null): value is SearchGroup {
  return value !== null && (SEARCH_GROUPS as readonly string[]).includes(value);
}

/** The text with the matched tokens wrapped in `<mark>`. */
export function Highlighted({
  text,
  query,
  code = false,
}: {
  text: string;
  query: string;
  code?: boolean;
}) {
  const ranges: Highlight[] = highlights(text, query, code);
  if (ranges.length === 0) return <>{text}</>;
  const parts: Array<string | { mark: string }> = [];
  let at = 0;
  for (const r of ranges) {
    if (r.start > at) parts.push(text.slice(at, r.start));
    parts.push({ mark: text.slice(r.start, r.end) });
    at = r.end;
  }
  if (at < text.length) parts.push(text.slice(at));
  return (
    <>
      {parts.map((p, i) =>
        typeof p === "string" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: static fragments of one string
          <span key={i}>{p}</span>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: static fragments of one string
          <mark key={i}>{p.mark}</mark>
        ),
      )}
    </>
  );
}

export function SearchPage() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  const only = isGroup(params.get("g")) ? params.get("g") : null;
  const [draft, setDraft] = useState(q);
  const [active, setActive] = useState(-1);
  const inputId = useId();
  const listId = useId();
  const hits = useSearch(q);

  useEffect(() => {
    setDraft(q);
  }, [q]);
  // A new query or a new group filter starts the keyboard at the top.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on q and only
  useEffect(() => {
    setActive(-1);
  }, [q, only]);

  const groupLabels: Record<SearchGroup, string> = {
    assets: t`Assets`,
    locations: t`Locations`,
    work_orders: t`Work orders`,
    requests: t`Requests`,
    parts: t`Parts`,
    components: t`Components`,
    documents: t`Documents`,
  };

  const groups = useMemo(() => {
    const out: Array<{ group: SearchGroup; all: SearchHit[]; shown: SearchHit[] }> = [];
    for (const [group, all] of hits) {
      if (only && group !== only) continue;
      out.push({ group, all, shown: only ? all : all.slice(0, GROUP_LIMIT) });
    }
    return out;
  }, [hits, only]);
  const visible = useMemo(() => groups.flatMap((g) => g.shown), [groups]);
  const total = [...hits.values()].reduce((n, list) => n + list.length, 0);

  useEffect(() => {
    if (active < 0) return;
    // jsdom has no scrollIntoView.
    document.getElementById(`${listId}-${active}`)?.scrollIntoView?.({ block: "nearest" });
  }, [active, listId]);

  function submit(event: FormEvent): void {
    event.preventDefault();
    const next = draft.trim();
    setParams(next ? { q: next } : {});
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((a) => Math.min(a + 1, visible.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((a) => Math.max(a - 1, -1));
    } else if (event.key === "Enter" && active >= 0 && draft.trim() === q) {
      const hit = visible[active];
      if (hit) {
        event.preventDefault();
        navigate(hit.doc.href);
      }
    } else if (event.key === "Escape") {
      setActive(-1);
    }
  }

  let row = -1;
  return (
    <>
      <PageHeader
        title={t`Search`}
        description={t`Assets, locations, work orders, requests, parts, components and documents on this device.`}
      />
      <search aria-label={t`Search`}>
        <form className="search__form" onSubmit={submit}>
          <input
            id={inputId}
            type="search"
            className="ui-control ui-input search__input"
            aria-label={t`Search`}
            placeholder={t`Code, number, serial or a word`}
            value={draft}
            autoComplete="off"
            // biome-ignore lint/a11y/noAutofocus: the page is the search box
            autoFocus
            role="combobox"
            aria-controls={listId}
            aria-expanded={visible.length > 0}
            aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            data-testid="search-input"
          />
          <button type="submit" className="ui-btn ui-btn--primary">
            {t`Search`}
          </button>
        </form>
      </search>
      {q === "" ? (
        <p className="ui-muted settings__note">
          <Trans>
            Type a code, a number, a serial or a word. Everything is searched on this device,
            offline too.
          </Trans>
        </p>
      ) : total === 0 ? (
        <EmptyState
          title={<Trans>Nothing found for “{q}”</Trans>}
          description={
            <Trans>
              Only records already on this device are searched. Sync and try again if something is
              missing.
            </Trans>
          }
        />
      ) : (
        <div id={listId} className="search__results" data-testid="search-results">
          {only ? (
            <p className="search__back">
              <Link to={`/search?q=${encodeURIComponent(q)}`}>{t`← All results`}</Link>
            </p>
          ) : null}
          {groups.map(({ group, all, shown }) => (
            <section
              key={group}
              className="search__group"
              aria-labelledby={`search-${group}-title`}
              data-testid={`search-${group}`}
            >
              <div className="home-sec__head">
                <h2 id={`search-${group}-title`} className="home-sec__title">
                  {groupLabels[group]}
                </h2>
                <span className="ui-mono home-sec__count">{all.length}</span>
                {all.length > shown.length ? (
                  <Link
                    to={`/search?q=${encodeURIComponent(q)}&g=${group}`}
                    className="home-sec__all"
                    data-testid={`search-${group}-all`}
                  >
                    {t`Show all ${all.length}`}
                  </Link>
                ) : null}
              </div>
              <ul className="search-list">
                {shown.map((hit) => {
                  row += 1;
                  const index = row;
                  return (
                    <li
                      key={hit.doc.id}
                      id={`${listId}-${index}`}
                      className="search-row"
                      data-active={index === active ? "true" : undefined}
                      onMouseEnter={() => setActive(index)}
                    >
                      <Link to={hit.doc.href} className="search-row__link">
                        <span className="search-row__line">
                          {hit.doc.lead ? (
                            <span className="ui-mono search-row__lead">
                              <Highlighted text={hit.doc.lead} query={q} code />
                            </span>
                          ) : null}
                          <span className="search-row__title">
                            <Highlighted text={hit.doc.title} query={q} />
                          </span>
                        </span>
                        {hit.doc.meta ? (
                          <span className="search-row__meta">
                            <Highlighted text={hit.doc.meta} query={q} code />
                          </span>
                        ) : null}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
    </>
  );
}
