// **Case PDF** on a machine's card (contracts §155.5): a period (the card's last 90 days, the last
// 12 months or a range of two dates) and the button that downloads the server's one-page sheet of the
// machine — its stops and their hours, maintenance cost, the top three causes, repeats and, where the
// plant set the cost of a downtime hour, the cost of the downtime. The server makes the file for the
// roles that read the card (and leaves the money out for a person who sees no costs); the desktop
// downloads it, the phone app hands it to the share sheet. Online only, like the work order PDF.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, Input, Select } from "@lkup/ui";
import { useId, useState } from "react";
import {
  CASE_PERIOD_KINDS,
  type CasePeriodKind,
  casePdfPath,
  casePeriodOf,
} from "../lib/case-pdf.ts";
import { canSaveFiles, saveBlob } from "../lib/download.ts";
import { useNow } from "../lib/downtime-hooks.ts";
import { fetchServerFile } from "../lib/wo-pdf.ts";
import { fieldString, useLive } from "../sync/replica.ts";
import { isSyncError } from "../sync/transport.ts";

export function CasePdf({
  assetId,
  siteId,
  name,
}: {
  assetId: string;
  siteId: string;
  /** The machine's code or name: the file's fallback name. */
  name: string;
}) {
  const { t, i18n } = useLingui();
  const ids = { period: useId(), from: useId(), to: useId() };
  const sites = useLive("site");
  const zone = fieldString(
    sites.find((s) => s.entity_id === siteId),
    "timezone",
  );
  const now = useNow(60_000);
  const [kind, setKind] = useState<CasePeriodKind>("last90");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (!canSaveFiles()) return null;

  const chosen = casePeriodOf(kind, now, zone ?? "UTC", fromDate, toDate);
  const problem = "problem" in chosen ? chosen.problem : null;
  const words: Record<CasePeriodKind, string> = {
    last90: t`Last 90 days`,
    last12: t`Last 12 months`,
    custom: t`Custom range`,
  };
  const problemText =
    kind !== "custom" || problem === null || problem === "incomplete"
      ? undefined
      : problem === "reversed"
        ? t`The end date is before the start date.`
        : t`The period is longer than two years.`;

  async function run(): Promise<void> {
    if (!("period" in chosen)) return;
    setBusy(true);
    setNote(null);
    try {
      const file = await fetchServerFile(
        casePdfPath(assetId, chosen.period, i18n.locale),
        `${name}.pdf`,
      );
      const how = await saveBlob(file.blob, file.name);
      if (how === "unsupported") setNote(t`This device cannot save files.`);
    } catch (e) {
      setNote(
        isSyncError(e) && (e.status === 403 || e.status === 404)
          ? t`The server did not give this PDF: the machine is not yours to print.`
          : t`The PDF could not be made. Check the connection to the server and try again.`,
      );
    }
    setBusy(false);
  }

  return (
    <div className="settings__toolbar case-pdf" data-testid="case-pdf-block">
      <Field label={t`Period`} htmlFor={ids.period}>
        <Select
          id={ids.period}
          value={kind}
          onChange={(e) => setKind(e.target.value as CasePeriodKind)}
          data-testid="case-pdf-period"
        >
          {CASE_PERIOD_KINDS.map((k) => (
            <option key={k} value={k}>
              {words[k]}
            </option>
          ))}
        </Select>
      </Field>
      {kind === "custom" ? (
        <>
          <Field label={t`From`} htmlFor={ids.from}>
            <Input
              id={ids.from}
              type="date"
              value={fromDate}
              max={toDate || undefined}
              onChange={(e) => setFromDate(e.target.value)}
              data-testid="case-pdf-from"
            />
          </Field>
          <Field label={t`To`} htmlFor={ids.to} error={problemText}>
            <Input
              id={ids.to}
              type="date"
              value={toDate}
              min={fromDate || undefined}
              invalid={problemText !== undefined}
              onChange={(e) => setToDate(e.target.value)}
              data-testid="case-pdf-to"
            />
          </Field>
        </>
      ) : null}
      <Button
        size="sm"
        disabled={busy || problem !== null}
        onClick={() => void run()}
        data-testid="case-pdf"
      >
        {busy ? <Trans>Case PDF…</Trans> : <Trans>Case PDF</Trans>}
      </Button>
      {note ? (
        <span className="ui-field__error" role="alert" data-testid="case-pdf-note">
          {note}
        </span>
      ) : null}
    </div>
  );
}
