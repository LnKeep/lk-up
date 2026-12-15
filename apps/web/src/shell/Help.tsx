// Contracts §93: «?» help on every page. `HelpFrame` (in the shell) gives every `PageHeader` a
// «?» button beside its title and owns one side sheet: the help of the page on screen (by its
// route, `help/routes.ts`), «All help» — every page's help by title — and a search over all of
// it, in the app's language. The help is bundled (`help/help.ts`), so the sheet works offline.
// The page's video slot shows a link only when its front matter names a URL.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Input, PageHeaderAside } from "@lkup/ui";
import {
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router";
import { helpIndex, helpPage, searchHelp } from "../help/help.ts";
import { HelpMarkdown } from "../help/markdown.tsx";
import { helpKeyFor } from "../help/routes.ts";
import "./help.css";

interface HelpControl {
  open: boolean;
  setOpen: (open: boolean) => void;
  button: RefObject<HTMLButtonElement | null>;
}

const HelpContext = createContext<HelpControl | null>(null);

const NOTHING_HIDDEN: ReadonlySet<string> = new Set();

/**
 * Wraps the shell's content: the «?» in every page header and the one help sheet. `hidden`: the
 * help keys left out of All help and the search (contracts §95.1: the modules turned off).
 */
export function HelpFrame({
  children,
  hidden = NOTHING_HIDDEN,
}: {
  children: ReactNode;
  hidden?: ReadonlySet<string>;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const { pathname } = useLocation();
  // A new page closes the sheet (a link in the help, the browser's Back).
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on a new path only
  useEffect(() => setOpen(false), [pathname]);
  const control = useMemo(() => ({ open, setOpen, button }), [open]);
  const close = useCallback(() => {
    setOpen(false);
    button.current?.focus();
  }, []);
  return (
    <HelpContext.Provider value={control}>
      <PageHeaderAside.Provider value={<HelpButton />}>{children}</PageHeaderAside.Provider>
      {open
        ? createPortal(
            <HelpSheet pathname={pathname} onClose={close} hidden={hidden} />,
            document.body,
          )
        : null}
    </HelpContext.Provider>
  );
}

/** The «?» beside a page's title. */
export function HelpButton() {
  const { t } = useLingui();
  const control = useContext(HelpContext);
  if (!control) return null;
  return (
    <button
      ref={control.button}
      type="button"
      className="help-button"
      aria-label={t`Help for this page`}
      title={t`Help for this page`}
      aria-haspopup="dialog"
      aria-expanded={control.open}
      data-testid="help-button"
      onClick={() => control.setOpen(!control.open)}
    >
      ?
    </button>
  );
}

type View = { kind: "page"; key: string } | { kind: "index" };

export function HelpSheet({
  pathname,
  onClose,
  hidden = NOTHING_HIDDEN,
}: {
  pathname: string;
  onClose: () => void;
  hidden?: ReadonlySet<string>;
}) {
  const { t, i18n } = useLingui();
  const locale = i18n.locale;
  const here = helpKeyFor(pathname);
  const [view, setView] = useState<View>({ kind: "page", key: here });
  const [query, setQuery] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const searchId = useId();

  useEffect(() => {
    panel.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const show = (next: View) => {
    setView(next);
    setQuery("");
    panel.current?.scrollTo?.({ top: 0 });
  };

  const page = view.kind === "page" ? helpPage(view.key, locale) : null;
  const hits = query.trim() ? searchHelp(query, locale, hidden) : null;
  const title = view.kind === "index" ? t`All help` : (page?.title ?? t`Help`);

  return (
    <div className="help-root">
      <button
        type="button"
        className="help-root__backdrop"
        aria-label={t`Close`}
        tabIndex={-1}
        onClick={onClose}
      />
      <div
        ref={panel}
        tabIndex={-1}
        className="help-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="help-sheet"
      >
        <div className="help-sheet__top">
          <span className="ui-label">
            <Trans>Help</Trans>
          </span>
          <Button size="sm" onClick={onClose}>
            <Trans>Close</Trans>
          </Button>
        </div>
        <label className="ui-visually-hidden" htmlFor={searchId}>
          {t`Search help`}
        </label>
        <Input
          id={searchId}
          type="search"
          className="help-sheet__search"
          placeholder={t`Search help`}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          data-testid="help-search"
        />
        <h2 id={titleId} className="help-sheet__title">
          {title}
        </h2>
        {hits ? (
          hits.length === 0 ? (
            <p className="ui-muted" data-testid="help-results">
              <Trans>Nothing in the help matches “{query}”.</Trans>
            </p>
          ) : (
            <ul className="help-sheet__list" data-testid="help-results">
              {hits.map((hit) => (
                <li key={hit.page.key}>
                  <button
                    type="button"
                    lang={hit.page.locale}
                    onClick={() => show({ kind: "page", key: hit.page.key })}
                  >
                    <strong>{hit.page.title}</strong>
                    <span className="ui-muted">{hit.snippet}</span>
                  </button>
                </li>
              ))}
            </ul>
          )
        ) : view.kind === "index" ? (
          <ul className="help-sheet__list" data-testid="help-index">
            {helpIndex(locale, hidden).map((p) => (
              <li key={p.key}>
                <button
                  type="button"
                  lang={p.locale}
                  onClick={() => show({ kind: "page", key: p.key })}
                >
                  <strong>{p.title}</strong>
                </button>
              </li>
            ))}
          </ul>
        ) : page ? (
          <article
            className="help-sheet__page"
            lang={page.locale}
            data-testid="help-page"
            data-help={page.key}
          >
            <HelpMarkdown source={page.body} onNavigate={onClose} />
            {page.video ? (
              <p>
                <a href={page.video} target="_blank" rel="noreferrer" data-testid="help-video">
                  <Trans>Watch the video</Trans>
                </a>
              </p>
            ) : null}
          </article>
        ) : (
          <p className="ui-muted">
            <Trans>There is no help for this page yet.</Trans>
          </p>
        )}
        <div className="help-sheet__nav">
          {view.kind === "page" && view.key === here && !hits ? null : (
            <Button size="sm" onClick={() => show({ kind: "page", key: here })}>
              <Trans>This page's help</Trans>
            </Button>
          )}
          {view.kind === "index" && !hits ? null : (
            <Button size="sm" onClick={() => show({ kind: "index" })} data-testid="help-all">
              <Trans>All help</Trans>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
