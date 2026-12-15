// `/settings` (plan 4.2, 5.3, 5.5, 5.8, 5.11; contracts §185): the person's own settings as rows with
// their current values — everyone, and the whole page below manager — and, for a manager or an
// administrator, the plant's pages in groups (Plant, People, Work, Notifications, Server) above them
// with a search over every row. A module turned off hides its row (contracts §95.1); a manager sees
// what the read matrix lets them read (the organization and the people of their sites).

import { Trans, useLingui } from "@lingui/react/macro";
import { Input, PageHeader, StatusBadge } from "@lkup/ui";
import { type ReactNode, useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { SetupContinueNote } from "../components/SetupContinueNote.tsx";
import { useAdminApi } from "../lib/admin.ts";
import { useModules } from "../lib/modules.ts";
import { useNotifySwitches } from "../lib/notify-alert.ts";
import { isNativeShell } from "../lib/server.ts";
import { useAppearance } from "../lib/theme.ts";
import { CLIENT_VERSION } from "../lib/version.ts";
import { LanguageSwitch } from "../shell/LanguageSwitch.tsx";
import { useMe } from "../shell/me.ts";
import { syncWord } from "../shell/sync-word.ts";
import { useSync } from "../sync/context.tsx";
import { useLive, useRole } from "../sync/replica.ts";
import { THEME_NAMES } from "./settings/AppearancePage.tsx";
import { SettingsRow } from "./settings/SettingsRow.tsx";
import { atLeast } from "./settings/shared.tsx";
import "./settings/settings-hub.css";

/** One row of the list; `control` stands in for the link where the row holds a control. */
interface RowDef {
  key: string;
  to?: string;
  title: string;
  description: string;
  value?: ReactNode;
  testId?: string;
  control?: ReactNode;
}

interface GroupDef {
  key: string;
  label: string;
  rows: RowDef[];
}

/** Lower case without accents, so «configuracion» finds «Configuración». */
function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

function present(rows: readonly (RowDef | false)[]): RowDef[] {
  return rows.filter((row): row is RowDef => row !== false);
}

function RowList({ rows }: { rows: readonly RowDef[] }) {
  return (
    <div className="settings-group__rows">
      {rows.map((row) => (
        <SettingsRow
          key={row.key}
          to={row.to}
          title={row.title}
          description={row.description}
          value={row.value}
          testId={row.testId}
        >
          {row.control}
        </SettingsRow>
      ))}
    </div>
  );
}

function Group({ group, labelled = true }: { group: GroupDef; labelled?: boolean }) {
  const labelId = `settings-group-${group.key}`;
  return (
    <section
      className="settings-group"
      aria-labelledby={labelled ? labelId : undefined}
      data-testid={`settings-group-${group.key}`}
    >
      {labelled ? (
        <h2 id={labelId} className="settings-group__label">
          {group.label}
        </h2>
      ) : null}
      <RowList rows={group.rows} />
    </section>
  );
}

export function SettingsPage() {
  const { t, i18n } = useLingui();
  const role = useRole();
  const sync = useSync();
  const me = useMe();
  const org = useLive("org")[0];
  const admin = role === "admin";
  const manager = atLeast(role, "manager");
  const waiting = usePendingDeviceCount(admin);
  // Contracts §95.1: a module turned off takes its Settings row with it.
  const modules = useModules();
  const [switches] = useNotifySwitches();
  const [appearance] = useAppearance();
  const [params, setParams] = useSearchParams();
  // The box shows the text just typed until the router has applied it (the URL is the state, as in
  // the lists, contracts §56): a fast typist loses no letters.
  const urlQuery = params.get("q") ?? "";
  const [asked, setAsked] = useState<{ from: string; text: string } | null>(null);
  const search = asked !== null && asked.from === urlQuery ? asked.text : urlQuery;
  const query = search.trim();
  const needle = manager ? fold(query) : "";
  // The first-run setup is not finished (the Dashboard's rule, contracts §45).
  const setupOpen = admin && org !== undefined && org.fields.setup_completed_at == null;

  /** Writes the text into `?q=`, replacing the entry: Back from a row finds the list filtered. */
  function changeSearch(next: string): void {
    setAsked({ from: urlQuery, text: next });
    const nextParams = new URLSearchParams(params);
    if (next.trim() === "") nextParams.delete("q");
    else nextParams.set("q", next);
    setParams(nextParams, { replace: true, flushSync: true });
  }

  const shows = (row: RowDef): boolean =>
    needle === "" || fold(row.title).includes(needle) || fold(row.description).includes(needle);

  const plant: GroupDef = {
    key: "plant",
    label: t`Plant`,
    rows: present([
      {
        key: "organization",
        to: "/settings/organization",
        title: t`Organization`,
        description: t`Name, currency, numbering; the sites people belong to.`,
      },
      {
        key: "modules",
        to: "/settings/modules",
        title: t`Modules`,
        description: t`What this plant uses: PM, parts, documents and more.`,
      },
      {
        key: "categories",
        to: "/settings/categories",
        title: t`Categories`,
        description: t`Your own groups for assets and work orders.`,
      },
      {
        key: "failure-codes",
        to: "/settings/failure-codes",
        title: t`Failure codes`,
        description: t`Problem, cause and action codes for finished work orders.`,
      },
      {
        key: "downtime-reasons",
        to: "/settings/downtime-reasons",
        title: t`Downtime reasons`,
        description: t`Why a machine stood still: your own reasons beside the built-in.`,
      },
      admin && {
        key: "custom-fields",
        to: "/settings/custom-fields",
        title: t`Custom fields`,
        description: t`Your own fields on assets, work orders and requests.`,
      },
      modules.asset_templates && {
        key: "asset-templates",
        to: "/settings/asset-templates",
        title: t`Asset templates`,
        description: t`Machines you add again and again, with their PM and parts.`,
      },
      {
        key: "budgets",
        to: "/settings/budgets",
        title: t`GL codes and budgets`,
        description: t`The accounting codes costs are booked to; a budget per site and year.`,
      },
      // Contracts §135.5: the look of every PDF.
      {
        key: "documents",
        to: "/settings/documents",
        title: t`Document theme`,
        description: t`The look of the PDFs: a preset, the colours, the font.`,
      },
    ]),
  };
  const people: GroupDef = {
    key: "people",
    label: t`People`,
    rows: present([
      {
        key: "people",
        to: "/settings/people",
        title: t`People`,
        description: t`Roles per site, passwords and PINs, devices, invites.`,
      },
      admin && {
        key: "roles",
        to: "/settings/roles",
        title: t`Roles`,
        description: t`The built-in roles, and your own: a base role with some things taken away.`,
      },
      modules.teams && {
        key: "teams",
        to: "/settings/teams",
        title: t`Teams`,
        description: t`Groups of people a work order can be assigned to.`,
      },
      modules.certifications && {
        key: "skills",
        to: "/settings/skills",
        title: t`Skills`,
        description: t`What people are certified for and what work may require.`,
      },
      modules.shifts && {
        key: "shifts",
        to: "/settings/shifts",
        title: t`Shifts`,
        description: t`When people work: shifts and who is on which.`,
      },
    ]),
  };
  const work: GroupDef = {
    key: "work",
    label: t`Work`,
    rows: present([
      {
        key: "templates",
        to: "/settings/templates",
        title: t`Templates`,
        description: t`Work orders you make again and again, ready to start from.`,
      },
      {
        key: "hold-reasons",
        to: "/settings/hold-reasons",
        title: t`Hold reasons`,
        description: t`Why a work order waits: your own reasons beside the built-in.`,
      },
      modules.parts && {
        key: "storerooms",
        to: "/settings/storerooms",
        title: t`Storerooms`,
        description: t`Where parts are kept at each site; transfers between them.`,
      },
      modules.vendors && {
        key: "vendors",
        to: "/settings/vendors",
        title: t`Vendors`,
        description: t`Who sells and services your machines and parts; contacts.`,
      },
      // Contracts §119.19: rules that route requests, assign work and escalate what waits.
      {
        key: "automations",
        to: "/settings/automations",
        title: t`Automations`,
        description: t`Rules that route requests, assign work and escalate what waits.`,
      },
      {
        key: "report-schedules",
        to: "/settings/report-schedules",
        title: t`Scheduled reports`,
        description: t`Saved reports sent by email every week or month.`,
      },
    ]),
  };
  const notifications: GroupDef = {
    key: "notifications",
    label: t`Notifications`,
    rows: present([
      admin && {
        key: "notifications",
        to: "/settings/notifications",
        title: t`Notifications`,
        description: t`Telegram, email and the push relay for notifications outside the app.`,
      },
      admin && {
        key: "mail-templates",
        to: "/settings/mail-templates",
        title: t`Mail templates`,
        description: t`The subject and opening words of each email, per language.`,
      },
      admin && {
        key: "webhooks",
        to: "/settings/webhooks",
        title: t`Webhooks`,
        description: t`Send events to your ERP, Slack or Teams.`,
      },
    ]),
  };
  const server: GroupDef = {
    key: "server",
    label: t`Server`,
    rows: present([
      admin && {
        key: "server",
        to: "/settings/server",
        title: t`Server`,
        description: t`Version, addresses, journal, backups and restore, updates.`,
      },
      admin && {
        key: "devices",
        to: "/settings/devices",
        title: t`Devices`,
        description: t`Paired phones and browsers; revoke or forget one.`,
        // Contracts §26: the requests for access waiting for an administrator.
        value:
          waiting > 0 ? (
            <StatusBadge tone="warn" data-testid="pending-devices-count">
              {t`${waiting} waiting`}
            </StatusBadge>
          ) : undefined,
      },
      admin && {
        key: "security",
        to: "/settings/security",
        title: t`Security`,
        description: t`Password and session policy; the audit log.`,
      },
      // Contracts §115.4: tokens for other programs — admins.
      admin && {
        key: "api",
        to: "/settings/api",
        title: t`API`,
        description: t`Tokens for other programs: the REST API.`,
      },
      // Contracts §120.13: single sign-on with the company's accounts — admins.
      admin && {
        key: "sign-in",
        to: "/settings/sign-in",
        title: t`Sign-in`,
        description: t`Single sign-on with your company accounts.`,
      },
      // Contracts §146.1: LineKeeper On devices connected to machines — admins.
      admin && {
        key: "lk-devices",
        to: "/settings/lk-devices",
        title: t`LineKeeper devices`,
        description: t`LineKeeper On devices that send machine stops here.`,
      },
      {
        key: "electronic-records",
        to: "/settings/electronic-records",
        title: t`Electronic records`,
        description: t`21 CFR Part 11 ready: reasons for changes, password signatures, audit.`,
      },
      {
        key: "export",
        to: "/settings/export",
        title: t`Export`,
        description: t`Assets, work orders, requests and downtime as CSV or JSON.`,
      },
    ]),
  };
  const mine: GroupDef = {
    key: "me",
    label: t`Me`,
    rows: present([
      {
        key: "my-notifications",
        to: "/settings/my-notifications",
        title: t`My notifications`,
        description: t`Banners and sound on this device, Telegram, email and your calendar link.`,
        value: switches.banners ? t`Banners on` : t`Banners off`,
      },
      {
        key: "appearance",
        to: "/settings/appearance",
        title: t`Appearance`,
        description: t`Theme and color-blind lamps on this device.`,
        value: t(THEME_NAMES[appearance.theme]),
      },
      {
        key: "language",
        title: t`Language`,
        description: t`English or Spanish on this device.`,
        testId: "settings-language",
        control: <LanguageSwitch />,
      },
      // Contracts §121.12: two-step sign-in and recovery codes, for a role that has a password.
      role !== null &&
        role !== "operator" && {
          key: "my-security",
          to: "/settings/my-security",
          title: t`Sign-in security`,
          description: t`Two-step sign-in, passkeys and recovery codes.`,
          testId: "settings-my-security-link",
        },
      // Contracts §87: the person's own certificates.
      role !== null &&
        Boolean(sync.personId) &&
        modules.certifications && {
          key: "my-certificates",
          to: `/certificates/${sync.personId}`,
          title: t`My certificates`,
          description: t`Your certifications and when they expire.`,
          testId: "settings-my-certificates",
        },
      {
        key: "sync",
        to: "/sync",
        title: t`Sync`,
        description: t`What waits to be sent and when this device last synced.`,
        value: syncWord(sync.state, i18n.locale),
      },
      // Contracts §73: versions, What's new and Feature status.
      {
        key: "about",
        to: "/settings/about",
        title: t`About`,
        description: t`Versions, what is new and what each feature does.`,
        value: CLIENT_VERSION,
        testId: "settings-about-link",
      },
      isNativeShell() && {
        key: "connect",
        to: "/connect",
        title: t`Connect`,
        description: t`The server this phone works with.`,
      },
    ]),
  };

  const adminGroups = manager
    ? [plant, people, work, notifications, server]
        .map((group) => ({ ...group, rows: group.rows.filter(shows) }))
        .filter((group) => group.rows.length > 0)
    : [];
  const meGroup = { ...mine, rows: mine.rows.filter(shows) };
  const nothing = needle !== "" && adminGroups.length === 0 && meGroup.rows.length === 0;

  return (
    <>
      <PageHeader
        title={t`Settings`}
        label={me.label ?? undefined}
        description={
          manager ? t`Plant, people and roles, devices, security, backups and updates.` : undefined
        }
      />
      {setupOpen ? (
        <section className="settings-setup" data-testid="settings-setup">
          <h2 className="settings-setup__title">
            <Trans>Finish the setup</Trans>
          </h2>
          <p className="settings-setup__text">
            <SetupContinueNote />
          </p>
        </section>
      ) : null}
      {manager ? (
        <div className="settings-search">
          <Input
            type="search"
            aria-label={t`Search settings`}
            placeholder={t`Search settings`}
            value={search}
            autoComplete="off"
            onChange={(e) => changeSearch(e.target.value)}
            data-testid="settings-search"
          />
        </div>
      ) : null}
      {nothing ? (
        <p className="ui-muted" role="status" data-testid="settings-search-empty">
          {t`No setting matches “${query}”.`}
        </p>
      ) : (
        <div className={manager ? "settings-groups" : "settings-groups settings-groups--me"}>
          {adminGroups.length > 0 ? (
            <nav className="settings-hub" aria-label={t`Administration`}>
              {adminGroups.map((group) => (
                <Group key={group.key} group={group} />
              ))}
            </nav>
          ) : null}
          {meGroup.rows.length > 0 ? (
            <nav className="settings-me" aria-label={t`Me`}>
              <Group group={meGroup} labelled={manager} />
            </nav>
          ) : null}
        </div>
      )}
    </>
  );
}

/** Requests for access waiting for an administrator (contracts §26); 0 when unknown. */
function usePendingDeviceCount(admin: boolean): number {
  const api = useAdminApi();
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!admin) return;
    let cancelled = false;
    api
      .listPairRequests()
      .then((requests) => {
        if (!cancelled) setCount(requests.filter((r) => r.status === "pending").length);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [admin, api]);
  return admin ? count : 0;
}
