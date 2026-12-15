// **Audit trail** on the work order page (contracts §108.7, admins): the record's trail — every
// change of the work order and of its answers, signatures, labour, costs and parts, with who, when,
// the reason and the server's answer — as a PDF or a CSV the server makes. Online only.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, type PageMenuItem } from "@lkup/ui";
import { useState } from "react";
import { canSaveFiles, saveBlob } from "../lib/download.ts";
import { workOrderAuditPath } from "../lib/electronic-records.ts";
import { fetchServerFile } from "../lib/wo-pdf.ts";

/** What the two downloads do for one work order: the file, which one is running, the failure note. */
function useWoAuditTrail(workOrderId: string, number: string | null) {
  const { t, i18n } = useLingui();
  const [busy, setBusy] = useState<"csv" | "pdf" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  async function run(format: "csv" | "pdf"): Promise<void> {
    setBusy(format);
    setNote(null);
    try {
      const file = await fetchServerFile(
        workOrderAuditPath(workOrderId, format, i18n.locale),
        `lkup-audit-${number ?? workOrderId}.${format}`,
      );
      const how = await saveBlob(file.blob, file.name);
      if (how === "unsupported") setNote(t`This device cannot save files.`);
    } catch {
      setNote(
        t`The audit trail could not be made. Check the connection to the server and try again.`,
      );
    } finally {
      setBusy(null);
    }
  }
  return { busy, note, run };
}

function WoAuditNote({ note }: { note: string | null }) {
  if (!note) return null;
  return (
    <span className="wo__head-note ui-field__error" role="alert" data-testid="wo-audit-note">
      {note}
    </span>
  );
}

export function WoAuditTrailButtons({
  workOrderId,
  number,
}: {
  workOrderId: string;
  number: string | null;
}) {
  const { t } = useLingui();
  const { busy, note, run } = useWoAuditTrail(workOrderId, number);
  if (!canSaveFiles()) return null;
  return (
    <>
      <Button
        size="sm"
        disabled={busy !== null}
        onClick={() => void run("pdf")}
        data-testid="wo-audit-pdf"
      >
        {busy === "pdf" ? <Trans>Audit trail…</Trans> : <Trans>Audit trail</Trans>}
      </Button>
      <Button
        size="sm"
        disabled={busy !== null}
        onClick={() => void run("csv")}
        aria-label={t`Audit trail as CSV`}
        data-testid="wo-audit-csv"
      >
        {busy === "csv" ? <Trans>CSV…</Trans> : <Trans>CSV</Trans>}
      </Button>
      <WoAuditNote note={note} />
    </>
  );
}

/**
 * **Audit trail** (PDF) and **Audit trail as CSV** as items of the page's ⋯ menu (contracts §182.7,
 * §184.1); the failure note comes back as `element`. No items on a device that cannot save files.
 */
export function useWoAuditTrailItems({
  workOrderId,
  number,
}: {
  workOrderId: string;
  number: string | null;
}) {
  const { t } = useLingui();
  const { busy, note, run } = useWoAuditTrail(workOrderId, number);
  const items: PageMenuItem[] = canSaveFiles()
    ? [
        {
          key: "audit-pdf",
          label: busy === "pdf" ? t`Audit trail…` : t`Audit trail`,
          onSelect: () => void run("pdf"),
          disabled: busy !== null,
          testId: "wo-audit-pdf",
        },
        {
          key: "audit-csv",
          label: t`Audit trail as CSV`,
          onSelect: () => void run("csv"),
          disabled: busy !== null,
          testId: "wo-audit-csv",
        },
      ]
    : [];
  return { items, element: <WoAuditNote note={note} /> };
}
