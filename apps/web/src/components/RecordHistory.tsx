// **History** on a record's page (contracts §117.13–117.15): a small button in the page header and
// a sheet of lines — who, when, what changed — newest first, read from the server's change log
// (`GET /api/history/:entity/:id`). Online only: the phone keeps no history of its own, offline
// the sheet says so. The server decides what the person may see; the words here come from the
// same label functions the pages use.

import { Trans, useLingui } from "@lingui/react/macro";
import type { OpKind } from "@lkup/schema";
import { Button, Dialog, type PageMenuItem } from "@lkup/ui";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import {
  recordLabel,
  useAnswerWords,
  useEntityKindLabel,
  useValueWords,
} from "../lib/attention-words.tsx";
import { useSiteZone } from "../lib/budgets.ts";
import { useOnline } from "../lib/doc-open.ts";
import { useEnumLabels, useFieldLabels } from "../lib/field-labels.tsx";
import {
  componentTransitionOf,
  type HistoryAnswer,
  type HistoryLine,
  type HistoryRow,
  historyFieldRows,
  isLongValue,
  syncedLate,
  useHistoryApi,
} from "../lib/history.ts";
import { transitionHoldText, useHoldReasonDefs } from "../lib/hold-reasons.ts";
import { useAuthorNames, useWoLabels } from "../lib/work-orders.tsx";
import { formatDateTime } from "../pages/settings/shared.tsx";
import { fieldString, useStore } from "../sync/replica.ts";
import { SyncError } from "../sync/transport.ts";
import "./record-history.css";

type Load =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "error" }
  | {
      kind: "ready";
      lines: HistoryLine[];
      next: number | null;
      complete: boolean;
      since: number | null;
      more: "idle" | "loading" | "error";
    };

/**
 * The sheet and the way to open it, for the button and for the page's «⋯» menu: `open()` shows
 * the sheet, `element` is the sheet while it is open.
 */
function useHistorySheet(entity: string, id: string): { open: () => void; element: ReactNode } {
  const [shown, setShown] = useState(false);
  const open = useCallback(() => setShown(true), []);
  const element = shown ? (
    <HistorySheet entity={entity} id={id} onClose={() => setShown(false)} />
  ) : null;
  return { open, element };
}

/**
 * The «History» button of a record's page header. `testId` tells a second one on the same page (a
 * stop in the Downtime block, contracts §147.6) from the page's own.
 */
export function RecordHistoryButton({
  entity,
  id,
  testId = "record-history",
}: {
  entity: string;
  id: string;
  testId?: string;
}) {
  const { t } = useLingui();
  const { open, element } = useHistorySheet(entity, id);
  return (
    <>
      <Button size="sm" onClick={open} data-testid={testId}>
        {t`History`}
      </Button>
      {element}
    </>
  );
}

/**
 * «History» as a row of the page's «⋯» menu (contracts §182.7): `items` go to `PageHeader`'s
 * `menu`, the page renders `element` (the sheet) anywhere outside the header. The button above
 * stays for the pages that keep it.
 */
export function useRecordHistoryItem(
  entity: string,
  id: string,
  testId = "record-history",
): { items: PageMenuItem[]; element: ReactNode } {
  const { t } = useLingui();
  const { open, element } = useHistorySheet(entity, id);
  const label = t`History`;
  const items = useMemo<PageMenuItem[]>(
    () => [{ key: "history", label, onSelect: open, testId }],
    [label, open, testId],
  );
  return { items, element };
}

