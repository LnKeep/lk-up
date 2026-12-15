// The requester's «did it help?» survey (contracts §107). Three things live here:
//
//  - The survey links (server-only `survey_link`): when a work order made from an anonymous
//    `/report` request whose contact is one plain mailbox reaches `done`, one link per (request,
//    work order) — its id derived from the pair, so a second runner, a work order done again or a
//    restart never mails twice — and one bilingual mail with `<link base>/s/<token>`, only while
//    the survey is on, SMTP is on and the server knows a link address. The token is 32 random
//    bytes (base64url); only sha256 of it is kept, like the contractor links of §99.
//  - Whom the signer node may answer for (`actorFor`, the authority's `nodeActor` hook before the
//    contractor links): an actor id that is a survey link's id gets the survey actor of §107.2 —
//    an operator at the request's site who may append that request's answer and nothing else —
//    while the link has not expired and its request and work order are live; else
//    `survey_link_inactive`. Any other actor id falls through to the contractor links.
//  - The follow-up of a «No» (§107.5): every accepted `request_feedback` append with `helped:
//    false` gets one new request, instance-signed, with ids derived from the answer — the note as
//    its description and `source_work_order_id` naming the work order. A sweep at start (`runNow`)
//    commits one that a crash lost; the derived ids make a repeat `op_id_reused`.
//
// Everything runs right after a commit (`onAccepted`, never for replays or recovery), queued behind
// whatever push is running; the demo seeder holds it (`mute`).

import { type SqliteDriver, surveyEnabled, type WoStatus } from "@lkup/schema";
import {
  type AcceptedOp,
  type ActorCtx,
  answerFor,
  type ClockSource,
  type EditableState,
  type EntityState,
  type PushResult,
  type SurveyAnswer,
  surveyAnswerOf,
  surveyAnswers,
  systemClock,
} from "@lkup/sync";
import type { AuditInput } from "./audit.ts";
import { newLinkToken } from "./contractor-links.ts";
import { isEmailAddress, type OutgoingEmail } from "./email.ts";
import { importedHistory } from "./notify-rules.ts";
import { surveyMessage } from "./notify-texts.ts";
import { derivedUlid, type PmStateView } from "./pm.ts";
import type { InstanceWrite } from "./runtime.ts";

/** A survey link works this long (contracts §107.4). */
export const SURVEY_LINK_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The refusal of every op the signer signs for a survey link that has ended. */
export const SURVEY_LINK_INACTIVE = "survey_link_inactive";
/** The statuses a work order is asked about. */
const ASKED: readonly WoStatus[] = ["done", "closed"];

/** One row of the server-only `survey_link` table (migration `00NN_request_survey`). */
export interface SurveyLinkRow {
  id: string;
  token_hash: string;
  request_id: string;
  work_order_id: string;
  site_id: string;
  created_at: number;
  expires_at: number;
  answered_at: number | null;
}

/** Why a link does not work any more: answered, past its end (or its request gone). */
export type SurveyLinkState = "live" | "answered" | "expired";

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function liveEditable(state: EntityState | undefined): state is EditableState {
  return state?.cls === "editable" && !state.fields.deleted_at;
}

/** The id of the survey link of a (request, work order) pair: the same pair, the same id. */
export function surveyLinkId(requestId: string, workOrderId: string, at: number): string {
  return derivedUlid(at, `survey_link|${requestId}|${workOrderId}`);
}

/** The ids of the follow-up request a «No» answer makes (contracts §107.5). */
export function followUpIds(answerId: string, at: number): { request: string; op: string } {
  return {
    request: derivedUlid(at, `survey|${answerId}|follow_up`),
    op: derivedUlid(at, `survey|${answerId}|follow_up_op`),
  };
}

// ----- rows --------------------------------------------------------------------------------------

export function surveyLinkById(db: SqliteDriver, id: string): SurveyLinkRow | undefined {
  return db.get<SurveyLinkRow>("SELECT * FROM survey_link WHERE id = $id", { id });
}

