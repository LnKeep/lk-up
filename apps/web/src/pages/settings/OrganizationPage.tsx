// `/settings/organization` (plan 5.5): the org's name and currency, the four number formats
// (contracts §44: work order, request, asset, part — validated with `numberFormatValid`, an
// example each; the authority numbers new records with them), and its sites. Every change is
// an ordinary sync op through `useSync().write` (admin may create/update org and site through the
// matrix); the row shows Pending until the server confirms it. The admin also turns the public
// problem report (`/report`, contracts §22) on and off here: `org.settings.anonymous_reports`,
// sets the address links in messages point at (contracts §32): `org.settings.link_url`, and
// chooses the fields a work order needs before Done (contracts §41, `CloseFieldsSetting`), and
// links to the module switches (contracts §45, §95.1: Settings → Modules). Contracts §66: the
// administrator sets the logo the PDFs print (`LogoSetting`), and a manager prints the problem
// report poster of a site or a location (`PosterSetting`). Contracts §74.1: the largest file
// anyone may upload (`FileLimitSetting`). Contracts §78.1: the amount above which a work order
// waits for approval (`ApprovalSetting`). Contracts §177: a site names the Wi-Fi networks its
// phones use (`SiteWifiField`; the Sites table has a Wi-Fi column).

import { Trans, useLingui } from "@lingui/react/macro";
import {
  canWrite,
  formatNumber,
  NUMBER_FORMAT_DEFAULTS,
  NUMBER_FORMAT_MAX,
  type NumberFormatKey,
  numberFormatValid,
  reportsEnabled,
  siteWifiSsids,
  surveyEnabled,
} from "@lkup/schema";
import type { EditableState, Payload } from "@lkup/sync";
import { Button, EmptyState, Field, Input, PageHeader } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { Link } from "react-router";
import { SetupContinueNote } from "../../components/SetupContinueNote.tsx";
import { useModules } from "../../lib/modules.ts";
import { useSync } from "../../sync/context.tsx";
import { fieldString, useActor, useLive, usePendingKeys, useRole } from "../../sync/replica.ts";
import { ApprovalSetting } from "./ApprovalSetting.tsx";
import { CapacitySetting } from "./CapacitySetting.tsx";
import { CloseFieldsSetting } from "./CloseFieldsSetting.tsx";
import { FileLimitSetting } from "./FileLimitSetting.tsx";
import { LinkUrlSetting } from "./LinkUrlSetting.tsx";
import { LogoSetting } from "./LogoSetting.tsx";
import { PosterSetting } from "./PosterSetting.tsx";
import { PurchasingSetting } from "./PurchasingSetting.tsx";
import { SiteWifiField, useSiteWifi } from "./SiteWifiField.tsx";
import { AdminTable, formatDateTime, RoleGate, SyncStateBadge } from "./shared.tsx";

const CURRENCY = /^[A-Z]{3}$/;

function hostTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function OrganizationPage() {
  return (
    <RoleGate minimum="manager">
      <OrganizationScreen />
    </RoleGate>
  );
}

