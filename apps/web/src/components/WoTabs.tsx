// The section tabs of the work order page (contracts §184.2): one sticky row under the rail, one tab
// per run of the page (`data-wo-group="<key>"`). A tap scrolls to the run, the active tab follows
// the scroll. The page decides which tabs exist (a run the role does not see has none) and hands
// over the counts; this component only knows the five keys and their words.

import "./wo-tabs.css";
import { useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";

export type WoTabKey = "overview" | "checklist" | "parts" | "time" | "timeline";

export interface WoTab {
  key: WoTabKey;
  /** Shown after the word: «Checklist · 4». */
  count?: number;
}

/** The part of the viewport, from the top down, that counts as «where the reader is»: 40 %. */
const READING_ZONE_BOTTOM = "-60%";

function motion(): ScrollBehavior {
  const reduced =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  return reduced ? "auto" : "smooth";
}

export function WoTabs({ tabs }: { tabs: readonly WoTab[] }) {
  const { t } = useLingui();
  const nav = useRef<HTMLElement>(null);
  const [active, setActive] = useState<WoTabKey | undefined>(tabs[0]?.key);
  const words: Record<WoTabKey, string> = {
    overview: t`Overview`,
    checklist: t`Checklist`,
    parts: t`Parts`,
    time: t`Time`,
    timeline: t`Timeline`,
  };
  const keys = tabs.map((tab) => tab.key).join(",");

  // The runs are siblings of this row inside the page: all `data-wo-group` wrappers under its parent.
  function wrappers(): HTMLElement[] {
    const root = nav.current?.parentElement;
    if (!root) return [];
    return [...root.querySelectorAll<HTMLElement>("[data-wo-group]")].filter((el) =>
      keys.split(",").includes(el.dataset.woGroup ?? ""),
    );
  }

  // The active tab follows the scroll: the topmost run inside the reading zone, which starts under
  // the rail and this row. Without IntersectionObserver (jsdom) the first tab stays active.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `keys` stands for the tabs; `wrappers` reads it.
  useEffect(() => {
    const row = nav.current;
    if (!row || typeof IntersectionObserver === "undefined") return;
    const runs = wrappers();
    if (runs.length === 0) return;
    // The zone starts just under where a tap lands a run (the root's scroll-padding plus the run's
    // scroll-margin), never above the rail and this row: a run flush with the landing line would
    // otherwise keep the tail of the one before it in the zone, and that one would stay current.
    const stuckAt = Number.parseFloat(getComputedStyle(row).top) || 0;
    const landing =
      (Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0) +
      (Number.parseFloat(getComputedStyle(runs[0] as HTMLElement).scrollMarginTop) || 0);
    const zoneTop = Math.max(stuckAt + row.offsetHeight, landing) + 2;
    const inside = new Set<HTMLElement>();
    const lastKey = keys.split(",").at(-1) as WoTabKey | undefined;
    function pick(): void {
      // At the very end of the page the last run wins: a short one cannot scroll up to the zone.
      const atEnd =
        document.documentElement.scrollHeight > window.innerHeight &&
        window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
      if (atEnd && lastKey) {
        setActive(lastKey);
        return;
      }
      // The topmost run on the screen wins; two side by side (two columns) go by the page's order.
      const top = [...inside].sort(
        (a, b) =>
          a.getBoundingClientRect().top - b.getBoundingClientRect().top ||
          runs.indexOf(a) - runs.indexOf(b),
      )[0];
      const key = top?.dataset.woGroup as WoTabKey | undefined;
      if (key) setActive(key);
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const run = entry.target as HTMLElement;
          if (entry.isIntersecting) inside.add(run);
          else inside.delete(run);
        }
        pick();
      },
      { rootMargin: `-${zoneTop}px 0px ${READING_ZONE_BOTTOM} 0px` },
    );
    for (const run of runs) observer.observe(run);
    // The observer only speaks when a run crosses the zone; arriving at the end of the page does
    // not cross anything, so a scroll asks again, once per frame.
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        pick();
      });
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [keys]);

  // The active tab stays in view in the row when the row scrolls sideways.
  useEffect(() => {
    const row = nav.current;
    const tab = row?.querySelector<HTMLElement>(`[data-testid=wo-tab-${active}]`);
    if (!row || !tab) return;
    row.scrollLeft = tab.offsetLeft - (row.clientWidth - tab.offsetWidth) / 2;
  }, [active]);

  function go(key: WoTabKey): void {
    setActive(key);
    // Overview is the top of the page: the title and the facts sit above its first run.
    if (key === "overview") {
      window.scrollTo({ top: 0, behavior: motion() });
      return;
    }
    wrappers()
      .find((el) => el.dataset.woGroup === key)
      ?.scrollIntoView({ block: "start", behavior: motion() });
  }

  return (
    <nav ref={nav} className="wo-tabs" aria-label={t`Sections`} data-testid="wo-tabs">
      {tabs.map((tab) => (
        <button
          key={tab.key}
          type="button"
          className="wo-tabs__tab"
          aria-current={active === tab.key ? "true" : undefined}
          onClick={() => go(tab.key)}
          data-testid={`wo-tab-${tab.key}`}
        >
          {words[tab.key]}
          {tab.count !== undefined ? <span className="wo-tabs__count"> · {tab.count}</span> : null}
        </button>
      ))}
    </nav>
  );
}
