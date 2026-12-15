// The quick fix (contracts §166.3): a mechanic answers a remark with «Fixed» — how long it took and,
// if they like, what they did by text or voice — and gets a finished work order marked
// `quick_fix`, the remark closed and the writer told, with no Done sheet and no approval. This is
// the one pure builder of those writes (no React, no clock, no random): the remark's sheet calls it
// with the remark, the Quick fix tile of the scan landing and the machine page (Next I.3, §166.8)
// without one. The authority accepts the
// batch because of three narrow exceptions (§166.4): a quick fix may be born `done`
// (`woCreateStatusInvariant`), its `open → done` transition pairs with that create
// (`transitionAppliedInvariant`), and its first labour row needs no electronic-records reason
// (`changeReasonNeed`).
//
// Ids come from one seed (`quickFixIds`), so building the batch twice from the same seed gives the
// same writes — a retry of the same sheet never makes a second work order of its own.
//
// **Floor-only.** Managers read a quick fix but never a floor-only remark; the work order they read
// must carry none of its words. The builder therefore never copies a floor-only remark's title,
// description, photos or voice: that remark enters as `{ id, floorOnly: true }` and the work order
// holds only the machine and what the mechanic wrote or said here. (The server compares no texts.)

import { LABOR_MINUTES_MAX } from "@lkup/schema";
import type { LocalWrite } from "../client.ts";
import { derivedUlid } from "../derived.ts";
import type { Payload } from "../op.ts";

/** The most the mechanic's line may say (the work order's `action`, the `fixed` comment). */
export const QUICK_FIX_TEXT_MAX = 2_000;
/** The remark's title is cut here for «Quick fix: <title>» (contracts §166.1). */
export const QUICK_FIX_TITLE_MAX = 60;
/** The most a work order's title may hold (`ShortText`). */
const TITLE_LIMIT = 200;

/** Every id the batch needs, derived from one seed. */
export interface QuickFixIds {
  workOrder: string;
  transition: string;
  labor: string;
  comment: string;
  /** The take on the work order. */
  workOrderLink: string;
  /** The same take on the remark. */
  remarkLink: string;
}

const ID_NAMES = [
  "workOrder",
  "transition",
  "labor",
  "comment",
  "workOrderLink",
  "remarkLink",
] as const;

/**
 * The ids of a quick fix: `derivedUlid(at, "quick-fix|<seed>|<name>")` for each. The same seed gives
 * the same ids on every call, so a retry of one sheet proposes the very same rows (a row that is
 * there already is refused `already_exists`, never written twice). `seed` is a fresh id the sheet
 * takes when it opens; `at` is the moment it took it.
 */
export async function quickFixIds(seed: string, at: number): Promise<QuickFixIds> {
  const made = await Promise.all(
    ID_NAMES.map((name) => derivedUlid(at, `quick-fix|${seed}|${name}`)),
  );
  const ids: Record<string, string> = {};
  ID_NAMES.forEach((name, i) => {
    ids[name] = made[i] ?? "";
  });
  return ids as unknown as QuickFixIds;
}

/** The remark a quick fix answers. A floor-only one never lends its words (see the header). */
export type QuickFixRemark =
  | { id: string; floorOnly: true }
  | { id: string; floorOnly: false; title: string; description: string | null };

/** The words the builder writes, already in the mechanic's language (the screens translate them). */
export interface QuickFixWords {
  /** «Quick fix»: the title prefix when a remark lends its title (`Quick fix: Belt squeaks`). */
  quickFix: string;
  /** «Quick fix on Filler 3»: the title of a quick fix on a floor-only remark, or without a remark. */
  quickFixOn: string;
  /** The `fixed` comment's body when there is a take and no line. */
  voiceNote: string;
  /** The `fixed` comment's body when there is neither. */
  fixed: string;
}

export interface QuickFixInput {
  ids: QuickFixIds;
  siteId: string;
  assetId: string;
  /** The mechanic: the work order's assignee, the labour's person, the remark's `triaged_by`. */
  personId: string;
  /** Their own name, kept on the `fixed` comment for the writer (who holds no person row of theirs). */
  byName: string | null;
  /** Physical time: `closed_at`, `triaged_at`. */
  now: number;
  /** The start of today in the site's zone (`labor_entry.worked_on`). */
  workedOn: number;
  /** The mechanic's hourly rate now, from their person row; null when they have none. */
  rateAt: number | null;
  /** 1 – 1 440 whole minutes. */
  minutes: number;
  /** What the mechanic wrote ("" for nothing): the work order's `action` and the `fixed` comment. */
  text: string;
  /** The hash of the voice take that rides with the batch (its bytes go in `writeMany`'s `blobs`). */
  takeSha: string | null;
  /** The remark answered; null for a quick fix without one (the Quick fix tile, §166.8). */
  remark: QuickFixRemark | null;
  words: QuickFixWords;
  /** The ongoing stops the switch «The machine is running again» ends (`endPatches`); [] when off. */
  stops: ReadonlyArray<{ id: string; patch: Payload }>;
}