function HistorySheet({
  entity,
  id,
  onClose,
}: {
  entity: string;
  id: string;
  onClose: () => void;
}) {
  const { t, i18n } = useLingui();
  const api = useHistoryApi();
  const online = useOnline();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new attempt asks again.
  useEffect(() => {
    if (!online) return;
    let live = true;
    setLoad({ kind: "loading" });
    api
      .page(entity, id)
      .then((body) => {
        if (!live) return;
        setLoad({
          kind: "ready",
          lines: body.lines,
          next: body.next,
          complete: body.complete,
          since: body.since,
          more: "idle",
        });
      })
      .catch((e: unknown) => {
        if (!live) return;
        setLoad({ kind: e instanceof SyncError && e.status === 404 ? "missing" : "error" });
      });
    return () => {
      live = false;
    };
  }, [api, entity, id, online, attempt]);

  const more = useCallback(
    async (from: Extract<Load, { kind: "ready" }>) => {
      if (from.next === null || from.more === "loading") return;
      setLoad({ ...from, more: "loading" });
      try {
        const body: HistoryAnswer = await api.page(entity, id, { before: from.next });
        setLoad({
          kind: "ready",
          lines: [...from.lines, ...body.lines],
          next: body.next,
          complete: body.complete,
          since: body.since,
          more: "idle",
        });
      } catch {
        setLoad({ ...from, more: "error" });
      }
    },
    [api, entity, id],
  );

  let body: ReactNode;
  if (!online) {
    body = (
      <p className="history__state" data-testid="history-state" data-state="offline">
        <Trans>History needs the server. Connect and try again.</Trans>
      </p>
    );
  } else if (load.kind === "loading") {
    body = (
      <p className="history__state" data-testid="history-state" data-state="loading">
        <Trans>Loading history…</Trans>
      </p>
    );
  } else if (load.kind === "missing") {
    body = (
      <p className="history__state" data-testid="history-state" data-state="missing">
        <Trans>The server has no history for this record yet. Sync and try again.</Trans>
      </p>
    );
  } else if (load.kind === "error") {
    body = (
      <div className="history__state" data-testid="history-state" data-state="error">
        <p>
          <Trans>Could not load the history.</Trans>
        </p>
        <Button size="sm" onClick={() => setAttempt((n) => n + 1)} data-testid="history-retry">
          {t`Try again`}
        </Button>
      </div>
    );
  } else if (load.lines.length === 0 && load.next === null) {
    body = (
      <p className="history__state" data-testid="history-state" data-state="empty">
        <Trans>No changes recorded yet.</Trans>
      </p>
    );
  } else {
    const ready = load;
    const date = ready.since === null ? null : formatDateTime(ready.since, i18n.locale);
    const begins =
      date === null
        ? t`Earlier changes are not in the history.`
        : t`Earlier changes are not in the history (it begins ${date}).`;
    body = (
      <>
        <ol className="history__lines" data-testid="history-lines">
          {ready.lines.map((line) => (
            <HistoryLineView key={line.id} line={line} root={{ entity, id }} />
          ))}
        </ol>
        {ready.next !== null ? (
          <div className="history__more">
            <Button
              size="sm"
              disabled={ready.more === "loading"}
              onClick={() => void more(ready)}
              data-testid="history-more"
            >
              {t`More`}
            </Button>
            {ready.more === "error" ? (
              <span className="ui-field__error" role="alert">
                <Trans>Could not load the history.</Trans>
              </span>
            ) : null}
          </div>
        ) : !ready.complete ? (
          <p className="history__begins" data-testid="history-begins">
            {begins}
          </p>
        ) : null}
      </>
    );
  }

  return (
    <Dialog
      title={t`History`}
      onClose={onClose}
      closeLabel={t`Close`}
      data-testid="history-sheet"
      actions={
        <Button onClick={onClose} data-testid="history-close">
          {t`Close`}
        </Button>
      }
    >
      <div className="history">{body}</div>
    </Dialog>
  );
}

/** The kind of op whose payload schema describes a line's fields (for the value words). */
function opKindOf(kind: HistoryLine["kind"]): OpKind {
  return kind === "create" || kind === "append" || kind === "retract" ? kind : "update";
}

function afterOf(fields: HistoryLine["fields"], name: string): unknown {
  return fields.find((f) => f.field === name)?.after;
}

/** A field's text after the change; empty for anything else (null, a number, a length marker). */
function textOf(line: HistoryLine, name: string): string {
  const value = afterOf(line.fields, name);
  return typeof value === "string" ? value : "";
}

