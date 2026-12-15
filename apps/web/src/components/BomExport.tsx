// The BOM of a machine as a file or on paper (contracts §80.4 through §70): **Export CSV** (on the
// device), **PDF** and **Excel** (`POST /api/print/table.pdf|xlsx`, the server only typesets the
// lines it is sent) and **Print** — the browser's print view on the desktop web, the same table
// PDF in the share sheet in the app (its WebView cannot print, §70.2). The machine's code and name
// are in the title. The asset page's Bill of materials section places it under the lines.

import "./list/list.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { useCallback, useMemo, useState } from "react";
import type { AssetRow } from "../lib/asset-tree.ts";
import { type BomLine, bomColumns, bomFileName, bomTotalRow, type MachineBom } from "../lib/bom.ts";
import { formatCsv } from "../lib/csv.ts";
import { canSaveFiles, saveBlob } from "../lib/download.ts";
import { listCsvRecords } from "../lib/list-csv.ts";
import { fetchTableFile, type TableKind, tableBody } from "../lib/list-export.ts";
import { isNativeShell } from "../lib/server.ts";
import { dateInZone } from "../lib/wo-form.ts";
import { fieldString, useLive } from "../sync/replica.ts";
import { PrintView, usePrintOnce } from "./list/PrintView.tsx";

/** The list name the server's table routes and their audit carry. */
export const BOM_LIST = "bom";

export function BomExport({
  asset,
  lines,
  total,
  currency,
}: {
  asset: AssetRow;
  lines: readonly BomLine[];
  /** The value of the lines: the last row of the PDF and of the print view. */
  total: MachineBom["total"];
  currency: string | null;
}) {
  const { t, i18n } = useLingui();
  const [printing, setPrinting] = useState(false);
  const [making, setMaking] = useState<TableKind | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const org = fieldString(useLive("org")[0], "name") ?? "";
  const donePrinting = useCallback(() => setPrinting(false), []);
  usePrintOnce(printing, donePrinting);
  const native = isNativeShell();
  const savable = canSaveFiles();
  const columns = useMemo(
    () =>
      bomColumns(
        {
          code: t`Code`,
          part: t`Part`,
          qty: t`Quantity`,
          unit: t`Unit`,
          stock: t`Stock`,
          unitCost: t`Unit cost`,
          lineCost: t`Line cost`,
          note: t`Note`,
        },
        i18n.locale,
        currency,
      ),
    [t, i18n.locale, currency],
  );
  const machine = [asset.code, asset.name].filter(Boolean).join(" ");
  const title = t`Bill of materials — ${machine}`;
  const count = lines.length;
  const filters = t`${count} lines`;
  const totalRow = useMemo(
    () =>
      bomTotalRow(
        columns,
        total,
        { total: t`Total`, uncounted: t`A part without a unit cost is not counted.` },
        i18n.locale,
        currency,
      ),
    [columns, total, t, i18n.locale, currency],
  );
  const fileName = (kind: "csv" | "pdf" | "xlsx"): string => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
    return bomFileName(asset.code, dateInZone(Date.now(), zone), kind);
  };

  async function exportCsv(): Promise<void> {
    setNote(null);
    try {
      const text = formatCsv(listCsvRecords(columns, lines));
      const blob = new Blob([`﻿${text}`], { type: "text/csv;charset=utf-8" });
      const how = await saveBlob(blob, fileName("csv"));
      if (how === "unsupported") setNote(t`This device cannot save files.`);
    } catch {
      setNote(t`The file could not be saved.`);
    }
  }

  async function serverFile(kind: TableKind): Promise<void> {
    setNote(null);
    setMaking(kind);
    try {
      const body = tableBody(kind, BOM_LIST, title, filters, columns, lines);
      // the printed table ends with the Total; the Excel file is the CSV's table, the lines alone
      if (kind === "pdf") body.rows.push(totalRow);
      const file = await fetchTableFile(kind, body, i18n.locale);
      const how = await saveBlob(file.blob, fileName(kind));
      if (how === "unsupported") setNote(t`This device cannot save files.`);
    } catch {
      setNote(t`The file could not be made. Check the connection to the server and try again.`);
    } finally {
      setMaking(null);
    }
  }

  return (
    <div className="bom__export" data-testid="asset-bom-export">
      <span className="list-bar__actions">
        {savable ? (
          <Button size="sm" onClick={() => void exportCsv()} data-testid="bom-csv">
            <Trans>Export CSV</Trans>
          </Button>
        ) : null}
        {savable ? (
          <Button
            size="sm"
            disabled={making !== null}
            onClick={() => void serverFile("pdf")}
            data-testid="bom-pdf"
          >
            {making === "pdf" ? <Trans>PDF…</Trans> : <Trans>PDF</Trans>}
          </Button>
        ) : null}
        {savable ? (
          <Button
            size="sm"
            disabled={making !== null}
            onClick={() => void serverFile("xlsx")}
            data-testid="bom-xlsx"
          >
            {making === "xlsx" ? <Trans>Excel…</Trans> : <Trans>Excel</Trans>}
          </Button>
        ) : null}
        {native ? (
          savable ? (
            <Button
              size="sm"
              disabled={making !== null}
              onClick={() => void serverFile("pdf")}
              data-testid="bom-print"
            >
              <Trans>Print</Trans>
            </Button>
          ) : null
        ) : (
          <Button size="sm" onClick={() => setPrinting(true)} data-testid="bom-print">
            <Trans>Print</Trans>
          </Button>
        )}
      </span>
      {note ? (
        <p className="list-bar__note" role="status">
          {note}
        </p>
      ) : null}
      {printing ? (
        <PrintView
          org={org}
          title={title}
          filters={filters}
          printedAt={new Intl.DateTimeFormat(i18n.locale, {
            dateStyle: "medium",
            timeStyle: "short",
          }).format(Date.now())}
          columns={columns}
          rows={lines}
          rowKey={(l) => l.compat.id}
          footer={totalRow}
        />
      ) : null}
    </div>
  );
}
