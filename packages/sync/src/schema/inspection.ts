// The operator's check of a machine (contracts §170): the pure builder of its write and the two
// invariants it owes, checked on the authority only (plan 5.2).
//
// - 170.2 **`inspectionWrites`** — the one append of a check, born complete: the answers of the
//   *shown* Yes / No and number items of the machine's procedure, in order. No section, no item
//   hidden by `show_if` (an answer to an item that hides again is dropped), never a `text`, `photo`
//   or `signature` item. A number is a No when it is out of its limits; the count of No is derived,
//   never stored. Part 7b adds, for each No and ahead of the append, a remark to the mechanics (170.5):
//   a `request` of kind `remark` titled with the item's words, the runner's photo as an
//   `attachment_link` on it, the answer's `remark_id`; or, when the same item's earlier No is still a
//   `new` remark («Still no»), a plain comment and the photo on *that* remark instead of a second one.
//   Ids come from one seed (`inspectionIds`, as `quickFixIds`), so building the batch twice from the
//   same seed gives the same writes — a retry of one screen never makes a second check of its own.
// - **`inspection_site_mismatch`** — a check's `site_id` is its machine's; a check of a machine that
//   was deleted meanwhile is `parent_deleted: asset` (the foreign-key invariant judges creates only).
//   A deleted *procedure* refuses nothing: `procedure_id` has no foreign key and a phone that was
//   offline keeps its fact.
// - **`check_procedure_out_of_scope`** — a machine's check (`asset.check_procedure_id`) is a live
//   procedure with the manager's switch **Operator check**, of the machine's site or org-wide, and
//   not a washdown list (§172). Judged on a create that names one and on an update that changes
//   `check_procedure_id` or `site_id`, as `vendor_out_of_scope`; an unmark, a deactivation or a
//   delete later refuses nothing (the entry hides).
// - **`washdown_procedure_out_of_scope`** (contracts §172.2) — a machine's washdown checklist
//   (`asset.washdown_procedure_id`) is a live procedure with the switch and `check_kind = 'washdown'`,
//   of the machine's site or org-wide; judged the same way on its own column and `site_id`.
// - **The washdown run** (§172.3): `inspectionWrites` with `kind: "washdown"` adds, after the run, the
//   §171 `washdown` comment on the machine at the run's `at` + 1 ms — one batch, so a closed tab keeps
//   all or none and «Check due: after washdown» comes through every §171 reader as it is.

import {
  CHECKLIST_ITEM_KINDS,
  type ChecklistItem,
  INSPECTION_ANSWERS_MAX,
  type InspectionAnswer,
  type InspectionKind,
  isAnswerableKind,
  numberPass,
  procedureUsable,
  REMARK_TEXT_MAX,
  visibleItemIds,
} from "@lkup/schema";
import type { LocalWrite } from "../client.ts";
import { derivedUlid } from "../derived.ts";
import { entityFields, type Payload } from "../op.ts";
import type { Invariant, InvariantCtx } from "../policy.ts";

export const INSPECTION_SITE_MISMATCH = "inspection_site_mismatch";
export const CHECK_PROCEDURE_OUT_OF_SCOPE = "check_procedure_out_of_scope";
export const WASHDOWN_PROCEDURE_OUT_OF_SCOPE = "washdown_procedure_out_of_scope";

type Fields = Readonly<Record<string, unknown>>;

/** The kinds of item a check asks (contracts §170.2): Yes / No and a number; the rest it skips. */
export function isCheckKind(kind: string): kind is "pass_fail" | "number" {
  return kind === "pass_fail" || kind === "number";
}

/** The items a check asks of this checklist, in order: Yes / No and number items (shown or not). */
export function checkableItems(items: readonly ChecklistItem[]): ChecklistItem[] {
  return items.filter((item) => isCheckKind(item.kind));
}

/**
 * Whether a checklist has at least one Yes / No or number item — what the tile and the button wait
 * for (contracts §170.4): a procedure of text, photo and signature items is no check.
 */
