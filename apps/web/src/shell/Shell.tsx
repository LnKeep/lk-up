import { Trans, useLingui } from "@lingui/react/macro";
import {
  AppShell,
  CountBadge,
  Lamp,
  NavIcon,
  type NavIconName,
  PageHeaderCrumbs,
  PageMenu,
  type PageMenuItem,
  PageMenuSink,
  StatusBadge,
} from "@lkup/ui";
import { type ReactNode, useMemo, useState } from "react";
import { Link, Navigate, NavLink, Outlet, useLocation, useNavigate } from "react-router";
import { DocPrefetcher } from "../components/DocPrefetcher.tsx";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import { hiddenHelpKeys } from "../lib/module-routes.ts";
import { useModules } from "../lib/modules.ts";
import { useUnreadCount } from "../lib/notifications.tsx";
import { isNativeShell } from "../lib/server.ts";
import { useSync } from "../sync/context.tsx";
import { useFirstSyncPending } from "../sync/first-sync.ts";
import { useNoSiteAccess, useRole, useViewOnly } from "../sync/replica.ts";
import { Avatar, AvatarMenu } from "./AvatarMenu.tsx";
import { CrumbsProvider, useCrumbChain } from "./crumbs.tsx";
import { FirstSyncWait } from "./FirstSyncWait.tsx";
import { HeaderSearch } from "./HeaderSearch.tsx";
import { HealthReadout, healthLamp, type ServerHealth, useServerHealth } from "./HealthWidget.tsx";
import { HelpFrame } from "./Help.tsx";
import { useKeyboardInset } from "./keyboard.ts";
import { LanguageSwitch } from "./LanguageSwitch.tsx";
import { LocalDueNotes } from "./LocalDueNotes.tsx";
import { LocalNotes } from "./LocalNotes.tsx";
import { ModuleGate } from "./ModuleGate.tsx";
import { useMe } from "./me.ts";
import { NativeConnectGate } from "./NativeConnectGate.tsx";
import { NoSiteAccess } from "./NoSiteAccess.tsx";
import { NotifyBanners } from "./NotifyBanners.tsx";
import { NotifyService } from "./NotifyService.tsx";
import { DEVICE_LINKS, type NavKey, navLayout, sheetGroups, sidebarLinks } from "./nav-layout.ts";
import { previousVisit, useVisitStack } from "./nav-stack.ts";
import { OfflineLocked } from "./OfflineLocked.tsx";
import { PullToSync } from "./PullToSync.tsx";
import { pageWidth } from "./page-width.ts";
import { ancestorsFor, parentFor } from "./parents.ts";
import { backStep, type RailParent, railParent } from "./rail-back.ts";
import { useSignOutFlow } from "./SignOutAction.tsx";
import { StationFrame } from "./StationFrame.tsx";
import { syncWord } from "./sync-word.ts";
import { UnsyncedBadge } from "./UnsyncedBadge.tsx";
import { UpdateRequired } from "./UpdateRequired.tsx";
import { WhatsNewBanner } from "./WhatsNewBanner.tsx";

/**
 * Routes that work without a session: sign-in itself, the emailed password link (contracts §65.1),
 * the return from single sign-on (contracts §120.12), trust, the phone's connect/probe, and What's new and Feature status (contracts §73: no data,
 * only what ships in the app).
 */
export const PUBLIC_PATHS: ReadonlySet<string> = new Set([
  "/sign-in",
  "/sign-in/reset",
  "/sign-in/sso",
  "/trust",
  "/connect",
  "/probe",
  "/whats-new",
  "/features",
]);

/** Routes about the device and the server, not the data: reachable even when the app is too old. */
export const DEVICE_PATHS: ReadonlySet<string> = new Set(["/trust", "/connect", "/probe"]);

/** Reachable while the first sync is still pending: the sync board explains and retries. */
const FIRST_SYNC_PATHS: ReadonlySet<string> = new Set(["/sync"]);

/**
 * The gate in front of the app content (contracts §3; tails §7, §9): an app the server no longer
 * accepts shows "Update required"; without a session everything but the public routes shows
 * `/sign-in`; a device locked by the offline limit shows "Sign in online to continue"; a device
 * that has never received the plant's data shows "Waiting for the first sync…" (contracts §45); a
 * person whose last membership is gone shows "No access to any site" (contracts §127.3).
 */
