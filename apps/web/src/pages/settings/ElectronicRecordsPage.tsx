// `/settings/electronic-records` (contracts §108.1, §108.7, §108.9): «Electronic records mode» —
// 21 CFR Part 11 ready, never «compliant». Managers see the state and the words; the administrator
// switches it (`org.settings.electronic_records`, the other keys ride along) and exports the audit
// trail of a period as CSV or PDF (the admin routes; the server makes the file).

import { Trans, useLingui } from "@lingui/react/macro";
import type { EditableState } from "@lkup/sync";
import { Button, EmptyState, Field, Input, PageHeader } from "@lkup/ui";
import { useId, useState } from "react";
import { canSaveFiles, saveBlob } from "../../lib/download.ts";
import {
  electronicRecordsOnFor,
  periodAuditPath,
  periodOf,
  withElectronicRecords,
} from "../../lib/electronic-records.ts";
import { fetchServerFile } from "../../lib/wo-pdf.ts";
import { useSync } from "../../sync/context.tsx";
import { useLive, usePendingKeys, useRole } from "../../sync/replica.ts";
import { isSyncError } from "../../sync/transport.ts";
import { RoleGate, SyncStateBadge } from "./shared.tsx";

export function ElectronicRecordsPage() {
  return (
    <RoleGate minimum="manager">
      <ElectronicRecordsScreen />
    </RoleGate>
  );
}

function rawSettings(org: EditableState): Record<string, unknown> {
  const raw = org.fields.settings;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

/** `YYYY-MM-DD` of a moment on this device's calendar. */
function dayOf(ms: number): string {
  return new Date(ms).toLocaleDateString("en-CA");
}

function ElectronicRecordsScreen() {
  const { t } = useLingui();
  const org = useLive("org")[0];
  const role = useRole();
  const admin = role === "admin";
  return (
    <>
      <PageHeader
        title={t`Electronic records`}
        description={t`21 CFR Part 11 ready: reasons for changes, signatures with a password, the audit trail.`}
      />
      {org ? (
        <>
          <ModeSetting org={org} disabled={!admin} />
          <ReadyNote />
          {admin ? <PeriodExport /> : null}
        </>
      ) : (
        <EmptyState
          title={<Trans>No organization yet</Trans>}
          description={<Trans>The server seeds one on its first run; sync and try again.</Trans>}
        />
      )}
    </>
  );
}

function ModeSetting({ org, disabled }: { org: EditableState; disabled: boolean }) {
  const { t } = useLingui();
  const sync = useSync();
  const pending = usePendingKeys().has(`org/${org.entity_id}`);
  const id = useId();
  const current = electronicRecordsOnFor(org);
  const [checked, setChecked] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = checked ?? current;

  async function save(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: withElectronicRecords(rawSettings(org), shown) },
      });
      setChecked(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings__form" aria-label={t`Electronic records mode`}>
      <p data-testid="er-state">
        {current ? (
          <strong>
            <Trans>Electronic records mode is on.</Trans>
          </strong>
        ) : (
          <Trans>Electronic records mode is off.</Trans>
        )}
      </p>
      <Field
        label={t`Electronic records mode`}
        htmlFor={id}
        hint={t`A change of a done, closed or signed work order asks for a reason; signing asks for the signer's password and says what the signature means.`}
        error={error ?? undefined}
      >
        <label className="pm-checklist__check">
          <input
            id={id}
            type="checkbox"
            checked={shown}
            disabled={disabled || busy}
            onChange={(e) => setChecked(e.target.checked)}
            data-testid="er-switch"
          />
          <span>
            <Trans>On</Trans>
          </span>
        </label>
      </Field>
      {disabled ? null : (
        <div className="settings__form-actions">
          <Button
            variant="primary"
            disabled={busy || shown === current}
            onClick={() => void save()}
            data-testid="er-save"
          >
            <Trans>Save</Trans>
          </Button>
          <SyncStateBadge pending={pending} />
        </div>
      )}
    </section>
  );
}