export function hasCheckableItem(items: readonly ChecklistItem[] | null | undefined): boolean {
  return (items ?? []).some((item) => isCheckKind(item.kind));
}

/**
 * Whether a procedure is usable as an operator's checklist at a machine of `siteId` (contracts
 * §170.4, §171.5, §172.2): live and active, carrying the switch **Operator check**, of the machine's
 * site or org-wide, and holding at least one Yes / No or number item. The checklist is read the way
 * the app reads it (an item without an id or a label is skipped, an unknown kind reads as Yes / No),
 * so the phone's Home and the server's digest ask one question of one procedure. `fields` = the
 * procedure's record.
 */
function usableChecklist(fields: Fields | undefined, siteId: string): fields is Fields {
  if (fields === undefined || !procedureUsable(fields) || fields.operator_check !== true) {
    return false;
  }
  const site = fields.site_id ?? null;
  if (site !== null && site !== siteId) return false;
  const checklist = fields.checklist;
  if (typeof checklist !== "object" || checklist === null) return false;
  const items = (checklist as { items?: unknown }).items;
  if (!Array.isArray(items)) return false;
  const known: readonly string[] = CHECKLIST_ITEM_KINDS;
  return items.some((raw) => {
    if (typeof raw !== "object" || raw === null) return false;
    const item = raw as { id?: unknown; label?: unknown; kind?: unknown };
    if (typeof item.id !== "string" || typeof item.label !== "string") return false;
    const kind =
      typeof item.kind === "string" && known.includes(item.kind) ? item.kind : "pass_fail";
    return isCheckKind(kind);
  });
}

/** Whether a procedure's record is marked a washdown checklist (contracts §172.2): `check_kind = 'washdown'`. */
function isWashdownKind(fields: Fields): boolean {
  return fields.check_kind === "washdown";
}

/**
 * Whether a procedure is the check a machine of `siteId` has (contracts §170.4, §171.5): a usable
 * checklist (`usableChecklist`) that is **not** a washdown list (§172.2) — a list is answered on
 * Washdown done, never as the machine's check. `fields` = the procedure's record.
 */
export function isMachineCheck(fields: Fields | undefined, siteId: string): boolean {
  return usableChecklist(fields, siteId) && !isWashdownKind(fields);
}

/**
 * Whether a procedure is a washdown list a machine of `siteId` may use (contracts §172.2): the
 * rest of `isMachineCheck`, of a list — usable checklist, `check_kind = 'washdown'`. `check_when`
 * stays stored on a list and asks nothing.
 */
export function isWashdownList(fields: Fields | undefined, siteId: string): boolean {
  return usableChecklist(fields, siteId) && isWashdownKind(fields);
}

/** What a person has answered on the screen: a Yes (`true`) or a No (`false`), or a number. */
export interface CheckAnswer {
  /** A Yes / No item: Yes is `true`. */
  pass?: boolean;
  /** A number item: a finite value. */
  value?: number;
}

/** The answers by item id; an id the checklist does not show is ignored. */
export type CheckAnswers = Readonly<Record<string, CheckAnswer | undefined>>;

/** An answer's verdict for `show_if`: a Yes / No item's own; a number's is whether it is within limits. */
function verdictOf(item: ChecklistItem, answer: CheckAnswer | undefined): boolean | undefined {
  if (!answer) return undefined;
  if (item.kind === "pass_fail") return typeof answer.pass === "boolean" ? answer.pass : undefined;
  if (item.kind === "number" && typeof answer.value === "number" && Number.isFinite(answer.value))
    return numberPass(answer.value, item.min, item.max);
  return undefined;
}

/**
 * The items of the checklist the screen shows, in order, given the answers so far (contracts
 * §170.4): a section is a heading, a Yes / No or number item is asked, an item hidden by `show_if`
 * is left out (`visibleItemIds`), and a `text`, `photo` or `signature` item is never asked.
 */
export function shownCheckItems(
  items: readonly ChecklistItem[],
  answers: CheckAnswers,
): ChecklistItem[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const visible = visibleItemIds(items, (id) => {
    const item = byId.get(id);
    return item ? verdictOf(item, answers[id]) : undefined;
  });
  return items.filter(
    (item) => visible.has(item.id) && (item.kind === "section" || isCheckKind(item.kind)),
  );
}