export function surveyLinkByTokenHash(db: SqliteDriver, hash: string): SurveyLinkRow | undefined {
  return db.get<SurveyLinkRow>("SELECT * FROM survey_link WHERE token_hash = $hash", { hash });
}

function insertSurveyLink(db: SqliteDriver, row: SurveyLinkRow): void {
  db.run(
    `INSERT INTO survey_link (id, token_hash, request_id, work_order_id, site_id, created_at,
       expires_at, answered_at)
     VALUES ($id, $token_hash, $request_id, $work_order_id, $site_id, $created_at, $expires_at,
       $answered_at)`,
    { ...row },
  );
}

/** Marks the link answered unless it was already: false when another answer came first. */
export function claimSurveyLink(db: SqliteDriver, id: string, now: number): boolean {
  return (
    db.run("UPDATE survey_link SET answered_at = $now WHERE id = $id AND answered_at IS NULL", {
      id,
      now,
    }).changes > 0
  );
}

/** Gives a claim back (the authority refused the answer). */
export function releaseSurveyLink(db: SqliteDriver, id: string): void {
  db.run("UPDATE survey_link SET answered_at = NULL WHERE id = $id", { id });
}

// ----- the service -------------------------------------------------------------------------------

export interface RequestSurveyOptions {
  db: () => SqliteDriver;
  state: () => PmStateView;
  /** The signer node's id once `build()` made it (contracts §99.1). */
  signerId: () => string | null;
  /** The live org's settings (`request_survey`, contracts §107.3). */
  settings: () => unknown;
  /** Instance-signed ops (the follow-up request). */
  push: (writes: readonly InstanceWrite[]) => Promise<PushResult>;
  /** The email queue: false when the channel is off (never throws, never waits). */
  queueMail: (message: OutgoingEmail) => boolean;
  /** Whether SMTP is set up at all. */
  mailOn: () => boolean;
  linkUrl: () => string | null;
  audit: (input: AuditInput) => void;
  clock?: ClockSource;
  paused?: () => boolean;
  log?: (message: string) => void;
  onError?: (err: unknown) => void;
}

export class RequestSurvey {
  private readonly opts: RequestSurveyOptions;
  private readonly clock: ClockSource;
  private readonly log: (message: string) => void;
  private readonly onError: (err: unknown) => void;
  private chain: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private muted = false;
  private closed = false;

  constructor(opts: RequestSurveyOptions) {
    this.opts = opts;
    this.clock = opts.clock ?? systemClock;
    this.log = opts.log ?? (() => {});
    this.onError =
      opts.onError ?? ((err) => console.error("[lkup] the requester survey failed:", err));
  }

  /** Silences the rule (the demo seeder writes history). */
  mute(on: boolean): void {
    this.muted = on;
  }

  stop(): void {
    this.closed = true;
  }

  start(): void {
    this.closed = false;
  }

  // ----- the link and the signer ----------------------------------------------------------------

  /** The live work order and request of a link, or null (deleted, reopened as another, …). */
  private pairOf(link: SurveyLinkRow): { request: EditableState; wo: EditableState } | null {
    const state = this.opts.state();
    const request = state.get("request", link.request_id);
    const wo = state.get("work_order", link.work_order_id);
    if (!liveEditable(request) || !liveEditable(wo)) return null;
    if (request.fields.status !== "accepted") return null;
    if (request.fields.work_order_id !== link.work_order_id) return null;
    return { request, wo };
  }

  /** Whether the link still works: not answered, before its end, its request and work order live. */
  state(link: SurveyLinkRow): SurveyLinkState {
    if (link.expires_at <= this.clock.now() || !this.pairOf(link)) return "expired";
    if (link.answered_at !== null) return "answered";
    // A restore of an older snapshot forgets `answered_at`; the replayed answer still counts.
    const answers = surveyAnswers(this.opts.state().scan("request_feedback"));
    return answerFor(answers, link.request_id, link.work_order_id) ? "answered" : "live";
  }

