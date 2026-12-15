// The checklist on a work order page (contracts §24, §38; docs/DESIGN_NAV.md item 5): the items of
// the work order's `checklist_snapshot` — what a PM schedule's generator copied in — each with
// Pass / Fail, a short text, a number with its unit and limits (red "Out of limits" when outside;
// the answer is still written, the server decides what follows) or a photo (Add photo → the
// attachment on the work order and the answer naming the same hash, decision 5 of part VII),
// written as `checklist_result` appends through `useSync().writeMany`. The newest answer per item
// wins; answering again is a new row. Whoever may update the work order answers (an operator only
// on one assigned to them, the matrix); the rest see the answers. Required items block Done.
// Under an answer the server acts on — a reading out of limits, or a Fail on an item with
// `fail_creates_wo` (contracts §48) — the row says a corrective work order will be created and
// links it once it has arrived (its id derives from the answer, as on the server).
// Contracts §53: the header names the procedure and its version ("Procedure: Guard check v2");
// sections are headings; an item whose `show_if` is not met is not rendered (it shows again when
// the verdict flips — `visibleItemIds`, the authority's own function; contracts §59.1: an answer a
// change of its conditions hid is spent, so the item shows again empty — `checklistAnswers`); a
// signature item opens the signature pad and writes the drawing (an `attachment_link` with the
// PNG) and the answer `{ blob_sha, text: <typed name> }` in one `writeMany`, like a photo answer;
// a signed item shows the drawing, the name and "Signed by <person> · <time>".
// Numbers (the phone check of 0.13.0, finding 4): the visible answerable items are numbered 1, 2, 3
// in order — a hidden conditional item takes no number, a section never has one — and the same
// numbers name the condition ("Shown because 1. …") and the Done sheet's required items.
// Contracts §60.1: every answer is one `writeMany`; on a work order still `open` (as the device sees
// it at that moment) the answer of a person who may change its status brings the Start along —
// `checklistAutoStart` of `@lkup/sync`, the same writes as the Start button, marked `_auto` —
// so the first answer starts the work order and later ones find it started.
// Contracts §62 (rounds): on a work order with several assets the page shows the checklist of one
// asset at a time (`RoundChecklist.tsx` picks it); its answers carry the asset (`asset_id`; none
// for the main asset, as before), what counts is read for that asset alone, and a failed item's
// corrective is the one for that asset.

import "./procedures.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { haptic } from "@lkup/mobile";
import { type ChecklistItem, signatureMeaningOf, ulidTail } from "@lkup/schema";
import {
  type AnswerSlot,
  checklistAutoStart,
  correctiveWorkOrderId,
  type LocalWrite,
} from "@lkup/sync";
import { Button } from "@lkup/ui";
import {
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
} from "react";
import { Link } from "react-router";
import { BlobTooLargeError, useAttachWith, useBlobSrc } from "../lib/blobs.ts";
import { useElectronicRecords } from "../lib/electronic-records.ts";
import { useMeaningWords } from "../lib/esign-words.tsx";
import {
  type ChecklistAnswer,
  checklistAnswers,
  checklistOf,
  formatLimits,
  formatReading,
  isOutOfLimits,
  latestAnswers,
  missingRequired,
  needsCorrective,
  parseReading,
  unansweredItems,
} from "../lib/pm.ts";
import { usePersonNames } from "../lib/work-orders.tsx";
import { formatDateTime } from "../pages/settings/shared.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useRecord, useReplica } from "../sync/replica.ts";
import { SignaturePad } from "./SignaturePad.tsx";
import { SignPasswordDialog } from "./SignPasswordDialog.tsx";

