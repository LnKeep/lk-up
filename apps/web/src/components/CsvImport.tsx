// The parts the CSV imports share (plan 4.2, 5.10; contracts §21): reading a file (CSV, or an
// Excel workbook — contracts §140) or pasted text, the column mapping table, and running the writes in chunks with progress, then following
// them until the server has confirmed or refused each one. Imports are online only: the run
// starts after a successful `GET /api/health`. Contracts §71: the mode choice (report an existing
// record as a problem, or update it from the file), the counts line and the Action cell of the
// preview.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { Op } from "@lkup/sync";
import { Button, Field, Select, Textarea } from "@lkup/ui";
import {
  type ChangeEvent,
  type ReactNode,
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { parseCsv } from "../lib/csv.ts";
import { saveBlob } from "../lib/download.ts";
import { fetchHealth } from "../lib/health.ts";
import {
  type ImportKind,
  type ImportSource,
  isImportSource,
  notImported,
  sourcesFor,
} from "../lib/import-sources.ts";
import type { ActionCounts, ImportMode, RowAction } from "../lib/import-upsert.ts";
import { isOleFile, isZipFile, readXlsx, XlsxError, type XlsxSheet } from "../lib/xlsx-read.ts";
import { useSync } from "../sync/context.tsx";

/** Text from the bytes of a file: UTF-8, or Windows-1252 when it is not valid UTF-8 (Excel's plain "CSV"). */
export function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** Decodes a file as UTF-8, or as Windows-1252 when it is not valid UTF-8. */
export async function readTextFile(file: Blob): Promise<string> {
  return decodeText(new Uint8Array(await file.arrayBuffer()));
}

/** Contracts §140: a workbook by its name or by its bytes (a zip), whatever the picker reported. */
export function looksLikeWorkbook(name: string, bytes: Uint8Array): boolean {
  return /\.(xlsx|xlsm)$/i.test(name) || isZipFile(bytes);
}

/** Contracts §140: the sheet to start with — the first whose name holds a hint, else the first. */
export function pickSheet(
  sheets: readonly XlsxSheet[],
  hints: readonly string[] | undefined,
): number {
  if (hints?.length) {
    const i = sheets.findIndex((s) => {
      const name = s.name.toLowerCase();
      return hints.some((h) => name.includes(h.toLowerCase()));
    });
    if (i >= 0) return i;
  }
  return 0;
}

export interface CsvSourceProps {
  /** Called with the parsed records (header first) and the file's name (none for pasted rows). */
  onRows: (rows: string[][], fileName?: string) => void;
  /** Example header line shown in the paste box. */
  placeholder: string;
  /** A template to download: file name and CSV text. */
  template?: { name: string; text: string };
  /**
   * Contracts §140: words that name this import's sheet in a workbook with several sheets, e.g.
   * `["asset", "activo"]` (matched case-insensitively); the first sheet with rows otherwise.
   */
  sheetHint?: readonly string[];
}

interface OpenWorkbook {
  name: string;
  /** The sheets that have rows, in the workbook's order. */
  sheets: XlsxSheet[];
  index: number;
}

/** Step 1: a CSV file, an Excel workbook (.xlsx, contracts §140), or text pasted from a spreadsheet. */
export function CsvSource({ onRows, placeholder, template, sheetHint }: CsvSourceProps) {
  const { t } = useLingui();
  const fileId = useId();
  const pasteId = useId();
  const sheetId = useId();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  /** The workbook chosen, when it has several sheets with rows: the picker shows them. */
  const [book, setBook] = useState<OpenWorkbook | null>(null);
  const templateHref = useMemo(
    () =>
      template
        ? `data:text/csv;charset=utf-8,${encodeURIComponent(String.fromCharCode(0xfeff) + template.text)}`
        : null,
    [template],
  );

  const takeRows = useCallback(
    (rows: string[][], fileName?: string) => {
      const header = rows[0];
      if (!header || header.every((h) => h.trim() === "")) {
        setError(t`The file is empty or has no header line.`);
        return;
      }
      if (rows.length < 2) {
        setError(t`The file has a header but no rows.`);
        return;
      }
      setError(null);
      onRows(rows, fileName);
    },
    [onRows, t],
  );

  const take = useCallback(
    (source: string, fileName?: string) => {
      setBook(null);
      takeRows(parseCsv(source).rows, fileName);
    },
    [takeRows],
  );

  function takeWorkbook(name: string, bytes: Uint8Array): void {
    const sheets = readXlsx(bytes).sheets.filter((s) => s.rows.length > 0);
    if (sheets.length === 0) {
      setBook(null);
      setError(t`The workbook has no rows on any sheet.`);
      return;
    }
    const index = pickSheet(sheets, sheetHint);
    setBook(sheets.length > 1 ? { name, sheets, index } : null);
    takeRows(sheets[index]?.rows ?? [], name);
  }

  async function onFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (isOleFile(bytes)) {
        setBook(null);
        setError(t`This is an old Excel file (.xls). Save it as .xlsx or CSV and choose it again.`);
        return;
      }
      if (looksLikeWorkbook(file.name, bytes)) takeWorkbook(file.name, bytes);
      else take(decodeText(bytes), file.name);
    } catch (e) {
      setBook(null);
      setError(
        e instanceof XlsxError
          ? t`The file could not be read as an Excel workbook (.xlsx).`
          : e instanceof Error
            ? e.message
            : String(e),
      );
    }
  }

  /**
   * Contracts §142: the template workbook — every import's sheet in one .xlsx with drop-downs
   * and formats — built here, in the browser, and saved like an export (the share sheet in the
   * app). The module is loaded on the first click so the import pages stay light.
   */
  async function saveWorkbook(): Promise<void> {
    try {
      const { TEMPLATE_WORKBOOK_NAME, XLSX_MIME, buildTemplateWorkbook } = await import(
        "../lib/excel-templates.ts"
      );
      await saveBlob(
        new Blob([buildTemplateWorkbook()], { type: XLSX_MIME }),
        TEMPLATE_WORKBOOK_NAME,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function onSheet(index: number): void {
    if (!book) return;
    setBook({ ...book, index });
    takeRows(book.sheets[index]?.rows ?? [], book.name);
  }

  return (
    <section className="csv-source settings__panel" aria-label={t`CSV source`}>
      <Field
        label={t`CSV or Excel file`}
        htmlFor={fileId}
        hint={t`CSV (comma or semicolon separated, UTF-8) or an Excel workbook (.xlsx).`}
      >
        <input
          id={fileId}
          type="file"
          accept=".csv,.xlsx,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          onChange={(e) => void onFile(e)}
          className="csv-source__file"
          data-testid="csv-file"
        />
      </Field>
      {book ? (
        <Field
          label={t`Sheet`}
          htmlFor={sheetId}
          hint={t`The workbook has several sheets; the rows come from this one.`}
        >
          <Select
            id={sheetId}
            value={String(book.index)}
            data-testid="xlsx-sheet"
            onChange={(e) => onSheet(Number(e.target.value))}
          >
            {book.sheets.map((s, i) => (
              <option key={s.name} value={String(i)}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      <Field label={t`Or paste the rows`} htmlFor={pasteId}>
        <Textarea
          id={pasteId}
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={6}
          placeholder={placeholder}
          className="ui-mono csv-source__paste"
          spellCheck={false}
        />
      </Field>
      <div className="settings__form-actions">
        <Button onClick={() => take(text)} disabled={text.trim() === ""}>
          <Trans>Read the pasted rows</Trans>
        </Button>
        {template && templateHref ? (
          <a href={templateHref} download={template.name} className="csv-source__template">
            <Trans>Download a template</Trans>
          </a>
        ) : null}
        {template ? (
          <Button
            variant="secondary"
            onClick={() => void saveWorkbook()}
            data-testid="xlsx-template"
          >
            <Trans>Excel workbook</Trans>
          </Button>
        ) : null}
      </div>
      {error ? (
        <p className="asset__error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export interface MappingProps<F extends string> {
  header: readonly string[];
  sample: readonly string[] | undefined;
  mapping: ReadonlyArray<F | null>;
  fields: ReadonlyArray<{ value: F; label: string }>;
  onChange: (mapping: Array<F | null>) => void;
}

/** Step 2: which column fills which field (auto-matched, changeable). */
export function ColumnMapping<F extends string>({
  header,
  sample,
  mapping,
  fields,
  onChange,
}: MappingProps<F>) {
  const { t } = useLingui();
  return (
    <div className="ui-table-scroll">
      <table className="ui-table csv-map" data-testid="csv-mapping">
        <caption className="ui-visually-hidden">{t`Columns`}</caption>
        <thead>
          <tr>
            <th scope="col">{t`Column in the file`}</th>
            <th scope="col">{t`First row`}</th>
            <th scope="col">{t`Field`}</th>
          </tr>
        </thead>
        <tbody>
          {header.map((h, i) => {
            const n = i + 1;
            const column = h.trim() === "" ? t`Column ${n}` : h;
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
              <tr key={i}>
                <th scope="row" className="csv-map__head">
                  {column}
                </th>
                <td className="csv-map__sample ui-muted">{sample?.[i] ?? ""}</td>
                <td>
                  <Select
                    aria-label={t`Field for ${column}`}
                    value={mapping[i] ?? ""}
                    onChange={(e) => {
                      const next = [...mapping];
                      const value = (e.target.value || null) as F | null;
                      // a field fills from one column: the other column that had it lets go
                      if (value) {
                        const before = next.indexOf(value);
                        if (before >= 0) next[before] = null;
                      }
                      next[i] = value;
                      onChange(next);
                    }}
                  >
                    <option value="">{t`Ignore`}</option>
                    {fields.map((f) => (
                      <option key={f.value} value={f.value}>
                        {f.label}
                      </option>
                    ))}
                  </Select>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export interface ImportWriteInput {
  entity: string;
  entity_id: string;
  /** `append` for the opening-stock receipts of the parts import (contracts §35). */
  kind: "create" | "update" | "append";
  payload: Record<string, unknown>;
}

export type RunState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "offline" }
  | { phase: "writing"; done: number; total: number }
  | { phase: "written"; total: number; opIds: string[] }
  | { phase: "failed"; done: number; total: number; error: string };

/** How many writes go in one chunk; the server takes each chunk before the next is written. */
export const IMPORT_CHUNK = 25;

/**
 * Runs import writes in chunks through `useSync().writeMany` (one transaction per chunk, contracts
 * §71.3: creates and updates in the same chunks). After each chunk one sync round runs to the end, so the server takes a few hundred ops as a series of small pushes (other devices'
 * pushes get their turn in between) and the progress follows the server. `status` follows the
 * written ops: still waiting in the outbox, refused (Needs attention), confirmed.
 */
export function useImportRunner() {
  const sync = useSync();
  const [state, setState] = useState<RunState>({ phase: "idle" });
  const running = useRef(false);

  const run = useCallback(
    async (writes: readonly ImportWriteInput[]) => {
      if (running.current) return;
      running.current = true;
      setState({ phase: "checking" });
      try {
        await fetchHealth();
      } catch {
        setState({ phase: "offline" });
        running.current = false;
        return;
      }
      const opIds: string[] = [];
      let done = 0;
      try {
        // Contracts §108.10: one reason for the whole import (an update of finished records).
        let reason: string | undefined;
        if (sync.changeReasonNeeded(writes)) {
          const asked = await sync.askChangeReason();
          if (asked === null) {
            setState({ phase: "idle" });
            return;
          }
          reason = asked;
        }
        for (let i = 0; i < writes.length; i += IMPORT_CHUNK) {
          const chunk = writes.slice(i, i + IMPORT_CHUNK);
          const ops: Op[] = await sync.writeMany(chunk, reason ? { reason } : undefined);
          for (const op of ops) opIds.push(op.op_id);
          done += chunk.length;
          setState({ phase: "writing", done, total: writes.length });
          // A failed round (the connection dropped) does not stop the import: the ops stay queued.
          await sync.syncNow().catch(() => undefined);
        }
        setState({ phase: "written", total: writes.length, opIds });
        sync.syncNow().catch(() => undefined);
      } catch (e) {
        setState({
          phase: "failed",
          done,
          total: writes.length,
          error: e instanceof Error ? e.message : String(e),
        });
      } finally {
        running.current = false;
      }
    },
    [sync],
  );

  const opIds = state.phase === "written" ? state.opIds : null;
  const { node, version } = sync;
  const status = useMemo(() => {
    if (!opIds || !node) return null;
    const ids = new Set(opIds);
    const waiting = node.pendingOps().filter((op) => ids.has(op.op_id)).length;
    const refused = node.attention().filter((a) => ids.has(a.op.op_id)).length;
    return { waiting, refused, confirmed: opIds.length - waiting - refused, version };
  }, [opIds, node, version]);

  return { state, run, status };
}

/** A progress bar with its text. */
export function ImportProgress({ done, total }: { done: number; total: number }) {
  const { t } = useLingui();
  return (
    <div className="csv-progress" aria-live="polite">
      <progress value={done} max={total} aria-label={t`Import progress`} />
      <span className="ui-mono">
        {done} / {total}
      </span>
    </div>
  );
}

/** The run stopped part way (the device locked, the database failed): what was written stays queued. */
export function ImportFailed({
  done,
  total,
  error,
}: {
  done: number;
  total: number;
  error: string;
}) {
  return (
    <p className="asset__error" role="alert">
      <Trans>
        The import stopped after {done} of {total} changes: {error}
      </Trans>
    </p>
  );
}

/** Contracts §71.1: what a row whose key matches an existing record does. */
export function ImportModeChoice({
  value,
  onChange,
  hint,
}: {
  value: ImportMode;
  onChange: (mode: ImportMode) => void;
  /** What the update means for this import (its key, what it never changes). */
  hint?: ReactNode;
}) {
  const name = useId();
  return (
    <fieldset className="csv-mode" data-testid="import-mode">
      <legend className="csv-mode__legend">
        <Trans>When a record already exists:</Trans>
      </legend>
      <label className="settings__check">
        <input
          type="radio"
          name={name}
          value="report"
          checked={value === "report"}
          onChange={() => onChange("report")}
        />
        <Trans>Report it as a problem</Trans>
      </label>
      <label className="settings__check">
        <input
          type="radio"
          name={name}
          value="update"
          checked={value === "update"}
          onChange={() => onChange("update")}
        />
        <Trans>Update it from the file</Trans>
      </label>
      {value === "update" ? (
        <p className="ui-muted csv-help">
          <Trans>
            Only the columns the file has are read, and in them only the cells that are not empty:
            an empty cell leaves the field as it is. Only the fields that differ are sent.
          </Trans>{" "}
          {hint}
        </p>
      ) : null}
    </fieldset>
  );
}

/** Contracts §71.3: «12 new, 30 updated, 58 unchanged, 2 problems». */
export function ActionCountsLine({ counts }: { counts: ActionCounts }) {
  return (
    <p className="csv-actions" data-testid="import-actions">
      <Plural value={counts.new} one="# new" other="# new" />
      {", "}
      <Plural value={counts.update} one="# updated" other="# updated" />
      {", "}
      <Plural value={counts.unchanged} one="# unchanged" other="# unchanged" />
      {", "}
      <Plural value={counts.problem} one="# problem" other="# problems" />
    </p>
  );
}

/** One change of an update as the preview shows it: the field's label, old → new. */
export interface ShownChange {
  label: string;
  from: string;
  to: string;
}

/** Contracts §71.3: the Action cell — New / Update (the fields, old → new) / Unchanged / Problem. */
export function ImportActionCell({
  action,
  changes,
}: {
  action: RowAction;
  changes: readonly ShownChange[];
}) {
  const { t } = useLingui();
  const n = changes.length;
  return (
    <td data-testid="import-action" data-action={action}>
      {action === "new" ? <span className="csv-action--new">{t`New`}</span> : null}
      {action === "unchanged" ? <span className="ui-muted">{t`Unchanged`}</span> : null}
      {action === "problem" ? <span className="csv-action--problem">{t`Problem`}</span> : null}
      {action === "update" ? (
        <details className="csv-changes">
          <summary>
            <Trans>
              Update · <Plural value={n} one="# field" other="# fields" />
            </Trans>
          </summary>
          <ul>
            {changes.map((c) => (
              <li key={c.label}>
                <span className="csv-changes__field">{c.label}:</span>{" "}
                <span className="csv-changes__from">{c.from === "" ? "—" : c.from}</span> →{" "}
                <span className="csv-changes__to">{c.to}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </td>
  );
}

/** The result screen keeps the problems: each refused row and what was wrong (contracts §71.3). */
export function ImportProblemList<P>({
  rows,
  text,
}: {
  rows: readonly { row: number; problems: readonly P[] }[];
  text: (p: P) => string;
}) {
  const refused = rows.filter((r) => r.problems.length > 0);
  if (refused.length === 0) return null;
  return (
    <ul className="csv-problems" data-testid="import-summary-problems">
      {refused.map((r) => {
        const row = r.row;
        return (
          <li key={row}>
            <Trans>Row {row}:</Trans> {r.problems.map(text).join(" ")}
          </li>
        );
      })}
    </ul>
  );
}

/** The names of the sources: products, never translated (contracts §82.3). */
const SOURCE_NAMES: Record<ImportSource, string> = {
  linekeeper: "LineKeeper",
  maintainx: "MaintainX",
  upkeep: "UpKeep",
  limble: "Limble",
  fiix: "Fiix",
};

/**
 * Contracts §82.3: which system wrote the file — LineKeeper (our columns) or another CMMS whose
 * export columns and values are mapped from its published documentation.
 */
export function SourceChoice({
  kind,
  value,
  onChange,
}: {
  kind: ImportKind;
  value: ImportSource;
  onChange: (source: ImportSource) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  return (
    <div className="csv-source-choice">
      <Field
        label={t`Source`}
        htmlFor={id}
        hint={t`The system the file comes from. Another system's columns and values are matched from its published export documentation: check the preview before you import.`}
      >
        <Select
          id={id}
          value={value}
          data-testid="import-source"
          onChange={(e) => {
            if (isImportSource(e.target.value)) onChange(e.target.value);
          }}
        >
          {sourcesFor(kind).map((s) => (
            <option key={s} value={s}>
              {SOURCE_NAMES[s]}
            </option>
          ))}
        </Select>
      </Field>
    </div>
  );
}

/** Contracts §82.3: «Not imported: …» — the columns that fill no field. */
export function NotImportedLine({
  header,
  mapping,
}: {
  header: readonly string[];
  mapping: ReadonlyArray<string | null>;
}) {
  const names = notImported(header, mapping);
  if (names.length === 0) return null;
  const list = names.join(", ");
  return (
    <p className="ui-muted csv-help" data-testid="import-not-imported">
      <Trans>Not imported: {list}</Trans>
    </p>
  );
}