  /** The request, its work order and the answer a link's page shows, or null when they are gone. */
  view(link: SurveyLinkRow): {
    request: EditableState;
    wo: EditableState;
    answer: SurveyAnswer | null;
  } | null {
    const pair = this.pairOf(link);
    if (!pair) return null;
    const answers = surveyAnswers(this.opts.state().scan("request_feedback"));
    return { ...pair, answer: answerFor(answers, link.request_id, link.work_order_id) };
  }

  /** The survey actor of a link (contracts §107.2): an operator at its site, its request only. */
  actorOf(link: SurveyLinkRow): ActorCtx {
    return {
      actor_id: link.id,
      role: "operator",
      site_ids: [link.site_id],
      site_roles: { [link.site_id]: "operator" },
      survey_of: link.request_id,
    };
  }

  /**
   * The authority's `nodeActor` for the signer (contracts §107.4): undefined for any other node
   * and for an actor id that is no survey link (the contractor links decide those); for a survey
   * link the survey actor while it has not expired and its request is live, else
   * `survey_link_inactive`. Whether it was answered is the route's claim and the authority's
   * `survey_answered`.
   */
  actorFor(nodeId: string, actorId: string): ActorCtx | string | undefined {
    const signer = this.opts.signerId();
    if (signer === null || nodeId !== signer) return undefined;
    const link = surveyLinkById(this.opts.db(), actorId);
    if (!link) return undefined;
    if (link.expires_at <= this.clock.now() || !this.pairOf(link)) return SURVEY_LINK_INACTIVE;
    return this.actorOf(link);
  }

  // ----- after a commit -------------------------------------------------------------------------

  /** Right after the authority accepted an op; never while replaying or recovering. */
  onAccepted(op: AcceptedOp): void {
    if (this.muted || this.closed || op.result.status !== "accepted") return;
    if (op.entity === "work_order" && (op.kind === "create" || op.kind === "update")) {
      if (op.payload.status !== "done") return;
      if (op.kind === "create" && importedHistory(op.payload)) return;
      const id = op.entity_id;
      void this.enqueue(() => this.mailFor(id));
      return;
    }
    if (op.entity === "request_feedback" && op.kind === "append") {
      if (op.payload.helped !== false) return;
      const id = op.entity_id;
      void this.enqueue(() => this.followUp(id));
    }
  }

  /** The sweep at start: a «No» whose follow-up a crash lost gets it now. Returns how many. */
  runNow(): Promise<number> {
    return this.enqueue(async () => {
      let made = 0;
      for (const s of this.opts.state().scan("request_feedback")) {
        if (this.closed || this.opts.paused?.() === true) break;
        const answer = surveyAnswerOf(s);
        if (answer && !answer.helped && (await this.followUp(answer.id))) made += 1;
      }
      return made;
    });
  }

