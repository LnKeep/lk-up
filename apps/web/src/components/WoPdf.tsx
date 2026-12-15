// The work order PDF on the screens (contracts §66.2–66.3): **PDF** on the work order page and
// **PDF (zip)** in the work order list's bar (the rows the filter shows, the first 100), for
// technicians and up (the server refuses operators). The server makes the file; the desktop
// downloads it, the phone app hands it to the share sheet (Files, Mail, AirDrop). Online only.

import { Trans, useLingui } from "@lingui/react/macro";
import type { WoPdfOptions } from "@lkup/schema";
import { Button, type PageMenuItem } from "@lkup/ui";
import { type ReactNode, useCallback, useState } from "react";
import { canSaveFiles, saveBlob } from "../lib/download.ts";
import type { ExportFile } from "../lib/export.ts";
import {
  fetchServerFile,
  fetchWorkOrderZip,
  loadWoPdfOptions,
  PDF_ZIP_MAX,
  workOrderPdfPath,
} from "../lib/wo-pdf.ts";
import { isSyncError } from "../sync/transport.ts";
import { WoPdfOptionsButton, WoPdfOptionsDialog } from "./WoPdfOptions.tsx";

/** Fetch a file and save it; the note to show after, or null when it went through. */
function useSaveServerFile(): (get: () => Promise<ExportFile>) => Promise<string | null> {
  const { t } = useLingui();
  return useCallback(
    async (get: () => Promise<ExportFile>) => {
      try {
        const file = await get();
        const how = await saveBlob(file.blob, file.name);
        return how === "unsupported" ? t`This device cannot save files.` : null;
      } catch (e) {
        if (isSyncError(e) && (e.status === 403 || e.status === 404)) {
          return t`The server did not give this PDF: the work order is not yours to print.`;
        }
        return t`The PDF could not be made. Check the connection to the server and try again.`;
      }
    },
    [t],
  );
}

/** What **PDF** does for one work order: the file, the busy flag, the failure note, this device's options. */
function useWoPdf(workOrderId: string, number: string | null) {
  const { i18n } = useLingui();
  const save = useSaveServerFile();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  // Contracts §135.6: this device's options, read before every file.
  const [options, setOptions] = useState<WoPdfOptions>(() => loadWoPdfOptions());
  async function run(): Promise<void> {
    setBusy(true);
    setNote(null);
    setNote(
      await save(() =>
        fetchServerFile(
          workOrderPdfPath(workOrderId, i18n.locale, options),
          `${number ?? "work-order"}.pdf`,
        ),
      ),
    );
    setBusy(false);
  }
  return { busy, note, setOptions, run };
}

function WoPdfNote({ note }: { note: string | null }) {
  if (!note) return null;
  return (
    <span className="wo__head-note ui-field__error" role="alert" data-testid="wo-pdf-note">
      {note}
    </span>
  );
}

/** **PDF** on the work order page: the sheet of this work order. */
export function WoPdfButton({
  workOrderId,
  number,
}: {
  workOrderId: string;
  number: string | null;
}) {
  const { busy, note, setOptions, run } = useWoPdf(workOrderId, number);
  if (!canSaveFiles()) return null;
  return (
    <>
      <Button size="sm" disabled={busy} onClick={() => void run()} data-testid="wo-pdf">
        {busy ? <Trans>PDF…</Trans> : <Trans>PDF</Trans>}
      </Button>
      <WoPdfOptionsButton onChange={setOptions} />
      <WoPdfNote note={note} />
    </>
  );
}

/**
 * **PDF** and **PDF options…** as items of the page's ⋯ menu (contracts §182.7, §184.1); the failure
 * note and the options dialog come back as `element`, which the page renders under its header.
 * No items on a device that cannot save files.
 */
export function useWoPdfItems({
  workOrderId,
  number,
}: {
  workOrderId: string;
  number: string | null;
}) {
  const { t } = useLingui();
  const { busy, note, setOptions, run } = useWoPdf(workOrderId, number);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const items: PageMenuItem[] = canSaveFiles()
    ? [
        {
          key: "pdf",
          label: busy ? t`PDF…` : t`PDF`,
          onSelect: () => void run(),
          disabled: busy,
          testId: "wo-pdf",
        },
        {
          key: "pdf-options",
          label: t`PDF options…`,
          onSelect: () => setOptionsOpen(true),
          testId: "wo-pdf-options",
        },
      ]
    : [];
  const element: ReactNode = (
    <>
      <WoPdfNote note={note} />
      {optionsOpen ? (
        <WoPdfOptionsDialog
          onClose={() => setOptionsOpen(false)}
          onSave={(saved) => {
            setOptions(saved);
            setOptionsOpen(false);
          }}
        />
      ) : null}
    </>
  );
  return { items, element };
}

/** **PDF (zip)** in the list's bar: the sheets of the rows shown, at most 100. */
export function WoPdfZipButton({ ids }: { ids: readonly string[] }) {
  const { t, i18n } = useLingui();
  const save = useSaveServerFile();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [options, setOptions] = useState<WoPdfOptions>(() => loadWoPdfOptions());
  if (!canSaveFiles() || ids.length === 0) return null;
  const count = Math.min(ids.length, PDF_ZIP_MAX);
  async function run(): Promise<void> {
    setBusy(true);
    setNote(null);
    setNote(await save(() => fetchWorkOrderZip(ids, i18n.locale, undefined, options)));
    setBusy(false);
  }
  return (
    <>
      <Button
        size="sm"
        disabled={busy}
        onClick={() => void run()}
        title={
          ids.length > PDF_ZIP_MAX
            ? t`The first ${count} work orders of the list, one PDF each.`
            : t`The ${count} work orders of the list, one PDF each.`
        }
        data-testid="wo-pdf-zip"
      >
        {busy ? <Trans>PDF (zip)…</Trans> : <Trans>PDF (zip)</Trans>}
      </Button>
      <WoPdfOptionsButton onChange={setOptions} />
      {note ? (
        <span className="ui-field__error" role="alert" data-testid="wo-pdf-zip-note">
          {note}
        </span>
      ) : null}
    </>
  );
}