/** Whether an answer is complete for its item: a Yes / No pick, or a finite number. */
export function isAnswered(item: ChecklistItem, answer: CheckAnswer | undefined): boolean {
  if (!answer) return false;
  if (item.kind === "pass_fail") return typeof answer.pass === "boolean";
  return typeof answer.value === "number" && Number.isFinite(answer.value);
}

/** Whether every shown Yes / No and number item has an answer (the screen's Done gate). */
export function checkComplete(items: readonly ChecklistItem[], answers: CheckAnswers): boolean {
  const shown = shownCheckItems(items, answers).filter((item) => isAnswerableKind(item.kind));
  return shown.length > 0 && shown.every((item) => isAnswered(item, answers[item.id]));
}

/**
 * The answers of a finished check: one per shown Yes / No or number item, in the checklist's order.
 * The item's words, unit and limits are copied (a snapshot); a number's `pass` is whether it is
 * within its limits (none → true). Throws when a shown item is unanswered or nothing is asked (the
 * screen checks `checkComplete` first).
 */
export function checkAnswers(
  items: readonly ChecklistItem[],
  answers: CheckAnswers,
): InspectionAnswer[] {
  const out: InspectionAnswer[] = [];
  for (const item of shownCheckItems(items, answers)) {
    if (!isCheckKind(item.kind)) continue;
    const given = answers[item.id];
    if (!isAnswered(item, given) || !given)
      throw new Error(`the item «${item.label}» is not answered`);
    if (item.kind === "pass_fail") {
      out.push({
        item_id: item.id,
        label: item.label,
        kind: "pass_fail",
        pass: given.pass === true,
      });
      continue;
    }
    const value = given.value as number;
    const answer: InspectionAnswer = {
      item_id: item.id,
      label: item.label,
      kind: "number",
      pass: numberPass(value, item.min, item.max),
      value,
    };
    if (item.unit !== undefined) answer.unit = item.unit;
    if (item.min !== undefined) answer.min = item.min;
    if (item.max !== undefined) answer.max = item.max;
    out.push(answer);
  }
  if (out.length === 0) throw new Error("a check asks at least one Yes / No or number item");
  if (out.length > INSPECTION_ANSWERS_MAX) throw new Error("a check holds at most 50 answers");
  return out;
}

/** The number of No among the answers: derived, never stored (contracts §170.2). */
export function noCount(answers: readonly { pass: boolean }[]): number {
  return answers.filter((a) => !a.pass).length;
}

/** The ids a No on one item needs: the remark it makes, the comment of a «Still no», the photo's link. */
export interface InspectionItemIds {
  remark: string;
  comment: string;
  link: string;
}

/** Every id the batch needs, derived from one seed. */
export interface InspectionIds {
  inspection: string;
  /** The §171 `washdown` comment a washdown run ends with (contracts §172.1 d). */
  washdown: string;
  /** By item id: what a No on that item writes (only the items named when the ids were made). */
  items: Readonly<Record<string, InspectionItemIds>>;
}

/**
 * The ids of a check: `derivedUlid(at, "inspection|<seed>|<name>")`. The same seed gives the same
 * ids on every call, so a retry of one screen proposes the very same rows (a row that is there
 * already is refused `already_exists`, never written twice). `seed` is a fresh id the screen takes
 * when it opens; `at` is the moment it took it. `itemIds` are the checklist's items (a No on any of
 * them may make a remark): their ids are derived from the seed and the item, never from the order.
 */