export interface ChecklistState {
  /** The answerable items (no sections), in order: what the numbers count. */
  items: ChecklistItem[];
  /** Every item with the sections, in order: what the list shows. */
  entries: ChecklistItem[];
  /** Ids of the items visible over the answers that count (contracts §53, §59.1). */
  visible: Set<string>;
  /** The number of each visible answerable item: 1, 2, 3 … with hidden items skipped. */
  numbers: Map<string, number>;
  /** The answer that counts per item: a spent one is left out (contracts §59.1). */
  answers: Map<string, ChecklistAnswer>;
  /** Visible answerable items without an answer. */
  unanswered: number;
  /** Visible required items without a live answer: Done waits for them (contracts §38, §53). */
  missingRequired: ChecklistItem[];
  /** The copy's version and, when it came from a procedure, its id and title (contracts §53). */
  version: number;
  procedureId: string | null;
  procedureTitle: string | null;
  /** Whether any live answer exists: the copy is locked from then on (`checklist_locked`). */
  answered: boolean;
  /** The asset of a round these answers are for (contracts §62); null = the main asset. */
  assetKey: string | null;
}

/**
 * The work order's checklist and its newest answers; empty when it has none. `slot` (contracts
 * §62.3): one asset of a round — only its answers are read.
 */
export function useChecklist(
  workOrderId: string,
  snapshot: unknown,
  slot?: AnswerSlot,
): ChecklistState {
  const rows = useReplica("checklist_result");
  const slotKey = slot?.key ?? null;
  const slotMain = slot?.main ?? null;
  return useMemo(() => {
    const copy = checklistOf(snapshot);
    const entries = copy?.items ?? [];
    const items = entries.filter((i) => i.kind !== "section");
    // Contracts §59.1: the answers that count — a spent answer is not the item's answer.
    const { answers, visible } = checklistAnswers(
      rows,
      workOrderId,
      entries,
      slotKey === null ? undefined : { key: slotKey, main: slotMain },
    );
    return {
      items,
      entries,
      visible,
      numbers: itemNumbers(items, visible),
      answers,
      unanswered: unansweredItems(entries, answers).length,
      missingRequired: missingRequired(entries, answers),
      version: copy?.version ?? 1,
      procedureId: copy?.procedure_id ?? null,
      procedureTitle: copy?.procedure_title ?? null,
      answered: latestAnswers(rows, workOrderId).size > 0,
      assetKey: slotKey,
    };
  }, [rows, workOrderId, snapshot, slotKey, slotMain]);
}

/** Work orders whose auto-start is being written: an answer meanwhile does not start them again. */
const startingNow = new Set<string>();

/** Builds an answer's writes; `start()` gives the Start it brings along (empty, or two writes). */
export type AnswerWrite<T> = (start: () => LocalWrite[]) => Promise<T>;

/**
 * Contracts §60.1: runs one answer write with the Start it brings along. `start()` is read when
 * the answer's ops are built — against the work order as the device holds it then, pending ops
 * included (`checklistAutoStart`) — so only the first answer on an `open` work order starts it;
 * while that write is in flight, a second answer does not start it again.
 */
export function useAutoStart(workOrderId: string): <T>(write: AnswerWrite<T>) => Promise<T> {
  const sync = useSync();
  const actor = useActor();
  return useCallback(
    async <T,>(write: AnswerWrite<T>): Promise<T> => {
      let claimed = false;
      const start = (): LocalWrite[] => {
        if (claimed || startingNow.has(workOrderId)) return [];
        const writes = checklistAutoStart({
          workOrder: sync.node?.get("work_order", workOrderId),
          actor,
          now: Date.now(),
        });
        if (writes.length > 0) {
          startingNow.add(workOrderId);
          claimed = true;
        }
        return writes;
      };
      try {
        return await write(start);
      } finally {
        if (claimed) startingNow.delete(workOrderId);
      }
    },
    [sync.node, actor, workOrderId],
  );
}

/** Consecutive numbers for the visible answerable items, in order (sections are not in `items`). */
export function itemNumbers(
  items: readonly ChecklistItem[],
  visible: ReadonlySet<string>,
): Map<string, number> {
  const numbers = new Map<string, number>();
  for (const item of items) if (visible.has(item.id)) numbers.set(item.id, numbers.size + 1);
  return numbers;
}