function HistoryLineView({
  line,
  root,
}: {
  line: HistoryLine;
  root: { entity: string; id: string };
}) {
  const { t, i18n } = useLingui();
  const store = useStore();
  const authors = useAuthorNames();
  const fieldLabel = useFieldLabels();
  const enumLabel = useEnumLabels();
  const kindLabel = useEntityKindLabel();
  const valueWords = useValueWords();
  const answerWords = useAnswerWords();
  const holdDefs = useHoldReasonDefs();
  const woLabels = useWoLabels();
  // A day in a line (an hour's «Day worked») reads in the zone of the site the open record is at.
  const zone = useSiteZone(fieldString(store?.get(root.entity, root.id), "site_id") ?? null);

  const reason = line.reason;
  const own = line.entity === root.entity && line.entity_id === root.id;
  const rows = historyFieldRows(line, root);
  const setStyle = line.kind === "create" || line.kind === "append";

  // Who · node · when · synced.
  const nodeWord = ((): string | null => {
    switch (line.node) {
      case "phone":
        return t`Phone`;
      case "browser":
        return t`Browser`;
      case "station":
        return t`Station`;
      case "api_token":
        return t`API token`;
      case "contractor_link":
        return t`Contractor link`;
      case "survey_link":
        return t`Survey link`;
      case "telegram":
        return t`Telegram`;
      case "cloud":
        return t`Cloud`;
      default:
        return null;
    }
  })();
  // Contracts §119.16: a change a rule made reads «Server · rule {name}», «Server · a rule» for a reader
  // who may not see its name; the rest are people (or the server itself).
  // Contracts §147.6: a change the bridge made reads «Server · LineKeeper device {name}», «Server · a
  // LineKeeper device» when the name is not for this reader.
  const name = line.rule?.name ?? null;
  const deviceName = line.device?.name ?? null;
  const who = line.rule
    ? name
      ? t`Server · rule ${name}`
      : t`Server · a rule`
    : line.device
      ? deviceName
        ? t`Server · LineKeeper device ${deviceName}`
        : t`Server · a LineKeeper device`
      : (authors.get(line.actor_id) ?? t`Someone`);
  const when = formatDateTime(line.at, i18n.locale);
  const time = formatDateTime(line.received_at, i18n.locale);
  const synced = syncedLate(line) ? t`synced ${time}` : null;
  const whoLine = [who, nodeWord, when, synced].filter((p): p is string => p !== null);

  /** A row in words: «Priority: Medium → High», «Priority: High», «Notes changed», «Notes». */
  const rowText = (row: HistoryRow): string => {
    const label = labelOf(row.field);
    const kind = opKindOf(line.kind);
    const was = row.changed
      ? null
      : valueWords(store, line.entity, kind, row.field, row.before, zone);
    const now = row.changed
      ? null
      : valueWords(store, line.entity, kind, row.field, row.after, zone);
    const nameless = row.changed || now === null || (!setStyle && was === null);
    if (nameless) return setStyle ? label : t`${label} changed`;
    return setStyle ? `${label}: ${now}` : `${label}: ${was} → ${now}`;
  };

  /** The label of a column; a custom field's value by the definition it answers. */
  const labelOf = (field: string): string => {
    if (line.entity === "custom_field_value" && field === "value") {
      const defId =
        afterOf(line.fields, "def_id") ??
        store?.get("custom_field_value", line.entity_id)?.fields.def_id;
      const def = typeof defId === "string" ? store?.get("custom_field_def", defId) : undefined;
      const named = recordLabel("custom_field_def", def);
      if (named) return named;
    }
    return fieldLabel(field);
  };

  /** The heading of a line about a record that hangs under the one whose page is open. */
  const childHeading = (): string => {
    if (isStatusLine(line)) {
      const from = enumLabel("wo_status_transition", "from_status", textOf(line, "from_status"));
      const to = enumLabel("wo_status_transition", "to_status", textOf(line, "to_status"));
      const status = t`Status: ${from} → ${to}`;
      const reason = textOf(line, "reason");
      if (reason === "") return status;
      // A hold reason has words — a hold of the plant's own reason is named through the row's
      // `reason_def_id`, as the Timeline does (contracts §112.4): the def's label, «(removed)» for a
      // deleted one, «Other» for a row of before migration 0056 or a def this device does not hold.
      // A reopen reason is what the person typed.
      const said =
        textOf(line, "to_status") === "on_hold"
          ? (transitionHoldText(
              {
                to_status: "on_hold",
                reason,
                reason_def_id: afterOf(line.fields, "reason_def_id"),
              },
              holdDefs,
              woLabels.holdReason,
              (label) => t`${label} (removed)`,
            ) ?? enumLabel("work_order", "hold_reason", reason))
          : reason;
      return `${status} — ${said}`;
    }
    if (isCommentLine(line)) {
      // Contracts §166.2: a mechanic's «Seen» on a remark reads as itself, not as a comment.
      if (textOf(line, "kind") === "seen") return t`Seen`;
      const body = textOf(line, "body");
      // Contracts §166.3: the mechanic's quick fix on a remark, with what they wrote or said.
      if (textOf(line, "kind") === "fixed") return body !== "" ? t`Fixed: ${body}` : t`Fixed`;
      return body !== "" ? t`Comment added: ${body}` : t`Comment added`;
    }
    if (isAnswerLine(line)) {
      const payload: Record<string, unknown> = {};
      for (const f of line.fields) payload[f.field] = isLongValue(f.after) ? null : f.after;
      return answerWords(store, payload, root.entity === "work_order" ? root.id : null);
    }
    const kind = kindLabel(line.entity);
    switch (line.kind) {
      case "create":
      case "append":
        return t`${kind} added`;
      case "update":
        return t`${kind} changed`;
      case "delete":
        return t`${kind} deleted`;
      case "restore":
        return t`${kind} restored`;
      default:
        return t`${kind} retracted`;
    }
  };

  // The heading of the line.
  let heading: string | null = null;
  if (own && line.kind === "create")
    heading = t({ message: "Created", context: "history of a record" });
  else if (own && line.kind === "delete") heading = t`Deleted`;
  else if (own && line.kind === "restore") heading = t`Restored`;
  else if (own && componentTransitionOf(line) === "sent_for_repair") heading = t`Sent for repair`;
  else if (own && componentTransitionOf(line) === "back_in_stock") heading = t`Back in stock`;
  else if (!own) heading = childHeading();
  const rowsShown = isStatusLine(line) || isCommentLine(line) || isAnswerLine(line) ? [] : rows;
  // A work order's own update that only moved its status says nothing here: the transition line
  // beside it does.
  if (heading === null && rowsShown.length === 0) return null;

  return (
    <li
      className="history__line"
      data-testid="history-line"
      data-entity={line.entity}
      data-kind={line.kind}
    >
      <p className="history__who" data-testid="history-who">
        {whoLine.map((part, i) => (
          <span
            key={part}
            className={synced !== null && i === whoLine.length - 1 ? "history__late" : undefined}
            data-testid={
              i === 0
                ? line.rule
                  ? "history-rule"
                  : line.device
                    ? "history-device"
                    : undefined
                : undefined
            }
          >
            {i > 0 ? " · " : ""}
            {part}
          </span>
        ))}
      </p>
      <div className="history__what" data-testid="history-what">
        {heading !== null ? <span className="history__head">{heading}</span> : null}
        {rowsShown.length > 0 ? (
          <ul className="history__fields">
            {rowsShown.map((row) => (
              <li key={row.field} data-testid="history-field" data-field={row.field}>
                {rowText(row)}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {reason !== null ? (
        <p className="history__reason" data-testid="history-reason">
          {t`Reason: ${reason}`}
        </p>
      ) : null}
    </li>
  );
}

function isStatusLine(line: HistoryLine): boolean {
  return line.entity === "wo_status_transition" && line.kind === "append";
}
function isCommentLine(line: HistoryLine): boolean {
  return line.entity === "comment" && line.kind === "append";
}
function isAnswerLine(line: HistoryLine): boolean {
  return line.entity === "checklist_result" && line.kind === "append";
}