export async function inspectionIds(
  seed: string,
  at: number,
  itemIds: readonly string[] = [],
): Promise<InspectionIds> {
  const inspection = await derivedUlid(at, `inspection|${seed}|inspection`);
  const washdown = await derivedUlid(at, `inspection|${seed}|washdown`);
  const items: Record<string, InspectionItemIds> = {};
  await Promise.all(
    itemIds.map(async (itemId) => {
      const [remark, comment, link] = await Promise.all([
        derivedUlid(at, `inspection|${seed}|remark|${itemId}`),
        derivedUlid(at, `inspection|${seed}|comment|${itemId}`),
        derivedUlid(at, `inspection|${seed}|link|${itemId}`),
      ]);
      items[itemId] = { remark, comment, link };
    }),
  );
  return { inspection, washdown, items };
}

/** What the runner added to a No: a few words and a photo already prepared (its hash; the bytes ride in `writeMany`). */
export interface NoExtra {
  text?: string;
  photoSha?: string | null;
}

/** The words the builder writes, already in the runner's language (the screen translates them). */
export interface InspectionWords {
  /**
   * «From the check «Start-up check»» (a washdown run: «From the washdown checklist «…»»): the
   * remark's description when the runner wrote nothing.
   */
  fromCheck: string;
  /** «Still no — 22 Oct 2026»: the comment on the remark the item's earlier No made. */
  stillNo: string;
}

/** The remark's title is cut here on a word boundary, as a remark's own (contracts §165.1). */
export const CHECK_REMARK_TITLE_MAX = 120;