export function WoChecklist({
  workOrderId,
  checklist,
  mayAnswer,
  asset,
  children,
}: {
  workOrderId: string;
  checklist: ChecklistState;
  mayAnswer: boolean;
  /** A round's asset these answers are for (contracts §62): its name under the title. */
  asset?: string;
  /** What closes the section under the items: Replace procedure (contracts §53). */
  children?: ReactNode;
}) {
  const { items, entries, visible, numbers, answers, unanswered } = checklist;
  const [error, setError] = useState<string | null>(null);
  if (entries.length === 0) return null;
  const total = items.filter((i) => visible.has(i.id)).length;
  const answered = total - unanswered;
  const title = checklist.procedureTitle;
  const version = checklist.version;
  return (
    <section
      className="wo__section"
      aria-labelledby="wo-checklist-title"
      data-testid="wo-checklist"
    >
      <h2 id="wo-checklist-title" className="wo__section-title">
        <Trans>Checklist</Trans>
      </h2>
      {title !== null ? (
        <p className="ui-muted wo-checklist__procedure" data-testid="wo-checklist-procedure">
          {checklist.procedureId ? (
            <Trans>
              Procedure:{" "}
              <Link to={`/procedures/${checklist.procedureId}`}>
                {title} v{version}
              </Link>
            </Trans>
          ) : (
            <Trans>
              Procedure: {title} v{version}
            </Trans>
          )}
        </p>
      ) : null}
      {asset !== undefined ? (
        <p className="wo-checklist__asset" data-testid="wo-checklist-asset">
          <Trans>Asset: {asset}</Trans>
        </p>
      ) : null}
      <p className="ui-muted wo-checklist__progress" data-testid="wo-checklist-progress">
        <Trans>
          {answered} of {total} answered
        </Trans>
      </p>
      <ol className="wo-checklist">
        {entries.map((item) => {
          if (item.kind === "section") {
            return (
              <li
                key={item.id}
                className="wo-checklist__section"
                data-testid="wo-checklist-section"
                data-item={item.id}
              >
                {item.label}
              </li>
            );
          }
          const n = numbers.get(item.id);
          if (!visible.has(item.id) || n === undefined) return null;
          const target = item.show_if ? items.find((i) => i.id === item.show_if?.item) : undefined;
          // A shown item's condition names a shown pass/fail item (`visibleItemIds`).
          const m = target ? numbers.get(target.id) : undefined;
          return (
            <ChecklistRow
              key={`${checklist.assetKey ?? ""}|${item.id}`}
              n={n}
              item={item}
              answer={answers.get(item.id)}
              condition={target && m !== undefined ? { n: m, label: target.label } : undefined}
              workOrderId={workOrderId}
              assetKey={checklist.assetKey}
              mayAnswer={mayAnswer}
              onError={setError}
            />
          );
        })}
      </ol>
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The answer could not be saved: {error}</Trans>
        </p>
      ) : null}
      {children}
    </section>
  );
}

/** The `data-answer` mark of a row: what kind of answer it shows, or nothing. */
function answerMark(item: ChecklistItem, answer: ChecklistAnswer | undefined): string {
  switch (item.kind) {
    case "pass_fail":
      return answer?.pass === true ? "pass" : answer?.pass === false ? "fail" : "";
    case "number":
      return answer?.value === null || answer?.value === undefined ? "" : "number";
    case "photo":
      return answer?.blob_sha ? "photo" : "";
    case "signature":
      return answer?.blob_sha && (answer.text ?? "") !== "" ? "signature" : "";
    default:
      return (answer?.text ?? "") === "" ? "" : "text";
  }
}

