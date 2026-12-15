import { createContext, type ReactNode, useContext, useEffect, useRef } from "react";
import { cx } from "../cx.ts";
import { PageMenu, type PageMenuItem } from "./PageMenu.tsx";
import "./PageHeader.css";

export interface PageHeaderProps {
  title: ReactNode;
  /**
   * What the last crumb of a desktop's breadcrumb line says, when it differs from the title («WO-122»
   * for a work order titled «Replace the seal»); the title otherwise (contracts §182.4).
   */
  crumbTitle?: ReactNode;
  /** Board label shown under the title (never above it). */
  label?: ReactNode;
  description?: ReactNode;
  /**
   * The description is an instruction the screen needs (contracts §138.1): shown on a phone too.
   * Without it a phone hides the description — the «?» keeps the help one tap away.
   */
  essential?: boolean;
  /**
   * Buttons on the right. Below 900 px this slot is the header's primary button alone, marked
   * `header-primary` (contracts §186.1).
   */
  actions?: ReactNode;
  /**
   * The page's other buttons: rendered after `actions` from 900 px, hidden below (contracts §186.1;
   * on a phone they are rows of the page's «⋯»).
   */
  wideActions?: ReactNode;
  /**
   * The page's «⋯» menu (contracts §182.7). From 900 px the header shows it after `actions`, without
   * the `narrowOnly` items; below 900 px the app's rail shows all of them.
   */
  menu?: readonly PageMenuItem[];
  className?: string;
}

/**
 * What every page header shows beside its title, given once by the app's frame (contracts §93:
 * the «?» help button). Nothing outside a provider, so a page rendered alone stays as it was.
 */
export const PageHeaderAside = createContext<ReactNode>(null);

/** One ancestor of the breadcrumb line: a link the frame has already built (the package has no router). */
export interface PageHeaderCrumbLink {
  key: string;
  node: ReactNode;
}

export interface PageHeaderCrumbsValue {
  /** Accessible name of the breadcrumb landmark (translated by the frame). */
  label: string;
  /** The ancestors, root first; the page itself is the header's own title (contracts §182.4). */
  links: readonly PageHeaderCrumbLink[];
}

/**
 * The ancestors of the open page, given by the app's frame (contracts §182.4). From 900 px the
 * header draws them above the title; nothing in a provider-less render and none for a page at the
 * top of a sidebar entry.
 */
export const PageHeaderCrumbs = createContext<PageHeaderCrumbsValue | null>(null);

export interface PageMenuSinkValue {
  /** Takes the page's menu (null when the header goes away); the rail shows it below 900 px. */
  set(items: readonly PageMenuItem[] | null): void;
  /** The «⋯» button's accessible name, translated by the frame. */
  label: string;
}

/**
 * Where a header hands its menu items to the app's rail (contracts §182.7). Nothing in a
 * provider-less render: the header's own «⋯» is then the only one.
 */
export const PageMenuSink = createContext<PageMenuSinkValue | null>(null);

const MENU_LABEL = "More actions";

/** The fields of an item that change what the menu shows; the handlers are read at call time. */
type MenuRow = [
  key: string,
  label: string,
  disabled: boolean,
  destructive: boolean,
  narrowOnly: boolean,
  testId: string | null,
];

function menuSignature(menu: readonly PageMenuItem[] | undefined): string | null {
  if (!menu || menu.length === 0) return null;
  return JSON.stringify(
    menu.map(
      (item): MenuRow => [
        item.key,
        item.label,
        item.disabled === true,
        item.destructive === true,
        item.narrowOnly === true,
        item.testId ?? null,
      ],
    ),
  );
}

/**
 * Hands the menu to the frame by a signature of keys, labels and flags, so a page that builds a
 * new array on every render does not make the frame render again; the latest `onSelect` is read
 * from a ref when a row is chosen. Cleared when the header unmounts.
 */
function useMenuSink(menu: readonly PageMenuItem[] | undefined): void {
  const set = useContext(PageMenuSink)?.set;
  const latest = useRef(menu);
  latest.current = menu;
  const signature = menuSignature(menu);
  useEffect(() => {
    if (!set || signature === null) return;
    const rows = JSON.parse(signature) as MenuRow[];
    set(
      rows.map(([key, label, disabled, destructive, narrowOnly, testId]) => ({
        key,
        label,
        ...(disabled ? { disabled } : {}),
        ...(destructive ? { destructive } : {}),
        ...(narrowOnly ? { narrowOnly } : {}),
        ...(testId !== null ? { testId } : {}),
        onSelect: () => latest.current?.find((item) => item.key === key)?.onSelect(),
      })),
    );
    return () => set(null);
  }, [set, signature]);
}

/** The head of a screen: h1, an optional board label below it, a one-line description, actions. */
export function PageHeader({
  title,
  crumbTitle,
  label,
  description,
  essential = false,
  actions,
  wideActions,
  menu,
  className,
}: PageHeaderProps) {
  const aside = useContext(PageHeaderAside);
  const crumbs = useContext(PageHeaderCrumbs);
  const sink = useContext(PageMenuSink);
  useMenuSink(menu);
  const ownMenu = menu?.filter((item) => !item.narrowOnly) ?? [];
  const hasActions = actions || wideActions || ownMenu.length > 0;
  return (
    <header className={cx("ui-page-header", className)}>
      <div className="ui-page-header__text">
        {crumbs && crumbs.links.length > 0 ? (
          <nav className="ui-page-header__crumbs" aria-label={crumbs.label}>
            <ol>
              {crumbs.links.map((link) => (
                <li key={link.key}>{link.node}</li>
              ))}
              <li>
                <span aria-current="page">{crumbTitle ?? title}</span>
              </li>
            </ol>
          </nav>
        ) : null}
        {aside ? (
          <div className="ui-page-header__title-row">
            <h1 className="ui-page-header__title">{title}</h1>
            {aside}
          </div>
        ) : (
          <h1 className="ui-page-header__title">{title}</h1>
        )}
        {label ? <span className="ui-label ui-label--square">{label}</span> : null}
        {description ? (
          <p className={cx("ui-page-header__desc", essential && "ui-page-header__desc--essential")}>
            {description}
          </p>
        ) : null}
      </div>
      {hasActions ? (
        <div className={cx("ui-page-header__actions", !actions && "ui-page-header__actions--menu")}>
          {actions ? (
            <div className="ui-page-header__primary" data-testid="header-primary">
              {actions}
            </div>
          ) : null}
          {wideActions ? <div className="ui-page-header__wide">{wideActions}</div> : null}
          {ownMenu.length > 0 ? (
            <PageMenu
              items={ownMenu}
              label={sink?.label ?? MENU_LABEL}
              testId="page-menu"
              className="ui-page-header__menu"
            />
          ) : null}
        </div>
      ) : null}
    </header>
  );
}