/** `whole` (one line) cut at `QUICK_FIX_TITLE_MAX` on a word boundary, `…` when it was cut. */
function cutAtWord(whole: string): string {
  if (whole.length <= QUICK_FIX_TITLE_MAX) return whole;
  const cut = whole.slice(0, QUICK_FIX_TITLE_MAX);
  const space = cut.lastIndexOf(" ");
  return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * «Quick fix: <title>» with the remark's title cut at `QUICK_FIX_TITLE_MAX` on a word boundary
 * (`…` when it was cut); «Quick fix on <machine>» (`onMachine`) when no title may be lent.
 */
export function quickFixTitle(
  prefix: string,
  onMachine: string,
  remarkTitle: string | null,
): string {
  const whole = remarkTitle?.trim() ?? "";
  if (whole === "") return onMachine;
  return `${prefix}: ${cutAtWord(whole)}`;
}

/**
 * The title of a quick fix without a remark (contracts §166.8): «Quick fix on <machine>», and
 * «Quick fix on <machine>: <what was done>» when the mechanic wrote a line — its first 60
 * characters, whitespace and line breaks folded to single spaces, cut on a word boundary (`…`).
 */
export function quickFixOnTitle(onMachine: string, text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line === "" ? onMachine : `${onMachine}: ${cutAtWord(line)}`;
}

/**
 * The writes of a quick fix, in the order the authority needs them (contracts §166.3):
 *  1. the `work_order` create — born `done`, `quick_fix`, corrective, on the remark's machine,
 *     assigned to and closed by the mechanic, `source_request_id` the remark;
 *  2. its `wo_status_transition` `open → done` (the history a done work order has);
 *  3. one `labor_entry` for the minutes (the mechanic, today);
 *  4. with a take: an `attachment_link` `audio` on the work order;
 *  5. the remark `accepted` with the work order and the mechanic's stamp;
 *  6. the remark's `fixed` comment (the line, else «Voice note», else «Fixed», with `by_name`) —
 *     the authority accepts it only once the remark names the work order (`fixed_needs_work_order`),
 *     so a batch whose create was refused tells the writer nothing;
 *  7. with a take: the same `attachment_link` on the remark (one blob), after the comment;
 *  8. the end of the ongoing stops the switch names.
 * Without a remark (§166.8) steps 5 to 7 are left out, there is no `source_request_id`, and the title is
 * «Quick fix on <machine>» with the mechanic's line after it when there is one.
 * Throws on minutes outside 1 – 1 440 or a line over `QUICK_FIX_TEXT_MAX` (the sheet checks first).
 */
export function quickFixWrites(input: QuickFixInput): LocalWrite[] {
  const { ids, remark, words } = input;
  if (!Number.isInteger(input.minutes) || input.minutes < 1 || input.minutes > LABOR_MINUTES_MAX) {
    throw new Error(`a quick fix takes 1 to ${LABOR_MINUTES_MAX} minutes`);
  }
  const text = input.text.trim();
  if (text.length > QUICK_FIX_TEXT_MAX) throw new Error("the line is too long");

  // A floor-only remark lends nothing; a remark everyone reads lends its title and text.
  const lent = remark !== null && !remark.floorOnly ? remark : null;
  const title =
    remark === null
      ? quickFixOnTitle(words.quickFixOn, text)
      : quickFixTitle(words.quickFix, words.quickFixOn, lent?.title ?? null);
  const payload: Payload = {
    site_id: input.siteId,
    asset_id: input.assetId,
    type: "corrective",
    // a very long machine name must not push the title past what a work order holds
    title: title.length > TITLE_LIMIT ? `${title.slice(0, TITLE_LIMIT - 1).trimEnd()}…` : title,
    status: "done",
    quick_fix: true,
    assignee_id: input.personId,
    closed_by: input.personId,
    closed_at: input.now,
  };
  const description = lent ? (lent.description ?? lent.title) : null;
  if (description) payload.description = description;
  if (remark) payload.source_request_id = remark.id;
  if (text !== "") payload.action = text;

  const writes: LocalWrite[] = [
    { entity: "work_order", entity_id: ids.workOrder, kind: "create", payload },
    {
      entity: "wo_status_transition",
      entity_id: ids.transition,
      kind: "append",
      payload: {
        work_order_id: ids.workOrder,
        from_status: "open",
        to_status: "done",
        reason: null,
      },
    },
    {
      entity: "labor_entry",
      entity_id: ids.labor,
      kind: "append",
      payload: {
        site_id: input.siteId,
        work_order_id: ids.workOrder,
        person_id: input.personId,
        minutes: input.minutes,
        rate_at: input.rateAt,
        worked_on: input.workedOn,
      },
    },
  ];

  if (input.takeSha !== null) {
    writes.push({
      entity: "attachment_link",
      entity_id: ids.workOrderLink,
      kind: "append",
      payload: {
        blob_sha: input.takeSha,
        entity: "work_order",
        entity_id: ids.workOrder,
        kind: "audio",
      },
    });
  }

  if (remark) {
    writes.push({
      entity: "request",
      entity_id: remark.id,
      kind: "update",
      payload: {
        status: "accepted",
        work_order_id: ids.workOrder,
        triaged_by: input.personId,
        triaged_at: input.now,
      },
    });
    const comment: Payload = {
      entity: "request",
      entity_id: remark.id,
      body: text !== "" ? text : input.takeSha !== null ? words.voiceNote : words.fixed,
      kind: "fixed",
    };
    if (input.byName) comment.by_name = input.byName.slice(0, 200);
    writes.push({ entity: "comment", entity_id: ids.comment, kind: "append", payload: comment });
    // The same take on the remark, after the answer it belongs to (review of I.2b): the writer's
    // device plays it under «Fixed by …». The authority holds the comment to the remark's work
    // order (`fixed_needs_work_order`); a link has no such rule — any reader may add a voice note.
    if (input.takeSha !== null) {
      writes.push({
        entity: "attachment_link",
        entity_id: ids.remarkLink,
        kind: "append",
        payload: {
          blob_sha: input.takeSha,
          entity: "request",
          entity_id: remark.id,
          kind: "audio",
        },
      });
    }
  }

  for (const stop of input.stops) {
    writes.push({
      entity: "downtime_event",
      entity_id: stop.id,
      kind: "update",
      payload: { ...stop.patch },
    });
  }
  return writes;
}