function ChecklistRow({
  n,
  item,
  answer,
  condition,
  workOrderId,
  assetKey,
  mayAnswer,
  onError,
}: {
  n: number;
  item: ChecklistItem;
  answer: ChecklistAnswer | undefined;
  /** The pass/fail item this one waits for (contracts §53), when it has a `show_if`. */
  condition?: { n: number; label: string };
  workOrderId: string;
  /** A round's asset the answers are for (contracts §62); null = the main asset. */
  assetKey: string | null;
  mayAnswer: boolean;
  onError: (message: string | null) => void;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const attachWith = useAttachWith();
  const autoStart = useAutoStart(workOrderId);
  const people = usePersonNames();
  const textId = useId();
  const numberId = useId();
  const photoId = useId();
  const label = item.label;
  const current = answer?.text ?? "";
  const currentValue = answer?.value ?? null;
  const [draft, setDraft] = useState(current);
  const [numberDraft, setNumberDraft] = useState(
    currentValue === null ? "" : formatReading(currentValue),
  );
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [signing, setSigning] = useState(false);
  // Contracts §108.4: the drawing waiting for the signer's password (electronic records mode).
  const [pendingSign, setPendingSign] = useState<{ png: Blob; name: string } | null>(null);
  const records = useElectronicRecords();
  const meanings = useMeaningWords();
  const meaning = signatureMeaningOf(item);
  const self = sync.personId ? (people.get(sync.personId) ?? "") : "";
  // Contracts §62: an answer for a round's listed asset names it; the main asset's names none.
  const forAsset = assetKey === null ? {} : { asset_id: assetKey };

  // An answer that arrives from elsewhere shows unless this person is typing one.
  useEffect(() => {
    if (!editing) {
      setDraft(current);
      setNumberDraft(currentValue === null ? "" : formatReading(currentValue));
    }
  }, [current, currentValue, editing]);

  async function write(
    fields: { pass: boolean } | { text: string } | { value: number } | { blob_sha: string },
  ): Promise<void> {
    setBusy(true);
    onError(null);
    try {
      await autoStart((start) =>
        sync.writeMany([
          {
            entity: "checklist_result",
            kind: "append",
            payload: { work_order_id: workOrderId, item_id: item.id, ...fields, ...forAsset },
          },
          ...start(),
        ]),
      );
      haptic("success");
      setEditing(false);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function saveText(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const text = draft.trim();
    if (text === "" || text === current) {
      setEditing(false);
      return;
    }
    void write({ text });
  }

  function saveNumber(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const value = parseReading(numberDraft);
    if (value === null || value === currentValue) {
      setEditing(false);
      return;
    }
    void write({ value });
  }

  /**
   * Decision 5 of part VII: the photo rides the blob queue and the answer names its hash — the
   * attachment and the answer in one `writeMany` (contracts §53, STATUS → Decisions 28.09).
   */
  async function addPhoto(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    setBusy(true);
    onError(null);
    try {
      await autoStart((start) =>
        attachWith({ entity: "work_order", entity_id: workOrderId, kind: "photo", file }, (sha) => [
          {
            entity: "checklist_result",
            kind: "append",
            payload: { work_order_id: workOrderId, item_id: item.id, blob_sha: sha, ...forAsset },
          },
          ...start(),
        ]),
      );
    } catch (e) {
      const maxMb = e instanceof BlobTooLargeError ? e.maxMb : 0;
      onError(
        e instanceof BlobTooLargeError
          ? t`The photo is too large (at most ${maxMb} MB).`
          : e instanceof Error
            ? e.message
            : String(e),
      );
    } finally {
      input.value = "";
      setBusy(false);
    }
  }

  /**
   * Contracts §53: the drawing as a PNG attachment of the work order and the answer
   * `{ blob_sha, text: <typed name> }`, in one `writeMany`; who and when are the op's.
   */
  async function sign(png: Blob, name: string, proofId: string | null = null): Promise<void> {
    // Contracts §108.4: electronic records mode asks the password first (the dialog below).
    if (records && proofId === null) {
      setPendingSign({ png, name });
      return;
    }
    setBusy(true);
    onError(null);
    try {
      await autoStart((start) =>
        attachWith(
          { entity: "work_order", entity_id: workOrderId, kind: "document", file: png },
          (sha) => [
            {
              entity: "checklist_result",
              kind: "append",
              payload: {
                work_order_id: workOrderId,
                item_id: item.id,
                blob_sha: sha,
                text: name,
                ...forAsset,
                ...(proofId ? { proof_id: proofId } : {}),
              },
            },
            ...start(),
          ],
        ),
      );
      setSigning(false);
      setPendingSign(null);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const meta = answer ? (
    <span className="wo__event-meta ui-muted">
      {answer.by && people.get(answer.by) ? `${people.get(answer.by)} · ` : ""}
      {formatDateTime(answer.at, i18n.locale)}
    </span>
  ) : null;
  const limitsText = item.kind === "number" ? formatLimits(item) : "";
  // «150–180 °C»: the range never breaks at its dash on a narrow screen (contracts §61.5).
  const limits = (
    <>
      <span className="wo-checklist__range">{formatLimits({ min: item.min, max: item.max })}</span>
      {item.unit ? ` ${item.unit}` : ""}
    </>
  );
  const draftValue = parseReading(numberDraft);
  const shownValue = editing ? draftValue : currentValue;
  const out = shownValue !== null && isOutOfLimits(item, shownValue);

  return (
    <li
      className="wo-checklist__item"
      data-testid="wo-checklist-item"
      data-item={item.id}
      data-answer={answerMark(item, answer)}
      data-out={currentValue !== null && isOutOfLimits(item, currentValue) ? "true" : undefined}
    >
      <span className="wo-checklist__label">
        <span className="ui-mono ui-muted wo-checklist__n" data-testid="wo-checklist-n">
          {n}
        </span>{" "}
        {item.label}
        {item.required ? (
          <span className="wo-checklist__required" data-testid="wo-checklist-required">
            {t`required`}
          </span>
        ) : null}
      </span>
      {condition ? (
        <span className="ui-muted wo-checklist__cond" data-testid="wo-checklist-cond">
          {item.show_if?.answer === "pass"
            ? t`Shown because ${condition.n}. ${condition.label} is Pass`
            : t`Shown because ${condition.n}. ${condition.label} is Fail`}
        </span>
      ) : null}
      {item.kind === "signature" ? (
        <div className="wo-checklist__answer wo-checklist__signature">
          {answer?.blob_sha && (answer.text ?? "") !== "" ? (
            <SignedBy
              sha={answer.blob_sha}
              name={answer.text ?? ""}
              by={answer.by ? (people.get(answer.by) ?? t`Someone`) : ""}
              at={formatDateTime(answer.at, i18n.locale)}
              label={item.label}
              meaning={item.meaning || records ? meanings[meaning] : null}
            />
          ) : mayAnswer ? null : (
            <span className="ui-muted">{t`Not signed yet`}</span>
          )}
          {mayAnswer && signing ? (
            <SignaturePad
              label={item.label}
              defaultName={self}
              busy={busy}
              onSign={(png, name) => void sign(png, name)}
              onCancel={() => setSigning(false)}
            />
          ) : mayAnswer ? (
            <Button size="sm" onClick={() => setSigning(true)} data-testid="wo-checklist-sign">
              {answer?.blob_sha ? <Trans>Sign again</Trans> : <Trans>Sign</Trans>}
            </Button>
          ) : null}
          {pendingSign ? (
            <SignPasswordDialog
              workOrderId={workOrderId}
              itemId={item.id}
              assetId={assetKey}
              signer={self}
              meaning={meanings[meaning]}
              onProof={(proofId) => sign(pendingSign.png, pendingSign.name, proofId)}
              onCancel={() => setPendingSign(null)}
            />
          ) : null}
        </div>
      ) : item.kind === "pass_fail" ? (
        <div className="wo-checklist__answer">
          <fieldset className="wo-list__modes wo-checklist__verdict" aria-label={item.label}>
            <button
              type="button"
              className="wo-list__mode wo-checklist__pass"
              aria-pressed={answer?.pass === true}
              disabled={!mayAnswer || busy}
              onClick={() => (answer?.pass === true ? undefined : void write({ pass: true }))}
            >
              <Trans>Pass</Trans>
            </button>
            <button
              type="button"
              className="wo-list__mode wo-checklist__fail"
              aria-pressed={answer?.pass === false}
              disabled={!mayAnswer || busy}
              onClick={() => (answer?.pass === false ? undefined : void write({ pass: false }))}
            >
              <Trans>Fail</Trans>
            </button>
          </fieldset>
          {meta}
        </div>
      ) : item.kind === "number" ? (
        mayAnswer ? (
          <form className="wo-checklist__answer wo-checklist__number" onSubmit={saveNumber}>
            <label className="ui-visually-hidden" htmlFor={numberId}>
              {t`Reading for ${label}`}
            </label>
            <input
              id={numberId}
              className="ui-control ui-input wo-checklist__value"
              type="number"
              inputMode="decimal"
              step="any"
              value={numberDraft}
              aria-invalid={out || undefined}
              disabled={busy}
              onChange={(e) => {
                setNumberDraft(e.target.value);
                setEditing(true);
              }}
            />
            {item.unit ? <span className="wo-checklist__unit">{item.unit}</span> : null}
            {limitsText !== "" ? (
              <span className="ui-muted wo-checklist__limits">
                <Trans>limits {limits}</Trans>
              </span>
            ) : null}
            {out ? (
              <span className="wo-checklist__out" role="status" data-testid="wo-checklist-out">
                <Trans>Out of limits</Trans>
              </span>
            ) : null}
            <Button
              type="submit"
              size="sm"
              disabled={busy || draftValue === null || draftValue === currentValue}
            >
              <Trans>Save</Trans>
            </Button>
            {meta}
          </form>
        ) : (
          <div className="wo-checklist__answer">
            {currentValue === null ? (
              <span className="ui-muted">{t`No reading yet`}</span>
            ) : (
              <span className="wo__fact-text">
                {formatReading(currentValue)}
                {item.unit ? ` ${item.unit}` : ""}
              </span>
            )}
            {limitsText !== "" ? (
              <span className="ui-muted wo-checklist__limits">
                <Trans>limits {limits}</Trans>
              </span>
            ) : null}
            {out ? (
              <span className="wo-checklist__out" role="status" data-testid="wo-checklist-out">
                <Trans>Out of limits</Trans>
              </span>
            ) : null}
            {meta}
          </div>
        )
      ) : item.kind === "photo" ? (
        <div className="wo-checklist__answer wo-checklist__photo">
          {answer?.blob_sha ? <ChecklistPhoto sha={answer.blob_sha} label={item.label} /> : null}
          {mayAnswer ? (
            <>
              <input
                id={photoId}
                className="ui-visually-hidden"
                type="file"
                accept="image/*"
                capture="environment"
                disabled={busy}
                onChange={(e) => void addPhoto(e)}
                data-testid="wo-checklist-photo-input"
              />
              <label
                className="ui-btn ui-btn--secondary ui-btn--sm"
                htmlFor={photoId}
                aria-disabled={busy || undefined}
              >
                {busy ? (
                  <Trans>Saving…</Trans>
                ) : answer?.blob_sha ? (
                  <Trans>Replace photo</Trans>
                ) : (
                  <Trans>Add photo</Trans>
                )}
              </label>
            </>
          ) : answer?.blob_sha ? null : (
            <span className="ui-muted">{t`No photo yet`}</span>
          )}
          {meta}
        </div>
      ) : mayAnswer ? (
        <form className="wo-checklist__answer wo-checklist__text" onSubmit={saveText}>
          <label className="ui-visually-hidden" htmlFor={textId}>
            {t`Answer to ${label}`}
          </label>
          <input
            id={textId}
            className="ui-control ui-input"
            value={draft}
            maxLength={2_000}
            disabled={busy}
            onChange={(e) => {
              setDraft(e.target.value);
              setEditing(true);
            }}
          />
          <Button
            type="submit"
            size="sm"
            disabled={busy || draft.trim() === "" || draft.trim() === current}
          >
            <Trans>Save</Trans>
          </Button>
          {meta}
        </form>
      ) : (
        <div className="wo-checklist__answer">
          {current === "" ? (
            <span className="ui-muted">{t`No answer yet`}</span>
          ) : (
            <span className="wo__fact-text">{current}</span>
          )}
          {meta}
        </div>
      )}
      {answer && needsCorrective(item, answer) ? (
        <CorrectiveNote workOrderId={workOrderId} item={item} answer={answer} assetKey={assetKey} />
      ) : null}
    </li>
  );
}

/**
 * Under an answer the server acts on (contracts §38, §48): "A corrective work order will be
 * created", then the link once the corrective has reached this device. Its id is derived from
 * the answer the way the server derives it, so the row finds the record without a search and
 * links it the moment it arrives — offline, the note stays until the next sync.
 */
function CorrectiveNote({
  workOrderId,
  item,
  answer,
  assetKey,
}: {
  workOrderId: string;
  item: ChecklistItem;
  answer: ChecklistAnswer;
  /** Contracts §62.4: the corrective of a round's listed asset carries it in its id. */
  assetKey: string | null;
}) {
  const { t } = useLingui();
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    setId(null);
    void correctiveWorkOrderId(workOrderId, item.id, answer.op_id, answer.at, assetKey).then(
      (derived) => {
        if (current) setId(derived);
      },
    );
    return () => {
      current = false;
    };
  }, [workOrderId, item.id, answer.op_id, answer.at, assetKey]);
  const corrective = useRecord("work_order", id ?? undefined);
  if (corrective) {
    const number = fieldString(corrective, "number") ?? ulidTail(corrective.entity_id);
    return (
      <Link
        className="wo-checklist__corrective"
        to={`/work-orders/${corrective.entity_id}`}
        data-testid="wo-checklist-corrective"
        data-state="created"
      >
        {t`Corrective work order ${number}`}
      </Link>
    );
  }
  return (
    <span
      className="ui-muted wo-checklist__corrective"
      data-testid="wo-checklist-corrective"
      data-state="pending"
    >
      <Trans>A corrective work order will be created</Trans>
    </span>
  );
}

/**
 * A signed item (contracts §53): the drawing (the queued bytes until uploaded, the server's file
 * after), the typed name and "Signed by <person> · <time>" from the answer's `by` and `at`.
 */
function SignedBy({
  sha,
  name,
  by,
  at,
  label,
  meaning,
}: {
  sha: string;
  name: string;
  by: string;
  at: string;
  label: string;
  /** Contracts §108.4: «Reviewed by» …; null shows «Signed by» as before. */
  meaning: string | null;
}) {
  const { t } = useLingui();
  const src = useBlobSrc(sha);
  return (
    <div className="wo-checklist__signed" data-testid="wo-checklist-signed">
      {src ? (
        <img src={src} alt={t`Signature for ${label}`} data-testid="wo-checklist-signature" />
      ) : (
        <span className="ui-muted wo__photo-missing">
          <Trans>The signature will appear when the device is online.</Trans>
        </span>
      )}
      <span className="wo__fact-text" data-testid="wo-checklist-signer">
        {name}
      </span>
      <span className="wo__event-meta ui-muted" data-testid="wo-checklist-signed-by">
        {meaning ? (
          <Trans>
            {meaning}: {by} · {at}
          </Trans>
        ) : (
          <Trans>
            Signed by {by} · {at}
          </Trans>
        )}
      </span>
    </div>
  );
}

/** The thumbnail of a photo answer: the queued bytes until uploaded, the server's file after. */
function ChecklistPhoto({ sha, label }: { sha: string; label: string }) {
  const src = useBlobSrc(sha);
  if (!src) {
    return (
      <span className="ui-muted wo__photo-missing">
        <Trans>Photo will appear when the device is online.</Trans>
      </span>
    );
  }
  return (
    <a className="wo__attachment wo-checklist__thumb" href={src} target="_blank" rel="noreferrer">
      <img src={src} alt={label} loading="lazy" data-testid="wo-checklist-thumb" />
    </a>
  );
}
