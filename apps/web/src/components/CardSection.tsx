// A row of the machine's page that folds (contracts §183.1; docs/UX_NAV_MOCKUP.html screens D, E, K).
// Below 900 px the section is an accordion row — a head button with the title, a count and a
// chevron, 56 px high — and its body stays mounted while closed (`hidden`), so a form inside keeps
// its text. From 900 px the head is not rendered and every body shows. What a person opens stays
// open on the next machine (sessionStorage), and a row opens by itself when the address names an
// element in it (`#asset-meters-title`) or the page asks (`openWhen`: `?reading=first`).
// The component's own first `h2.wo__section-title` is hidden below 900 (the head says the same
// words); it stays for readers and anchors.

import "./card-section.css";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useLocation } from "react-router";
import { useNarrowerThan } from "../lib/narrow.ts";

/** The widest screen the rows fold on: a row is a head button below 900 px. */
export const CARD_ROWS_MAX_WIDTH = 899;

/** The keys of the rows a person opened, for the next machine (sessionStorage; the tab's life). */
const STORAGE_KEY = "lkup.asset-rows";

function readOpened(): Set<string> {
  try {
    const raw = globalThis.sessionStorage?.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(
      Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : [],
    );
  } catch {
    return new Set();
  }
}

function rememberOpened(key: string, open: boolean): void {
  try {
    const keys = readOpened();
    if (open) keys.add(key);
    else keys.delete(key);
    globalThis.sessionStorage?.setItem(STORAGE_KEY, JSON.stringify([...keys]));
  } catch {
    // No storage (a private window, a test): the row still folds, it just is not remembered.
  }
}

export function CardSection({
  sectionKey,
  title,
  count,
  defaultOpen,
  openWhen = false,
  children,
}: {
  /** `asset-section-<key>` is the test id; also the key of what a person opened. */
  sectionKey: string;
  title: ReactNode;
  /** «3 open · 12», «14»: said after the title; nothing when absent. */
  count?: string | null;
  /** Open for this role until the person says otherwise; turning true opens a mounted row. */
  defaultOpen: boolean;
  /** The page asks for the row (`?reading=first`): open it and bring it into view. */
  openWhen?: boolean;
  children: ReactNode;
}) {
  const rows = useNarrowerThan(CARD_ROWS_MAX_WIDTH);
  const bodyId = useId();
  const section = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const { hash } = useLocation();
  const [open, setOpen] = useState(() => defaultOpen || openWhen || readOpened().has(sectionKey));
  // What to bring into view once the body shows: an element's id, or `true` for the row itself.
  const [reveal, setReveal] = useState<string | true | null>(null);

  useEffect(() => {
    if (defaultOpen) setOpen(true);
  }, [defaultOpen]);

  useEffect(() => {
    if (!openWhen) return;
    setReveal(true);
    setOpen(true);
  }, [openWhen]);

  // The address names an element inside this row (a link from the landing): open the row.
  useEffect(() => {
    if (!hash) return;
    let id = hash.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch {
      // keep the raw text
    }
    const target = id ? document.getElementById(id) : null;
    if (!target || !body.current?.contains(target)) return;
    setReveal(id);
    setOpen(true);
  }, [hash]);

  // A body that was hidden has no place yet: scroll once it shows. jsdom has no scrollIntoView.
  useEffect(() => {
    if (reveal === null || !open) return;
    setReveal(null);
    if (!rows) return;
    const element = reveal === true ? section.current : document.getElementById(reveal);
    element?.scrollIntoView?.({ block: "start" });
  }, [reveal, open, rows]);

  function toggle(): void {
    const next = !open;
    setOpen(next);
    rememberOpened(sectionKey, next);
  }

  return (
    <section
      ref={section}
      className={rows ? "card-section card-section--rows" : "card-section"}
      data-testid={`asset-section-${sectionKey}`}
      data-open={open}
    >
      {rows ? (
        <button
          type="button"
          className="card-section__head"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={toggle}
          data-testid={`asset-section-${sectionKey}-head`}
        >
          <span className="card-section__title">{title}</span>
          {count ? <span className="card-section__count">{count}</span> : null}
          <span className="card-section__chev" aria-hidden="true">
            ›
          </span>
        </button>
      ) : null}
      <div ref={body} id={bodyId} className="card-section__body" hidden={rows && !open}>
        {children}
      </div>
    </section>
  );
}
