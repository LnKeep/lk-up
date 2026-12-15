// `/whats-new` (contracts §73.2–73.3): every version of LineKeeper Up with what changed, newest
// first, from `CHANGELOG.md` (generated into the bundle). Content in English only (the owner's
// rule); the page's own words through lingui. `?v=0.15.0` (the update banner) marks that version
// and scrolls to it. No sign-in needed.

import { Trans, useLingui } from "@lingui/react/macro";
import { NavIcon, PageHeader, StatusBadge } from "@lkup/ui";
import { useEffect, useRef } from "react";
import { Link, useSearchParams } from "react-router";
import { CHANGELOG } from "../lib/whats-new.ts";

export function WhatsNewPage() {
  const { t } = useLingui();
  const [params] = useSearchParams();
  const wanted = params.get("v");
  const marked = useRef<HTMLElement | null>(null);

  useEffect(() => {
    // jsdom has no scrollIntoView; a real browser brings the version into view.
    if (wanted) marked.current?.scrollIntoView?.({ block: "start" });
  }, [wanted]);

  return (
    <>
      <PageHeader
        title={t`What's new`}
        description={t`What changed in each version of LineKeeper Up, newest first.`}
      />
      <div className="whats-new" data-testid="whats-new">
        {CHANGELOG.map((v) => {
          const current = wanted !== null && v.version === wanted;
          return (
            <section
              key={v.version}
              ref={current ? marked : undefined}
              className={
                current ? "whats-new__version whats-new__version--current" : "whats-new__version"
              }
              aria-labelledby={`v-${v.version}`}
              data-version={v.version}
            >
              <h2 id={`v-${v.version}`} className="whats-new__title" lang="en">
                {v.version}
                {v.date ? <span className="whats-new__date ui-mono">{v.date}</span> : null}
                {current ? (
                  <StatusBadge tone="run" className="whats-new__badge">
                    {t`This update`}
                  </StatusBadge>
                ) : null}
              </h2>
              <ul className="whats-new__items" lang="en">
                {v.items.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
      <nav className="settings-links" aria-label={t`More about LineKeeper Up`}>
        <Link to="/features">
          <NavIcon name="documents" />
          <span>
            <Trans>Feature status</Trans>
          </span>
        </Link>
      </nav>
    </>
  );
}