/** `text` cut at `max` on a word boundary, `…` when it was cut. */
function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** A number as a person reads it: up to three decimals, no trailing zeros (the web's `formatReading`). */
function reading(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
}

/**
 * The title of the remark a No makes (contracts §170.5): the item's words; for a number
 * «<words>: 7.2 bar (5–7)» — the reading, its unit and the limits it broke — cut as a remark's own
 * title (120 characters on a word boundary, `…`).
 */
export function checkRemarkTitle(answer: InspectionAnswer): string {
  const label = answer.label.replace(/\s+/g, " ").trim();
  if (answer.kind !== "number" || answer.value === undefined) {
    return cutAtWord(label, CHECK_REMARK_TITLE_MAX);
  }
  const unit = answer.unit ? ` ${answer.unit}` : "";
  const { min, max } = answer;
  const limits =
    min !== undefined && max !== undefined
      ? `${reading(min)}–${reading(max)}`
      : min !== undefined
        ? `≥ ${reading(min)}`
        : max !== undefined
          ? `≤ ${reading(max)}`
          : "";
  return cutAtWord(
    `${label}: ${reading(answer.value)}${unit}${limits !== "" ? ` (${limits})` : ""}`,
    CHECK_REMARK_TITLE_MAX,
  );
}

export interface InspectionInput {
  ids: InspectionIds;
  siteId: string;
  assetId: string;
  /** The procedure answered, as the replica held it; its title and checklist version are copied. */
  procedureId: string | null;
  title: string;
  version: number;
  items: readonly ChecklistItem[];
  answers: CheckAnswers;
  /** The runner: the remark's reporter. */
  personId: string;
  /** The runner's own name (a snapshot: operators read no colleague's person row). */
  byName: string | null;
  /** The runner's words and photo by item id; only a No uses its entry. */
  extras?: Readonly<Record<string, NoExtra | undefined>>;
  /**
   * By item id, the remark an earlier No of the same item made and that is still `new` («Still no»,
   * contracts §170.5): a No on such an item adds a comment to that remark and makes no second one.
   */
  still?: Readonly<Record<string, string | undefined>>;
  words: InspectionWords;
  /** `washdown` writes a run of a washdown checklist (contracts §172); absent = a check, whose payload carries no kind. */
  kind?: InspectionKind;
  /**
   * The row's `at` (unix ms). A run needs it: the comment that ends the batch is at `at` + 1 ms. A
   * check leaves it to the node's clock.
   */
  at?: number;
  /** A run's §171 `washdown` comment: its body («Washdown done», the runner's language) and the runner's name then. */
  washdown?: { body: string; byName: string | null };
}

/**
 * The writes of a check (contracts §170.4, §170.5), in the order the authority needs them. For each
 * No, in the checklist's order and ahead of the append:
 *  1. the `request` create — kind `remark`, not floor-only, `new`, the item's words as title, the
 *     runner's text (else «From the check «<title>»») as description, the runner as reporter with
 *     their name — and, with a photo, its `attachment_link` `photo` on the remark; or, for a
 *     «Still no», a plain `comment` on the open remark (the runner's text after the line) and the
 *     photo's link on that remark — no second remark, so no second `remark_new`;
 *  2. then the one `inspection` append, each No answer carrying its `remark_id`;
 *  3. a washdown run (`kind: "washdown"`, contracts §172.1 d) ends with the §171 `washdown` comment
 *     on the machine at the run's `at` + 1 ms, so the run sits before the moment's *from* and the
 *     comment answers every reader of §171 as it always did.
 * A Yes makes nothing. Throws on an unanswered shown item (the screen checks first), and on a run
 * without its `at` or its comment's words.
 */
export function inspectionWrites(input: InspectionInput): LocalWrite[] {
  const run = input.kind === "washdown";
  if (run && (input.at === undefined || input.washdown === undefined)) {
    throw new Error("a washdown run needs its time and the washdown comment's words");
  }
  const answers = checkAnswers(input.items, input.answers);
  const writes: LocalWrite[] = [];
  for (const answer of answers) {
    if (answer.pass) continue;
    const ids = input.ids.items[answer.item_id];
    if (!ids) throw new Error(`no ids for the item «${answer.label}»`);
    const extra = input.extras?.[answer.item_id];
    const text = (extra?.text ?? "").trim().slice(0, REMARK_TEXT_MAX);
    const open = input.still?.[answer.item_id];
    let remarkId: string;
    if (open) {
      remarkId = open;
      const body = text !== "" ? `${input.words.stillNo}\n${text}` : input.words.stillNo;
      writes.push({
        entity: "comment",
        entity_id: ids.comment,
        kind: "append",
        payload: { entity: "request", entity_id: open, body: body.slice(0, REMARK_TEXT_MAX) },
      });
    } else {
      remarkId = ids.remark;
      const payload: Payload = {
        site_id: input.siteId,
        asset_id: input.assetId,
        kind: "remark",
        floor_only: false,
        title: checkRemarkTitle(answer),
        description: (text !== "" ? text : input.words.fromCheck).slice(0, REMARK_TEXT_MAX),
        status: "new",
        reporter_id: input.personId,
      };
      if (input.byName) payload.reporter_name = input.byName.slice(0, 200);
      writes.push({ entity: "request", entity_id: remarkId, kind: "create", payload });
    }
    if (extra?.photoSha) {
      writes.push({
        entity: "attachment_link",
        entity_id: ids.link,
        kind: "append",
        payload: {
          blob_sha: extra.photoSha,
          entity: "request",
          entity_id: remarkId,
          kind: "photo",
        },
      });
    }
    answer.remark_id = remarkId;
  }
  const payload: Payload = {
    site_id: input.siteId,
    asset_id: input.assetId,
    title: input.title,
    version: input.version,
    answers,
  };
  if (input.procedureId !== null) payload.procedure_id = input.procedureId;
  if (input.byName) payload.by_name = input.byName.slice(0, 200);
  if (run) payload.kind = "washdown";
  if (input.at !== undefined) payload.at = input.at;
  writes.push({ entity: "inspection", entity_id: input.ids.inspection, kind: "append", payload });
  if (run && input.washdown !== undefined && input.at !== undefined) {
    const comment: Payload = {
      entity: "asset",
      entity_id: input.assetId,
      body: input.washdown.body,
      kind: "washdown",
      at: input.at + 1,
    };
    if (input.washdown.byName) comment.by_name = input.washdown.byName.slice(0, 200);
    writes.push({
      entity: "comment",
      entity_id: input.ids.washdown,
      kind: "append",
      payload: comment,
    });
  }
  return writes;
}

/**
 * Contracts §170.2: a check sits on its machine's site (`inspection_site_mismatch`), and a machine
 * deleted meanwhile refuses it (`parent_deleted: asset`). A machine not in state at all is the
 * foreign-key invariant's (`fk_missing`), which runs first. Only the append is judged; a retract
 * copies its row.
 */
export const inspectionInvariant: Invariant = ({ op, lookup }) => {
  if (op.kind !== "append") return null;
  const fields = entityFields(op.payload);
  if (typeof fields.asset_id !== "string") return null;
  const asset = lookup("asset", fields.asset_id);
  if (asset?.cls !== "editable") return null;
  if (asset.fields.site_id !== fields.site_id) return INSPECTION_SITE_MISMATCH;
  if (asset.fields.deleted_at != null) return "parent_deleted: asset";
  return null;
};

/**
 * Whether procedure `procedureId` may be the check of a machine of site `siteId`: live, with the
 * switch **Operator check**, org-wide or of that very site — and not a washdown list (contracts
 * §172.2: a list is answered on Washdown done, never as the machine's check). False for a procedure
 * that is not in state. The web's form asks the same question of its select.
 */
export function checkProcedureInScope(
  lookup: InvariantCtx["lookup"],
  procedureId: unknown,
  siteId: unknown,
): boolean {
  return procedureInScope(lookup, procedureId, siteId, false);
}

/**
 * Whether procedure `procedureId` may be the washdown checklist of a machine of site `siteId`
 * (contracts §172.2): live, with the switch **Operator check** and `check_kind = 'washdown'`,
 * org-wide or of that very site. False for a procedure that is not in state.
 */
export function washdownProcedureInScope(
  lookup: InvariantCtx["lookup"],
  procedureId: unknown,
  siteId: unknown,
): boolean {
  return procedureInScope(lookup, procedureId, siteId, true);
}

function procedureInScope(
  lookup: InvariantCtx["lookup"],
  procedureId: unknown,
  siteId: unknown,
  washdown: boolean,
): boolean {
  if (typeof procedureId !== "string") return false;
  const procedure = lookup("procedure", procedureId);
  if (procedure?.cls !== "editable" || procedure.fields.deleted_at != null) return false;
  if (procedure.fields.operator_check !== true) return false;
  if (isWashdownKind(procedure.fields) !== washdown) return false;
  const site = procedure.fields.site_id ?? null;
  return site === null || (typeof siteId === "string" && site === siteId);
}

/**
 * A machine names a live flagged procedure in its scope in the column `column` (contracts §170.2,
 * §172.2): a create that names one, or an update that changes the column or `site_id`, is refused
 * `code` when the merged record's procedure is not in state, deleted, not switched to Operator check,
 * of another site, or of the wrong kind. An update that writes the same values again passes (a form
 * resend), so a procedure unmarked or deleted later never refuses an edit of other fields.
 */
function scopeInvariant(column: string, code: string, washdown: boolean): Invariant {
  return ({ op, current, lookup }) => {
    if (op.kind !== "create" && op.kind !== "update") return null;
    const patch = entityFields(op.payload);
    const now: Fields = current?.cls === "editable" ? current.fields : {};
    if (op.kind === "update") {
      const changes = (key: string) => key in patch && (patch[key] ?? null) !== (now[key] ?? null);
      if (!changes(column) && !changes("site_id")) return null;
    }
    const merged: Fields = { ...now, ...patch };
    if (typeof merged[column] !== "string") return null;
    return procedureInScope(lookup, merged[column], merged.site_id, washdown) ? null : code;
  };
}

/**
 * Contracts §170.2: a machine's check is a live flagged procedure in scope, and (since §172.2) not a
 * washdown list — `check_procedure_out_of_scope`.
 */
export const checkProcedureScopeInvariant: Invariant = scopeInvariant(
  "check_procedure_id",
  CHECK_PROCEDURE_OUT_OF_SCOPE,
  false,
);

/**
 * Contracts §172.2: a machine's washdown checklist is a live flagged procedure of kind `washdown` in
 * scope — `washdown_procedure_out_of_scope`.
 */
export const washdownProcedureScopeInvariant: Invariant = scopeInvariant(
  "washdown_procedure_id",
  WASHDOWN_PROCEDURE_OUT_OF_SCOPE,
  true,
);