function OrganizationScreen() {
  const { t, i18n } = useLingui();
  const orgs = useLive("org");
  const sites = useLive("site");
  const pending = usePendingKeys();
  const myRole = useRole();
  const isAdmin = myRole === "admin";
  // Contracts §68.2: a manager edits the sites where they are a manager (the matrix's rule).
  const actor = useActor();
  const mySites = new Set(
    (actor?.site_ids ?? []).filter(
      (site) => actor !== null && canWrite(actor, "site", "update", { id: site }, { name: "x" }).ok,
    ),
  );
  const org = orgs[0];
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const sorted = [...sites].sort((a, b) =>
    (fieldString(a, "name") ?? "").localeCompare(fieldString(b, "name") ?? ""),
  );
  const orgCurrency = fieldString(org, "currency") ?? "USD";
  const modules = useModules();

  return (
    <>
      <PageHeader
        title={t`Organization`}
        description={t`Name, currency, numbering and the sites people belong to.`}
      />
      {org ? (
        <section className="settings__section" aria-labelledby="org-title">
          <h2 id="org-title" className="settings__title">
            <Trans>Organization</Trans>
          </h2>
          <OrgForm org={org} pending={pending.has(`org/${org.entity_id}`)} disabled={!isAdmin} />
          <LogoSetting org={org} disabled={!isAdmin} />
          <ReportsSwitch org={org} disabled={!isAdmin} />
          <SurveySwitch org={org} disabled={!isAdmin} />
          <PosterSetting org={org} />
          <LinkUrlSetting
            org={org}
            pending={pending.has(`org/${org.entity_id}`)}
            disabled={!isAdmin}
          />
          {/* Contracts §74.1: the largest file anyone may upload. */}
          <FileLimitSetting
            org={org}
            pending={pending.has(`org/${org.entity_id}`)}
            disabled={!isAdmin}
          />
          {/* Contracts §78.1: approvals of work orders over an amount (§95.1: the module). */}
          {modules.approvals ? (
            <ApprovalSetting
              org={org}
              pending={pending.has(`org/${org.entity_id}`)}
              disabled={!isAdmin}
            />
          ) : null}
          <CloseFieldsSetting org={org} disabled={!isAdmin} />
          {/* Contracts §103.4, §103.8: purchase order approvals and auto-PO per site (Parts). */}
          {modules.parts ? (
            <PurchasingSetting
              org={org}
              sites={sorted}
              pending={pending.has(`org/${org.entity_id}`)}
              disabled={!isAdmin}
            />
          ) : null}
          {/* ----- contracts §45 (track UX): the module switches ----- */}
          {/* Contracts §95.1: they have a page of their own now, Settings → Modules. */}
          <p className="ui-muted settings__note" data-testid="modules-link">
            <Trans>
              Which areas this plant uses — PM, parts, documents and the rest — is set on{" "}
              <Link to="/settings/modules">Modules</Link>.
            </Trans>
          </p>
          {/* ----- end contracts §45 ----- */}
          {/* Contracts §81.1: the default hours per week and the working days. */}
          <CapacitySetting
            org={org}
            pending={pending.has(`org/${org.entity_id}`)}
            disabled={!isAdmin}
          />
          {isAdmin ? (
            <p className="ui-muted settings__note settings__setup-state" data-testid="setup-state">
              {org.fields.setup_completed_at != null ? (
                <Trans>
                  First-run setup completed{" "}
                  {formatDateTime(Number(org.fields.setup_completed_at), i18n.locale)}.
                </Trans>
              ) : (
                <>
                  <Trans>The first-run setup is not complete.</Trans>{" "}
                  {/* Contracts §45: by the server's platform (the macOS app has the assistant). */}
                  <SetupContinueNote />
                </>
              )}
            </p>
          ) : null}
        </section>
      ) : (
        <EmptyState
          title={<Trans>No organization yet</Trans>}
          description={<Trans>The server seeds one on its first run; sync and try again.</Trans>}
        />
      )}
      <section className="settings__section" aria-labelledby="sites-title">
        <div className="settings__section-head">
          <h2 id="sites-title" className="settings__title">
            <Trans>Sites</Trans>
          </h2>
          {isAdmin ? (
            <Button
              variant="primary"
              size="sm"
              disabled={!org || editing === "new"}
              onClick={() => setEditing("new")}
            >
              <Trans>Add site</Trans>
            </Button>
          ) : null}
        </div>
        <AdminTable
          caption={t`Sites`}
          empty={t`No sites yet.`}
          rows={sorted}
          rowKey={(s) => s.entity_id}
          columns={[
            { key: "name", header: t`Name`, render: (s) => fieldString(s, "name") },
            {
              key: "code",
              header: t`Code`,
              mono: true,
              render: (s) => fieldString(s, "code") ?? "—",
            },
            { key: "timezone", header: t`Time zone`, render: (s) => fieldString(s, "timezone") },
            { key: "locale", header: t`Locale`, render: (s) => fieldString(s, "locale") },
            {
              key: "currency",
              header: t`Currency`,
              mono: true,
              render: (s) => fieldString(s, "currency"),
            },
            {
              key: "wifi",
              header: t`Wi-Fi`,
              render: (s) => siteWifiSsids(s.fields.wifi_ssids).join(", ") || "—",
            },
            {
              key: "state",
              header: t`State`,
              render: (s) => <SyncStateBadge pending={pending.has(`site/${s.entity_id}`)} />,
            },
            {
              key: "actions",
              header: t`Actions`,
              actions: true,
              align: "end",
              render: (s) =>
                isAdmin || mySites.has(s.entity_id) ? (
                  <Button size="sm" onClick={() => setEditing(s.entity_id)}>
                    <Trans>Edit</Trans>
                  </Button>
                ) : null,
            },
          ]}
        />
        {editing === "new" && org ? (
          <SiteForm
            orgId={org.entity_id}
            defaultCurrency={orgCurrency}
            onDone={() => setEditing(null)}
          />
        ) : null}
        {editing && editing !== "new" ? (
          <SiteForm
            orgId={org?.entity_id ?? ""}
            defaultCurrency={orgCurrency}
            site={sites.find((s) => s.entity_id === editing)}
            onDone={() => setEditing(null)}
          />
        ) : null}
      </section>
    </>
  );
}