/** The «ready, never compliant» words (contracts §108.9); the «?» help has the whole list. */
function ReadyNote() {
  return (
    <section className="settings__form" data-testid="er-ready">
      <p>
        <Trans>
          LineKeeper Up is 21 CFR Part 11 ready: it keeps a computer-generated, time-stamped trail
          of every change, asks for reasons, and binds password signatures with their meaning to the
          record. Compliance itself depends on how your plant validates, runs and reviews it.
        </Trans>
      </p>
      <p className="ui-muted">
        <Trans>
          Your plant still owns: validating the installation for its intended use, SOPs for
          electronic records and signatures, unique people without shared logins, training, the
          certification letter to the FDA, the server's clock, backups and the review of the audit
          trail. Press «?» for the full list.
        </Trans>
      </p>
    </section>
  );
}

function PeriodExport() {
  const { t, i18n } = useLingui();
  const fromId = useId();
  const toId = useId();
  const today = dayOf(Date.now());
  const [from, setFrom] = useState(dayOf(Date.now() - 30 * 24 * 60 * 60 * 1000));
  const [to, setTo] = useState(today);
  const [busy, setBusy] = useState<"csv" | "pdf" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const period = periodOf(from, to);

  async function run(format: "csv" | "pdf"): Promise<void> {
    if (!period) return;
    setBusy(format);
    setNote(null);
    try {
      const file = await fetchServerFile(
        periodAuditPath(period.from, period.to, format, i18n.locale),
        `lkup-audit-${from}-${to}.${format}`,
      );
      const how = await saveBlob(file.blob, file.name);
      if (how === "unsupported") setNote(t`This device cannot save files.`);
    } catch (e) {
      setNote(
        isSyncError(e) && e.code === "too_large"
          ? t`Too many rows for a PDF: choose a shorter period or take the CSV.`
          : isSyncError(e) && e.code === "invalid"
            ? t`Choose a period of at most a year.`
            : t`The export could not be made. Check the connection to the server and try again.`,
      );
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="settings__form" aria-label={t`Audit trail`} data-testid="er-export">
      <h2 className="settings__subtitle">
        <Trans>Audit trail</Trans>
      </h2>
      <p className="ui-muted">
        <Trans>
          Every change in the period with who made it, when, from which device, the reason and the
          server's answer, plus sign-ins and password confirmations.
        </Trans>
      </p>
      <div className="settings__file-limit-row">
        <Field label={t`From`} htmlFor={fromId}>
          <Input
            id={fromId}
            type="date"
            value={from}
            max={to}
            onChange={(e) => setFrom(e.target.value)}
            data-testid="er-export-from"
          />
        </Field>
        <Field label={t`To`} htmlFor={toId}>
          <Input
            id={toId}
            type="date"
            value={to}
            min={from}
            max={today}
            onChange={(e) => setTo(e.target.value)}
            data-testid="er-export-to"
          />
        </Field>
      </div>
      {canSaveFiles() ? (
        <div className="settings__form-actions">
          <Button
            disabled={busy !== null || !period}
            onClick={() => void run("csv")}
            data-testid="er-export-csv"
          >
            {busy === "csv" ? <Trans>CSV…</Trans> : <Trans>CSV</Trans>}
          </Button>
          <Button
            disabled={busy !== null || !period}
            onClick={() => void run("pdf")}
            data-testid="er-export-pdf"
          >
            {busy === "pdf" ? <Trans>PDF…</Trans> : <Trans>PDF</Trans>}
          </Button>
        </div>
      ) : (
        <p className="ui-muted">
          <Trans>This device cannot save files.</Trans>
        </p>
      )}
      {note ? (
        <p className="ui-field__error" role="alert" data-testid="er-export-note">
          {note}
        </p>
      ) : null}
    </section>
  );
}