export function RequireSession({ children }: { children: ReactNode }) {
  const sync = useSync();
  const location = useLocation();
  const firstSyncPending = useFirstSyncPending();
  const noSiteAccess = useNoSiteAccess();
  if (sync.updateRequired && !DEVICE_PATHS.has(location.pathname)) {
    return <UpdateRequired minClientVersion={sync.updateRequired.min_client_version} />;
  }
  if (PUBLIC_PATHS.has(location.pathname)) return children;
  if (!sync.ready) {
    return sync.error ? (
      <p className="shell-note shell-note--stop" role="alert">
        <Trans>The local database could not be opened: {sync.error}</Trans>
      </p>
    ) : (
      <OpeningDatabase />
    );
  }
  // Contracts §90: a station signs people in on its own screen.
  if (!sync.signedIn) return <Navigate to={sync.stationDevice ? "/station" : "/sign-in"} replace />;
  if (sync.locked) return <OfflineLocked />;
  if (firstSyncPending && !FIRST_SYNC_PATHS.has(location.pathname)) return <FirstSyncWait />;
  // Contracts §127.3: a person with no site left reads nothing but their own row; the Sync board
  // stays reachable (a refused change waits there). A station signs people in on its own screen.
  if (noSiteAccess && !sync.station && !FIRST_SYNC_PATHS.has(location.pathname)) {
    return <NoSiteAccess />;
  }
  return children;
}

/**
 * The brand. With `health` (the signed-in shell) its lamp is the server's: green only while the
 * server answers, the same as the footer readout; without it the lamp is plain decoration, unlit.
 */
export function Brand({ health }: { health?: ServerHealth } = {}) {
  const lamp = health ? healthLamp(health.shown) : { state: "run" as const, lit: false };
  return (
    <Link to="/" className="brand" aria-label="LineKeeper Up">
      <Lamp state={lamp.state} lit={lamp.lit} data-testid="brand-lamp" />
      <span className="brand__name">LineKeeper Up</span>
      {/* The PWA short name; the full name does not fit beside the rail actions on a phone. */}
      <span className="brand__name brand__name--short" aria-hidden="true">
        LK Up
      </span>
      <span className="brand__by">
        <Trans>by LineKeeper</Trans>
      </span>
    </Link>
  );
}

/**
 * The signed-in frame (docs/DESIGN_NAV.md, decided 2026-09-26; the rail and the sheet by contracts
 * §182, owner 2026-10-25). Phone: the role's bar — two tabs, the raised Scan in the middle, one
 * more tab — and More with the rest in groups (Work, Plant, Me) under the person's head. Desktop:
 * every screen in the sidebar in the role's order, the device and personal links under a hairline.
 * Signed out, only the public screens stay reachable (connect on the phone, trust on the web,
 * report).
 *
 * The top rail: the brand (on a phone «‹ Parent» below a main screen), the search field in the
 * middle from 900 px, the "N unsynced" link to the Sync page while anything waits, the bell with
 * the unread count (contracts §25) and, on a phone, search and the page's «⋯»; on a desktop the
 * avatar menu holds the person's own things and Sign out. The shell also follows the on-screen
 * keyboard (`useKeyboardInset`) so a form's actions can be brought above it.
 */
export function Shell() {
  const sync = useSync();
  // Contracts §90.2: a person signed in on a station gets the station's simplified frame.
  // Contracts §182.2: the pages' ancestors (`useCrumbs`) live in the frame.
  return (
    <CrumbsProvider>
      {sync.signedIn && sync.station ? <StationFrame /> : <FullShell />}
    </CrumbsProvider>
  );
}