/** `org.settings` as stored: one JSON field, so every edit writes the whole object back. */
function rawSettings(org: EditableState): Record<string, unknown> {
  const raw = org.fields.settings;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

/** The number formats in the order the form shows them (contracts §44, §103.2). */
const FORMAT_KEYS: readonly NumberFormatKey[] = [
  "wo_number_format",
  "request_number_format",
  "asset_code_format",
  "part_code_format",
  "po_number_format",
];

type Formats = Record<NumberFormatKey, string>;

/** `org.settings` as the form edits it (`OrgSettings` in the schema); other keys ride along. */
function settingsOf(org: EditableState): Formats {
  const obj = rawSettings(org);
  const out = {} as Formats;
  for (const key of FORMAT_KEYS) out[key] = typeof obj[key] === "string" ? obj[key] : "";
  return out;
}

/** Whether a typed format (trimmed) is one the authority would use; empty = the default. */
function formatOk(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === "" || numberFormatValid(trimmed);
}

/**
 * Reports without sign-in (contracts §22): on unless `settings.anonymous_reports` is `false`. The
 * other keys of `settings` ride along unchanged (the field is one LWW value).
 */
function ReportsSwitch({ org, disabled }: { org: EditableState; disabled: boolean }) {
  const { t } = useLingui();
  const sync = useSync();
  const id = useId();
  const on = reportsEnabled(org.fields.settings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle(next: boolean): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: { ...rawSettings(org), anonymous_reports: next } },
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="settings__reports" data-testid="reports-switch">
      <label className="settings__check" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          checked={on}
          disabled={disabled || busy}
          onChange={(e) => void toggle(e.target.checked)}
        />
        <Trans>Accept problem reports without sign-in</Trans>
      </label>
      <p className="ui-muted settings__note">
        {on ? (
          <Trans>
            Anyone on the plant network can report a problem on the <code>/report</code> page or
            from an asset's QR code; reports land under Requests.
          </Trans>
        ) : (
          <Trans>
            The <code>/report</code> page is off: only signed-in people can report problems.
          </Trans>
        )}
      </p>
      {error ? (
        <p className="ui-field__error" role="alert">
          {t`The change could not be saved: ${error}`}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Contracts §107.3: ask requesters «Did it help?» — on unless `settings.request_survey` is
 * `false`. Turning it back on removes the key (absent = on), so a plant that never turned it off
 * carries no key an old phone would refuse.
 */
function SurveySwitch({ org, disabled }: { org: EditableState; disabled: boolean }) {
  const { t } = useLingui();
  const sync = useSync();
  const id = useId();
  const on = surveyEnabled(org.fields.settings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle(next: boolean): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const { request_survey: _drop, ...rest } = rawSettings(org);
      await sync.write({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: next ? rest : { ...rest, request_survey: false } },
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="settings__reports" data-testid="survey-switch">
      <label className="settings__check" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          checked={on}
          disabled={disabled || busy}
          onChange={(e) => void toggle(e.target.checked)}
        />
        <Trans>Ask requesters whether the fix helped</Trans>
      </label>
      <p className="ui-muted settings__note">
        {on ? (
          <Trans>
            When a work order made from a request is done, its reporter is asked «Did it help?» in
            the app, or by email for a report left with an email address (needs email under
            Notifications). «No» opens a follow-up request.
          </Trans>
        ) : (
          <Trans>Requesters are not asked whether the fix helped.</Trans>
        )}
      </p>
      {error ? (
        <p className="ui-field__error" role="alert">
          {t`The change could not be saved: ${error}`}
        </p>
      ) : null}
    </div>
  );
}

function OrgForm({
  org,
  pending,
  disabled = false,
}: {
  org: EditableState;
  pending: boolean;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const nameId = useId();
  const currencyId = useId();
  const formatIds = {
    wo_number_format: useId(),
    request_number_format: useId(),
    asset_code_format: useId(),
    part_code_format: useId(),
    po_number_format: useId(),
  };
  const current = settingsOf(org);
  const [name, setName] = useState(fieldString(org, "name") ?? "");
  const [currency, setCurrency] = useState(fieldString(org, "currency") ?? "");
  const [formats, setFormats] = useState<Formats>(current);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const patch: Payload = {};
  if (name.trim() !== (fieldString(org, "name") ?? "")) patch.name = name.trim();
  if (currency.toUpperCase() !== (fieldString(org, "currency") ?? "")) {
    patch.currency = currency.toUpperCase();
  }
  if (FORMAT_KEYS.some((key) => formats[key].trim() !== current[key])) {
    // Keep the keys this form does not edit (`anonymous_reports`, contracts §22; `link_url`, §32;
    // `required_close_fields`, §41).
    const next = rawSettings(org);
    for (const key of FORMAT_KEYS) {
      delete next[key];
      if (formats[key].trim() !== "") next[key] = formats[key].trim();
    }
    patch.settings = Object.keys(next).length > 0 ? next : null;
  }
  const formatsOk = FORMAT_KEYS.every((key) => formatOk(formats[key]));
  const changed = Object.keys(patch).length > 0;

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (name.trim() === "") return setError(t`The name cannot be empty.`);
    if (!CURRENCY.test(currency.toUpperCase())) {
      return setError(t`The currency is a three-letter ISO code, e.g. USD.`);
    }
    if (!formatsOk) return setError(t`Fix the number formats first.`);
    setBusy(true);
    setError(null);
    try {
      await sync.write({ entity: "org", entity_id: org.entity_id, kind: "update", payload: patch });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="settings__form" onSubmit={onSubmit} noValidate aria-label={t`Organization`}>
      <Field label={t`Name`} htmlFor={nameId}>
        <Input
          id={nameId}
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={200}
          disabled={disabled}
        />
      </Field>
      <Field label={t`Currency`} htmlFor={currencyId} hint={t`Three-letter ISO code, e.g. USD.`}>
        <Input
          id={currencyId}
          className="ui-mono"
          value={currency}
          onChange={(e) => setCurrency(e.target.value.toUpperCase())}
          maxLength={3}
          autoCapitalize="characters"
          disabled={disabled}
        />
      </Field>
      <FormatField
        id={formatIds.wo_number_format}
        settingKey="wo_number_format"
        label={t`Work order number format`}
        // The pattern tokens are literal text, so they are ICU-quoted ('{n}'); unquoted, the
        // message does not compile and the catalog drops it.
        hint={t`Default WO-'{n}'; '{n}' is the running number, '{n:4}' pads it to four digits.`}
        sample={1042}
        value={formats.wo_number_format}
        onChange={(v) => setFormats({ ...formats, wo_number_format: v })}
        disabled={disabled}
      />
      <FormatField
        id={formatIds.request_number_format}
        settingKey="request_number_format"
        label={t`Request number format`}
        hint={t`Default REQ-'{n}'; problem reports get this number.`}
        sample={1042}
        value={formats.request_number_format}
        onChange={(v) => setFormats({ ...formats, request_number_format: v })}
        disabled={disabled}
      />
      <FormatField
        id={formatIds.asset_code_format}
        settingKey="asset_code_format"
        label={t`Asset code format`}
        hint={t`Default A-'{n:4}'; used when an asset is created without a code.`}
        sample={42}
        value={formats.asset_code_format}
        onChange={(v) => setFormats({ ...formats, asset_code_format: v })}
        disabled={disabled}
      />
      <FormatField
        id={formatIds.part_code_format}
        settingKey="part_code_format"
        label={t`Part code format`}
        hint={t`Default P-'{n:4}'; used when a part is created without a code.`}
        sample={42}
        value={formats.part_code_format}
        onChange={(v) => setFormats({ ...formats, part_code_format: v })}
        disabled={disabled}
      />
      <FormatField
        id={formatIds.po_number_format}
        settingKey="po_number_format"
        label={t`Purchase order number format`}
        hint={t`Default PO-'{n}'; purchase orders get this number.`}
        sample={1042}
        value={formats.po_number_format}
        onChange={(v) => setFormats({ ...formats, po_number_format: v })}
        disabled={disabled}
      />
      <p className="ui-muted settings__note settings__formats-note" data-testid="formats-note">
        <Trans>
          A format applies to records created after the change; numbers already given never change
          and the count continues.
        </Trans>
      </p>
      <div className="settings__form-actions">
        <Button
          type="submit"
          variant="primary"
          disabled={busy || !changed || !formatsOk || disabled}
        >
          <Trans>Save</Trans>
        </Button>
        <SyncStateBadge pending={pending} />
        {error ? (
          <span className="ui-field__error" role="alert">
            {error}
          </span>
        ) : null}
      </div>
    </form>
  );
}

/**
 * One number format field (contracts §44): live validation with `numberFormatValid` — the same
 * check the schema and the authority use — and an example of the number the current value would
 * give (`WO-{n}` → `WO-1042`, `A-{n:4}` → `A-0042`); empty means the default.
 */
function FormatField({
  id,
  settingKey,
  label,
  hint,
  sample,
  value,
  onChange,
  disabled,
}: {
  id: string;
  settingKey: NumberFormatKey;
  label: string;
  hint: string;
  /** The counter value the example renders. */
  sample: number;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const { t } = useLingui();
  const trimmed = value.trim();
  const invalid = !formatOk(value);
  const fallback = NUMBER_FORMAT_DEFAULTS[settingKey];
  const example = invalid ? null : formatNumber(trimmed === "" ? fallback : trimmed, sample);
  return (
    <Field
      label={label}
      htmlFor={id}
      optional={t`optional`}
      hint={
        <>
          {hint}
          {example !== null ? (
            <span className="settings__example" data-testid={`${settingKey}-example`}>
              {t`Example: ${example}`}
            </span>
          ) : null}
        </>
      }
      error={
        invalid
          ? t`Must contain '{n}' exactly once ('{n:4}' pads to four digits), 1–32 characters.`
          : undefined
      }
    >
      <Input
        id={id}
        className="ui-mono"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        maxLength={NUMBER_FORMAT_MAX}
        placeholder={fallback}
        disabled={disabled}
        invalid={invalid}
      />
    </Field>
  );
}

function SiteForm({
  orgId,
  site,
  defaultCurrency,
  onDone,
}: {
  orgId: string;
  site?: EditableState;
  defaultCurrency: string;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const ids = { name: useId(), code: useId(), tz: useId(), locale: useId(), currency: useId() };
  const [name, setName] = useState(fieldString(site, "name") ?? "");
  const [code, setCode] = useState(fieldString(site, "code") ?? "");
  const [timezone, setTimezone] = useState(fieldString(site, "timezone") ?? hostTimezone());
  const [locale, setLocale] = useState(fieldString(site, "locale") ?? "en-US");
  const [currency, setCurrency] = useState(fieldString(site, "currency") ?? defaultCurrency);
  const wifi = useSiteWifi(siteWifiSsids(site?.fields.wifi_ssids));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const values = {
      name: name.trim(),
      code: code.trim() === "" ? null : code.trim(),
      timezone: timezone.trim(),
      locale: locale.trim(),
      currency: currency.toUpperCase(),
    };
    if (values.name === "") return setError(t`The name cannot be empty.`);
    if (values.timezone === "") return setError(t`The time zone cannot be empty.`);
    if (values.locale.length < 2) return setError(t`The locale is a BCP 47 tag, e.g. en-US.`);
    if (!CURRENCY.test(values.currency)) {
      return setError(t`The currency is a three-letter ISO code, e.g. USD.`);
    }
    // Contracts §177.2: a name typed but not added is added now; a bad one stops the save.
    const ssids = wifi.settle();
    if (ssids === null) return;
    setBusy(true);
    setError(null);
    try {
      if (site) {
        const patch: Payload = {};
        for (const [key, value] of Object.entries(values)) {
          if ((site.fields[key] ?? null) !== value) patch[key] = value;
        }
        // The list is written only when it changed, and as null when it was emptied.
        const was = siteWifiSsids(site.fields.wifi_ssids);
        if (ssids.length !== was.length || ssids.some((name, i) => name !== was[i])) {
          patch.wifi_ssids = ssids.length > 0 ? ssids : null;
        }
        if (Object.keys(patch).length > 0) {
          await sync.write({
            entity: "site",
            entity_id: site.entity_id,
            kind: "update",
            payload: patch,
          });
        }
      } else {
        await sync.write({
          entity: "site",
          kind: "create",
          payload: { org_id: orgId, ...values, ...(ssids.length > 0 ? { wifi_ssids: ssids } : {}) },
        });
      }
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="settings__form settings__panel"
      onSubmit={onSubmit}
      noValidate
      aria-label={site ? t`Edit site` : t`New site`}
      data-testid="site-form"
    >
      <h3 className="settings__subtitle">
        {site ? <Trans>Edit site</Trans> : <Trans>New site</Trans>}
      </h3>
      <Field label={t`Name`} htmlFor={ids.name}>
        <Input
          id={ids.name}
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={200}
        />
      </Field>
      <Field label={t`Code`} htmlFor={ids.code} optional={t`optional`}>
        <Input
          id={ids.code}
          className="ui-mono"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          maxLength={64}
        />
      </Field>
      <Field label={t`Time zone`} htmlFor={ids.tz} hint={t`IANA name, e.g. America/Los_Angeles.`}>
        <Input
          id={ids.tz}
          value={timezone}
          onChange={(e) => setTimezone(e.target.value)}
          maxLength={64}
        />
      </Field>
      <Field label={t`Locale`} htmlFor={ids.locale} hint={t`BCP 47 tag, e.g. en-US or es-MX.`}>
        <Input
          id={ids.locale}
          value={locale}
          onChange={(e) => setLocale(e.target.value)}
          maxLength={16}
        />
      </Field>
      <Field label={t`Currency`} htmlFor={ids.currency}>
        <Input
          id={ids.currency}
          className="ui-mono"
          value={currency}
          onChange={(e) => setCurrency(e.target.value.toUpperCase())}
          maxLength={3}
          autoCapitalize="characters"
        />
      </Field>
      <SiteWifiField wifi={wifi} disabled={busy} />
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy}>
          {site ? <Trans>Save site</Trans> : <Trans>Add site</Trans>}
        </Button>
        <Button onClick={onDone} disabled={busy}>
          <Trans>Cancel</Trans>
        </Button>
        {error ? (
          <span className="ui-field__error" role="alert">
            {error}
          </span>
        ) : null}
      </div>
    </form>
  );
}