  /** Resolves once nothing is queued or in progress (tests, the seeder). */
  async idle(): Promise<void> {
    while (this.pending > 0) {
      await this.chain;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    this.pending += 1;
    const run = this.chain.then(work);
    this.chain = run.then(
      () => {
        this.pending -= 1;
      },
      (err) => {
        this.pending -= 1;
        this.onError(err);
      },
    );
    return run;
  }

  /**
   * Contracts §107.3: the mail to an anonymous requester whose work order is done — once per
   * pair, only with the survey on, SMTP on, a link address and an email to write to. True when a
   * mail was queued.
   */
  private async mailFor(workOrderId: string): Promise<boolean> {
    if (this.muted || this.closed || this.opts.paused?.() === true) return false;
    const state = this.opts.state();
    const wo = state.get("work_order", workOrderId);
    if (!liveEditable(wo) || !ASKED.includes(String(wo.fields.status) as WoStatus)) return false;
    const requestId = str(wo.fields.source_request_id);
    const request = requestId ? state.get("request", requestId) : undefined;
    if (!requestId || !liveEditable(request)) return false;
    const f = request.fields;
    if (f.status !== "accepted" || f.work_order_id !== workOrderId || str(f.reporter_id)) {
      return false;
    }
    const to = str(f.reporter_contact)?.trim() ?? "";
    if (!isEmailAddress(to) || !surveyEnabled(this.opts.settings()) || !this.opts.mailOn()) {
      return false;
    }
    const base = this.opts.linkUrl();
    const siteId = str(f.site_id);
    if (!base || !siteId) return false;
    const answers = surveyAnswers(state.scan("request_feedback"));
    if (answerFor(answers, requestId, workOrderId)) return false;
    const createdAt = typeof f.created_at === "number" ? f.created_at : 0;
    const id = surveyLinkId(requestId, workOrderId, createdAt);
    const db = this.opts.db();
    if (surveyLinkById(db, id)) return false;
    const now = this.clock.now();
    const { token, hash } = newLinkToken();
    const row: SurveyLinkRow = {
      id,
      token_hash: hash,
      request_id: requestId,
      work_order_id: workOrderId,
      site_id: siteId,
      created_at: now,
      expires_at: now + SURVEY_LINK_DAYS * DAY_MS,
      answered_at: null,
    };
    insertSurveyLink(db, row);
    const url = `${base.replace(/\/+$/, "")}/s/${token}`;
    const message = surveyMessage(
      {
        request: str(f.number) ?? "",
        title: str(f.title) ?? "",
        wo: str(wo.fields.number) ?? "",
      },
      url,
    );
    if (!this.opts.queueMail({ to, ...message })) {
      // The channel went off in between: no mail, no link (a later Done may try again).
      db.run("DELETE FROM survey_link WHERE id = $id", { id });
      return false;
    }
    this.opts.audit({
      what: "survey_link_created",
      detail: {
        link_id: id,
        request_id: requestId,
        work_order_id: workOrderId,
        expires_at: row.expires_at,
      },
    });
    this.log(`survey: mailed the requester of ${str(f.number) ?? requestId}`);
    return true;
  }

  /**
   * Contracts §107.5: the follow-up request of a «No» — the original's place, priority, category
   * and reporter, the note as the description, `source_work_order_id` the work order. True when
   * this run committed it.
   */
  private async followUp(answerId: string): Promise<boolean> {
    if (this.muted || this.closed || this.opts.paused?.() === true) return false;
    const state = this.opts.state();
    const row = state.get("request_feedback", answerId);
    const answer = row ? surveyAnswerOf(row) : null;
    if (!answer || answer.helped) return false;
    const ids = followUpIds(answer.id, answer.at);
    if (state.get("request", ids.request)) return false;
    const original = state.get("request", answer.request_id);
    if (!liveEditable(original)) return false;
    const f = original.fields;
    const now = this.clock.now();
    const payload: Record<string, unknown> = {
      site_id: answer.site_id,
      title: str(f.title) ?? "",
      description: answer.note,
      priority: str(f.priority) ?? "medium",
      status: "new",
      reporter_id: str(f.reporter_id),
      reporter_name: str(f.reporter_name),
      reporter_contact: str(f.reporter_contact),
      source_work_order_id: answer.work_order_id,
      created_at: now,
      updated_at: now,
    };
    // What the original names, while it is still there (a removed asset or category stays behind).
    for (const [key, entity] of [
      ["asset_id", "asset"],
      ["location_id", "location"],
      ["category_id", "category"],
    ] as const) {
      const ref = str(f[key]);
      if (ref && liveEditable(state.get(entity, ref))) payload[key] = ref;
    }
    const res = await this.opts.push([
      { entity: "request", entity_id: ids.request, kind: "create", op_id: ids.op, payload },
    ]);
    for (const r of res.rejected) {
      if (r.reason !== "op_id_reused") this.log(`survey: the follow-up was refused: ${r.reason}`);
    }
    return res.accepted.includes(ids.op);
  }
}