function FullShell() {
  const { t, i18n } = useLingui();
  useKeyboardInset();
  const sync = useSync();
  const role = useRole();
  // Contracts §68.1: a viewer everywhere sees «View only» beside Sign out.
  const viewOnly = useViewOnly();
  const signedIn = sync.signedIn;
  const unread = useUnreadCount();
  // Contracts §182.5: the bell is named with its count, «Notifications, 3 unread».
  const bellLabel = unread > 0 ? t`Notifications, ${unread} unread` : t`Notifications`;
  const me = useMe();
  // Contracts §182.6: one Sign out for the avatar menu and the sheet, its dialog outside both.
  const signOut = useSignOutFlow();
  const links = useNavLinks();
  // Contracts §45, §95.1: a module turned off for the organization leaves the sidebar and More.
  const modules = useModules();
  const layout = navLayout(role, modules);
  // Contracts §73.3: the server's version from the footer's readout, for the update banner.
  const [serverVersion, setServerVersion] = useState<string | null>(null);
  // Contracts §182.7: the open page's «⋯» items, handed over by its `PageHeader`; the rail shows
  // them below 900 px (`rail-menu`).
  const [pageMenu, setPageMenu] = useState<readonly PageMenuItem[] | null>(null);
  const menuLabel = t`More actions`;
  const menuSink = useMemo(() => ({ set: setPageMenu, label: menuLabel }), [menuLabel]);
  // Contracts §182.2, §182.4: the open page's ancestors — the ones the page named (`useCrumbs`),
  // else the route map's — above its title from 900 px; Home never shows, nothing left no line.
  const location = useLocation();
  const navigate = useNavigate();
  const pageCrumbs = useCrumbChain();
  const breadcrumbLabel = t`Breadcrumb`;
  const { pathname } = location;
  const headerCrumbs = useMemo(() => {
    const ancestors =
      pageCrumbs && pageCrumbs.length > 0
        ? pageCrumbs
        : ancestorsFor(pathname).map((a) => ({ label: i18n._(a.title), to: a.to }));
    return ancestors.length > 0
      ? {
          label: breadcrumbLabel,
          links: ancestors.map((crumb, i) => ({
            key: `${i}:${crumb.to}`,
            node: <Link to={crumb.to}>{crumb.label}</Link>,
          })),
        }
      : null;
  }, [pageCrumbs, pathname, breadcrumbLabel, i18n]);

  const link = (key: NavKey) => <NavEntry key={key} item={links[key]} />;
  const tab = (key: NavKey) => <NavEntry key={key} item={links[key]} short />;
  // Contracts §182.3: below 900 px the rail's left is the brand on a root screen, else «‹ Parent».
  const [moreOpen, setMoreOpen] = useState(false);
  const stack = useVisitStack();
  const roots = new Set<string>(["/", links.scan.to, ...layout.bar.map((key) => links[key].to)]);
  const morePaths = new Set<string>([
    "/trust",
    "/connect",
    ...[...layout.more, ...DEVICE_LINKS].map((key) => links[key].to),
  ]);
  const mappedParent = parentFor(pathname);
  const parent = signedIn
    ? railParent({
        pathname,
        search: location.search,
        roots,
        morePaths,
        crumbs: pageCrumbs,
        mapped:
          mappedParent === null
            ? null
            : mappedParent.kind === "back"
              ? mappedParent
              : { kind: "to", label: i18n._(mappedParent.title), to: mappedParent.to },
        homeLabel: t`Home`,
      })
    : null;
  const goBack = (from: RailParent) => {
    const step = backStep(from, previousVisit(stack));
    if (step === "sheet") setMoreOpen(true);
    else if (step === "history") navigate(-1);
    else navigate(step.to);
  };
  const backLabel =
    parent === null
      ? ""
      : parent.kind === "more"
        ? t`More`
        : parent.kind === "to"
          ? parent.label
          : t`Back`;
  // One health poll for the brand's lamp and the footer readout.
  const health = useServerHealth();
  // Connect (the phone app picks its server on /connect, plan 5.3) or Trust this server (a browser).
  const serverLink = isNativeShell() ? (
    <NavLink to="/connect">
      <NavIcon name="trust" />
      <span>
        <Trans>Connect</Trans>
      </span>
    </NavLink>
  ) : (
    <NavLink to="/trust">
      <NavIcon name="trust" />
      <span>
        <Trans>Trust this server</Trans>
      </span>
    </NavLink>
  );
  const deviceLinks = (
    <>
      {signedIn ? DEVICE_LINKS.map(link) : null}
      {serverLink}
      {signedIn ? null : (
        // Signed out, the public page takes the report (contracts §22).
        <Link to="/report">
          <NavIcon name="report" />
          <span>
            <Trans>Report a problem</Trans>
          </span>
        </Link>
      )}
    </>
  );
  // Contracts §182.6: the More sheet in groups — Work and Plant from the role's layout, then Me.
  const groups = sheetGroups(role, modules);
  const group = (label: string, keys: readonly NavKey[]) =>
    keys.length === 0 ? null : (
      <section className="ui-shell__sheet-group" key={label}>
        <h3 className="ui-shell__sheet-group-label">{label}</h3>
        <div className="ui-shell__sheet-grid">{keys.map(link)}</div>
      </section>
    );
  const closeSheetThen = (action: () => void) => () => {
    setMoreOpen(false);
    action();
  };
  const sheetHeadLine = viewOnly
    ? [me.roleWord, t`View only`, me.site].filter(Boolean).join(" · ")
    : me.name
      ? me.detail
      : me.site;
  const sheetGroupsNav = signedIn ? (
    <>
      {group(t`Work`, groups.work)}
      {group(t`Plant`, groups.plant)}
      <section className="ui-shell__sheet-group">
        <h3 className="ui-shell__sheet-group-label">{t`Me`}</h3>
        <div className="ui-shell__sheet-grid">
          {link("settings")}
          {serverLink}
          <NavLink to="/sync" className="ui-shell__sheet-wide" data-testid="sheet-sync">
            <NavIcon name="sync" />
            <span>{links.sync.label}</span>
            <small className="ui-shell__sheet-value">{syncWord(sync.state, i18n.locale)}</small>
          </NavLink>
          {/* Contracts §137.5: on a phone the language lives here, not in the rail. */}
          <div className="ui-shell__sheet-lang ui-shell__sheet-wide" data-testid="sheet-language">
            <span className="ui-shell__sheet-lang-label">{t`Language`}</span>
            <LanguageSwitch />
          </div>
        </div>
        <hr className="ui-shell__sheet-rule" />
        <button
          type="button"
          className="ui-shell__sheet-out"
          data-testid="sheet-sign-out"
          disabled={signOut.busy}
          onClick={closeSheetThen(signOut.request)}
        >
          <NavIcon name="sign-out" />
          <span>{t`Sign out`}</span>
        </button>
      </section>
    </>
  ) : (
    deviceLinks
  );

  return (
    <AppShell
      brand={<Brand health={health} />}
      navLabel={t`Main navigation`}
      secondaryNavLabel={t`More options`}
      moreLabel={t`More`}
      moreOpen={moreOpen}
      onMoreOpenChange={setMoreOpen}
      back={
        parent === null ? undefined : (
          <button
            type="button"
            className="rail-back"
            data-testid="rail-back"
            aria-label={parent.kind === "back" ? backLabel : t`Back to ${backLabel}`}
            onClick={() => goBack(parent)}
          >
            <NavIcon name="back" />
            <span className="rail-back__label">{backLabel}</span>
          </button>
        )
      }
      closeLabel={t`Close`}
      skipLabel={t`Skip to content`}
      nav={signedIn ? sidebarLinks(role, modules).map(link) : undefined}
      secondaryNav={deviceLinks}
      tabs={
        signedIn ? (
          <>
            {tab(layout.bar[0])}
            {tab(layout.bar[1])}
            <NavLink to="/scan" className="ui-shell__tab-scan" data-testid="tab-scan">
              <span className="ui-shell__scan-disc">
                <NavIcon name="scan" />
              </span>
              <span>{links.scan.label}</span>
            </NavLink>
            {tab(layout.bar[3])}
          </>
        ) : undefined
      }
      moreNav={sheetGroupsNav}
      sheetHead={
        signedIn ? (
          <span className="sheet-me">
            <Avatar me={me} />
            <span className="sheet-me__text">
              <b>{me.name ?? me.roleWord ?? t`Account`}</b>
              {sheetHeadLine ? <small>{sheetHeadLine}</small> : null}
            </span>
          </span>
        ) : undefined
      }
      search={signedIn ? <HeaderSearch /> : undefined}
      actions={
        signedIn ? (
          <>
            {viewOnly ? (
              <StatusBadge tone="neutral" className="shell-view-only" data-testid="view-only">
                {t`View only`}
              </StatusBadge>
            ) : null}
            <UnsyncedBadge />
            <Link
              to="/search"
              className="rail-icon rail-search"
              data-testid="rail-search"
              aria-label={links.search.label}
            >
              <NavIcon name="search" />
            </Link>
            <Link
              to="/notifications"
              className="rail-icon"
              data-testid="rail-bell"
              aria-label={bellLabel}
            >
              <NavIcon name="notifications" />
              <CountBadge count={unread} className="rail-icon__badge" />
            </Link>
            <AvatarMenu onSignOut={signOut.request} />
            {pageMenu && pageMenu.length > 0 ? (
              <PageMenu
                items={pageMenu}
                label={menuLabel}
                testId="rail-menu"
                className="shell-rail-menu"
              />
            ) : null}
            {signOut.dialog}
          </>
        ) : (
          <LanguageSwitch />
        )
      }
      footer={<HealthReadout health={health} onVersion={setServerVersion} />}
      width={pageWidth(pathname) === "narrow" ? "narrow" : undefined}
    >
      <NativeConnectGate />
      {/* Contracts §187: a pull from the top of Home and the lists runs Sync now (touch screens, below 900 px). */}
      <PullToSync />
      {/* Contracts §27: pinned documents are kept on this device while signed in. */}
      {signedIn ? <DocPrefetcher /> : null}
      {/* Contracts §139.5: local notifications after a background round (the phone app). */}
      {signedIn ? <LocalNotes /> : null}
      {/* Contracts §176: reminders for the work orders and PM dates ahead, scheduled on the phone. */}
      {signedIn ? <LocalDueNotes /> : null}
      {/* Contracts §175: the open app shows a notification at once — the stream, the banners, the bell. */}
      {signedIn && !sync.locked ? <NotifyBanners key={sync.personId ?? ""} /> : null}
      {/* Contracts §178: on an Android phone, the service that holds the stream while the app is closed. */}
      {signedIn ? <NotifyService /> : null}
      {signedIn ? <WhatsNewBanner version={serverVersion} /> : null}
      {/* Contracts §93: the «?» in every page header and its help sheet. */}
      {/* Contracts §95.1: the help of a module turned off leaves All help and the search. */}
      <HelpFrame hidden={hiddenHelpKeys(modules)}>
        <PageMenuSink.Provider value={menuSink}>
          <PageHeaderCrumbs.Provider value={headerCrumbs}>
            <RequireSession>
              {/* Contracts §95.1: a page of a module turned off says so instead of opening. */}
              <ModuleGate>
                <Outlet />
              </ModuleGate>
            </RequireSession>
          </PageHeaderCrumbs.Provider>
        </PageMenuSink.Provider>
      </HelpFrame>
    </AppShell>
  );
}

interface NavItem {
  to: string;
  icon: NavIconName;
  label: string;
  /** The word under the icon in the phone bar, where a slot is a fifth of the screen. */
  short?: string;
  /** Active only on this exact path (Home; `/requests` would match `/requests/new` otherwise). */
  end?: boolean;
}

/** One link of the bar (`short`), the sheet or the sidebar. */
function NavEntry({ item, short = false }: { item: NavItem; short?: boolean }) {
  const word = short && item.short ? item.short : item.label;
  return (
    <NavLink to={item.to} end={item.end} aria-label={word === item.label ? undefined : item.label}>
      <NavIcon name={item.icon} />
      <span>{word}</span>
    </NavLink>
  );
}

/** Where each screen of the layout leads, with its words. */
function useNavLinks(): Record<NavKey | "search", NavItem> {
  const { t } = useLingui();
  return {
    home: { to: "/", icon: "home", label: t`Home`, end: true },
    "work-orders": { to: "/work-orders", icon: "work-orders", label: t`Work orders` },
    calendar: { to: "/calendar", icon: "calendar", label: t`Calendar` },
    requests: { to: "/requests", icon: "requests", label: t`Requests`, end: true },
    "my-requests": { to: "/requests", icon: "requests", label: t`My requests`, end: true },
    // In the app the report goes through the replica, with the asset when scanned (contracts §22).
    report: {
      to: "/requests/new",
      icon: "report",
      label: t`Report a problem`,
      short: t({ message: "Report", context: "tab: report a problem" }),
    },
    scan: { to: "/scan", icon: "scan", label: t`Scan` },
    assets: { to: "/assets", icon: "assets", label: t`Assets` },
    documents: { to: "/documents", icon: "documents", label: t`Documents` },
    pm: { to: "/pm", icon: "pm", label: t`PM` },
    procedures: { to: "/procedures", icon: "procedures", label: t`Procedures` },
    parts: { to: "/parts", icon: "parts", label: t`Parts` },
    tools: { to: "/tools", icon: "tools", label: t`Tools` },
    reports: { to: "/reports", icon: "reports", label: t`Reports` },
    search: { to: "/search", icon: "search", label: t`Search` },
    people: { to: "/settings/people", icon: "people", label: t`People` },
    sync: { to: "/sync", icon: "sync", label: t`Sync` },
    settings: { to: "/settings", icon: "settings", label: t`Settings` },
  };
}
